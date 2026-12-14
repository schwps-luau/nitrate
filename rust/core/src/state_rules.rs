//! The `Store` object from `src/app.js`, minus the DOM refreshes.
//!
//! Every function here takes the state it needs and returns what changed; the
//! renderer keeps ownership of `saveState()` and of the «watched» badge. Time
//! is an argument (`now_ms`), never a clock read, so the rules stay testable
//! and identical in both shells.

use serde_json::{json, Map, Value};

use crate::num;

const HISTORY_LIMIT: usize = 120;

/// JS `String(value)` for the shapes used as map keys (ids are numbers or
/// strings depending on the catalogue endpoint).
pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => {
            /* 5.0 must read "5", not "5.0": JS has one number type, so an id
               that arrived as a float still keys the same string. */
            if let Some(whole) = number.as_i64() {
                whole.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.fract() == 0.0 && float.abs() < 9.0e15 {
                    (float as i64).to_string()
                } else {
                    number.to_string()
                }
            } else {
                number.to_string()
            }
        }
        other => other.to_string(),
    }
}

/// `item.title || item.name` — an empty title is falsy in JS, so the name is
/// used instead of a blank caption.
fn title_of(item: &Value) -> &str {
    for key in ["title", "name"] {
        if let Some(text) = item.get(key).and_then(Value::as_str) {
            if !text.is_empty() {
                return text;
            }
        }
    }
    ""
}

fn map_at<'a>(state: &'a mut Value, key: &str) -> &'a mut Map<String, Value> {
    if !state.is_object() {
        *state = json!({});
    }
    let object = state.as_object_mut().expect("object");
    object
        .entry(key.to_string())
        .or_insert_with(|| json!({}));
    if !object[key].is_object() {
        object[key] = json!({});
    }
    object
        .get_mut(key)
        .and_then(Value::as_object_mut)
        .expect("object")
}

fn array_at<'a>(state: &'a mut Value, key: &str) -> &'a mut Vec<Value> {
    if !state.is_object() {
        *state = json!({});
    }
    let object = state.as_object_mut().expect("object");
    object
        .entry(key.to_string())
        .or_insert_with(|| json!([]));
    if !object[key].is_array() {
        object[key] = json!([]);
    }
    object
        .get_mut(key)
        .and_then(Value::as_array_mut)
        .expect("array")
}

/// `id + ':' + (season ?? 0) + ':' + (episode ?? 0)`
pub fn progress_key(id: &str, season: Option<i64>, episode: Option<i64>) -> String {
    format!("{}:{}:{}", id, season.unwrap_or(0), episode.unwrap_or(0))
}

/// `progressPercent`
pub fn progress_percent(entry: &Value) -> i64 {
    let duration = num(entry.get("duration"));
    if entry.is_null() || duration <= 0.0 {
        return 0;
    }
    let position = num(entry.get("position"));
    let percent = (position / duration * 100.0).round();
    percent.clamp(0.0, 100.0) as i64
}

/// `watchedFlag`: 1 is watched, 0 is explicitly not watched, anything else is
/// "no opinion" and the position heuristic decides.
pub fn watched_flag(flag: Option<&Value>) -> Option<bool> {
    let flag = flag?;
    let value = flag.as_f64();
    match value {
        Some(1.0) => Some(true),
        Some(0.0) => Some(false),
        _ => None,
    }
}

/// The `watched` computation of `refreshEpisodeMark`.
pub fn is_watched(entry: Option<&Value>, flag: Option<&Value>) -> bool {
    if let Some(value) = watched_flag(flag) {
        return value;
    }
    let Some(entry) = entry else {
        return false;
    };
    let position = num(entry.get("position"));
    let duration = num(entry.get("duration"));
    position > 20.0 || (duration > 0.0 && position / duration >= 0.05)
}

/// Keep the newest `limit` entries, the way `saveProgress` trims the map.
pub fn trim_progress(progress: &Value, limit: usize) -> Value {
    let mut rows: Vec<(&String, &Value)> = progress
        .as_object()
        .map(|map| map.iter().collect())
        .unwrap_or_default();
    if rows.len() <= limit {
        return progress.clone();
    }
    rows.sort_by(|left, right| {
        let mine = num(left.1.get("updatedAt"));
        let theirs = num(right.1.get("updatedAt"));
        theirs.partial_cmp(&mine).unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut out = Map::new();
    for (key, value) in rows.into_iter().take(limit) {
        out.insert(key.clone(), value.clone());
    }
    Value::Object(out)
}

/// `progressFor`: the freshest entry of one title.
pub fn pick_progress(progress: &Value, id: &str) -> Option<Value> {
    let mut rows: Vec<&Value> = progress
        .as_object()
        .map(|map| map.values().collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .filter(|row| row.get("id").map(js_string).as_deref() == Some(id))
        .collect();
    if rows.is_empty() {
        return None;
    }
    rows.sort_by(|left, right| {
        let mine = num(left.get("updatedAt"));
        let theirs = num(right.get("updatedAt"));
        theirs.partial_cmp(&mine).unwrap_or(std::cmp::Ordering::Equal)
    });
    Some(rows[0].clone())
}

/// `saveProgress` parity: the new entry replaces the old one, an unknown audio
/// track never erases a known one, a hidden «continue» card is re-enabled, and
/// the map is trimmed to `limit` newest entries.
pub fn save_progress(state: &mut Value, key: &str, entry: Value, limit: usize) -> Value {
    if key.is_empty() {
        return state.clone();
    }
    let mut entry = entry;
    if !entry.is_object() {
        entry = json!({});
    }

    let previous = state
        .get("progress")
        .and_then(|progress| progress.get(key))
        .cloned();

    if let Some(previous) = previous {
        let previous_audio = previous.get("audioTitle").and_then(Value::as_str).unwrap_or("");
        let next_audio = entry.get("audioTitle").and_then(Value::as_str).unwrap_or("");
        if !previous_audio.is_empty() && next_audio.is_empty() {
            if let Some(object) = entry.as_object_mut() {
                object.insert("audioTitle".to_string(), json!(previous_audio));
            }
        }
    }

    let entry_id = entry.get("id").map(js_string).unwrap_or_default();
    map_at(state, "progress").insert(key.to_string(), entry);

    if !entry_id.is_empty() {
        if let Some(hidden) = state.get_mut("hiddenContinue").and_then(Value::as_object_mut) {
            hidden.remove(&entry_id);
        }
    }

    let trimmed = {
        let progress = state.get("progress").cloned().unwrap_or_else(|| json!({}));
        trim_progress(&progress, limit)
    };
    if let Some(object) = state.as_object_mut() {
        object.insert("progress".to_string(), trimmed);
    }
    state.clone()
}

/// `setEpisodeWatched`: the manual override, and clearing the mark also drops
/// the resume point (the two must not disagree).
pub fn set_episode_watched(
    state: &mut Value,
    id: &str,
    season: Option<i64>,
    episode: Option<i64>,
    watched: bool,
) -> Value {
    let key = progress_key(id, season, episode);
    map_at(state, "watched").insert(key.clone(), json!(if watched { 1 } else { 0 }));
    if !watched {
        if let Some(progress) = state.get_mut("progress").and_then(Value::as_object_mut) {
            progress.remove(&key);
        }
    }
    state.clone()
}

/// `continueWatching`: one card per title, the freshest entry wins.
pub fn continue_watching(state: &Value, limit: usize) -> Vec<Value> {
    let hidden = state.get("hiddenContinue").cloned().unwrap_or_else(|| json!({}));
    let mut order: Vec<String> = Vec::new();
    let mut picked: Vec<Value> = Vec::new();

    let entries: Vec<&Value> = state
        .get("progress")
        .and_then(Value::as_object)
        .map(|map| map.values().collect::<Vec<_>>())
        .unwrap_or_default();

    for entry in entries {
        if !entry.is_object() {
            continue;
        }
        let duration = num(entry.get("duration"));
        if duration <= 0.0 {
            continue;
        }
        let title_key = entry
            .get("id")
            .map(js_string)
            .unwrap_or_default();
        let hide_at = hidden.get(&title_key).map(|value| num(Some(value))).unwrap_or(0.0);
        let updated = num(entry.get("updatedAt"));
        if hide_at > 0.0 && updated <= hide_at {
            continue;
        }
        let position = num(entry.get("position"));
        let season = num(entry.get("season"));
        let series_start = season > 0.0 && position >= 0.0;
        if !(position > 20.0 || series_start) {
            continue;
        }
        if position >= duration - 15.0 {
            continue;
        }
        match order.iter().position(|existing| existing == &title_key) {
            Some(index) => {
                let current = num(picked[index].get("updatedAt"));
                if updated > current {
                    picked[index] = entry.clone();
                }
            }
            None => {
                order.push(title_key);
                picked.push(entry.clone());
            }
        }
    }

    picked.sort_by(|left, right| {
        let mine = num(left.get("updatedAt"));
        let theirs = num(right.get("updatedAt"));
        theirs.partial_cmp(&mine).unwrap_or(std::cmp::Ordering::Equal)
    });
    picked.truncate(limit.max(1));
    picked
}

/// `addHistory`
pub fn add_history(state: &mut Value, item: &Value, now_ms: u64) -> Value {
    let id = item.get("id").cloned().unwrap_or(Value::Null);
    let key = js_string(&id);
    let title = title_of(item);

    let history = array_at(state, "history");
    history.retain(|row| row.get("id").map(js_string).as_deref() != Some(key.as_str()));
    history.insert(
        0,
        json!({
            "id": id,
            "title": title,
            "poster": item.get("poster").cloned().unwrap_or(Value::Null),
            "year": item.get("year").cloned().unwrap_or(Value::Null),
            "type": item.get("type").cloned().unwrap_or(Value::Null),
            "at": now_ms
        }),
    );
    history.truncate(HISTORY_LIMIT);

    if let Some(hidden) = state.get_mut("historyHidden").and_then(Value::as_object_mut) {
        hidden.remove(&key);
    }
    state.clone()
}

/// `forgetProgress`: drop every resume point of the title and hide the card
/// until something newer is watched.
pub fn forget_progress(state: &mut Value, id: &str, now_ms: u64) -> Value {
    if let Some(progress) = state.get_mut("progress").and_then(Value::as_object_mut) {
        progress.retain(|_, row| row.get("id").map(js_string).as_deref() != Some(id));
    }
    map_at(state, "hiddenContinue").insert(id.to_string(), json!(now_ms));
    state.clone()
}

/// `toggleFavorite`, returns the new state of the flag.
pub fn toggle_favorite(state: &mut Value, item: &Value, now_ms: u64) -> bool {
    let key = item.get("id").map(js_string).unwrap_or_default();
    if key.is_empty() {
        return false;
    }
    let watched = {
        let favorites = map_at(state, "favorites");
        if favorites.contains_key(&key) {
            favorites.remove(&key);
            false
        } else {
            let title = title_of(item).to_string();
            favorites.insert(
                key,
                json!({
                    "id": item.get("id").cloned().unwrap_or(Value::Null),
                    "title": title,
                    "poster": item.get("poster").cloned().unwrap_or(Value::Null),
                    "year": item.get("year").cloned().unwrap_or(Value::Null),
                    "type": item.get("type").cloned().unwrap_or(Value::Null),
                    "addedAt": now_ms
                }),
            );
            true
        }
    };
    watched
}

/// `mergeLibrary`: newest favourite/progress/history wins, watched flags are
/// overlaid wholesale — exactly what the sync code does on both sides.
pub fn merge_library(base: &Value, incoming: &Value) -> Value {
    let mut favorites = base
        .get("favorites")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(rows) = incoming.get("favorites").and_then(Value::as_object) {
        for (key, item) in rows {
            let newer = match favorites.get(key) {
                None => true,
                Some(old) => {
                    num(item.get("addedAt")) >= num(old.get("addedAt"))
                }
            };
            if newer {
                favorites.insert(key.clone(), item.clone());
            }
        }
    }

    let mut progress = base
        .get("progress")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(rows) = incoming.get("progress").and_then(Value::as_object) {
        for (key, item) in rows {
            let newer = match progress.get(key) {
                None => true,
                Some(old) => num(item.get("updatedAt")) >= num(old.get("updatedAt")),
            };
            if newer {
                progress.insert(key.clone(), item.clone());
            }
        }
    }

    let mut order: Vec<String> = Vec::new();
    let mut newest: Vec<Value> = Vec::new();
    let base_history = base
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let incoming_history = incoming
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for item in base_history.iter().chain(incoming_history.iter()) {
        let id = match item.get("id") {
            Some(value) if !value.is_null() => js_string(value),
            _ => continue,
        };
        match order.iter().position(|existing| existing == &id) {
            Some(index) => {
                if num(item.get("at")) >= num(newest[index].get("at")) {
                    newest[index] = item.clone();
                }
            }
            None => {
                order.push(id);
                newest.push(item.clone());
            }
        }
    }
    newest.sort_by(|left, right| {
        let mine = num(left.get("at"));
        let theirs = num(right.get("at"));
        theirs.partial_cmp(&mine).unwrap_or(std::cmp::Ordering::Equal)
    });
    newest.truncate(HISTORY_LIMIT);

    let mut watched = base
        .get("watched")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(rows) = incoming.get("watched").and_then(Value::as_object) {
        for (key, value) in rows {
            watched.insert(key.clone(), value.clone());
        }
    }

    json!({
        "favorites": favorites,
        "progress": progress,
        "history": newest,
        "watched": watched
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: u64, updated: u64, position: f64, duration: f64) -> Value {
        json!({
            "id": id, "season": 5, "episode": 5,
            "position": position, "duration": duration, "updatedAt": updated
        })
    }

    #[test]
    fn percent_is_clamped() {
        assert_eq!(progress_percent(&entry(1, 0, 300.0, 1200.0)), 25);
        assert_eq!(progress_percent(&entry(1, 0, 5000.0, 1200.0)), 100);
        assert_eq!(progress_percent(&entry(1, 0, 10.0, 0.0)), 0);
        assert_eq!(progress_percent(&Value::Null), 0);
    }

    #[test]
    fn manual_flag_beats_the_heuristic() {
        assert_eq!(watched_flag(Some(&json!(1))), Some(true));
        assert_eq!(watched_flag(Some(&json!(0))), Some(false));
        assert_eq!(watched_flag(Some(&Value::Null)), None);
        assert!(is_watched(Some(&entry(1, 0, 600.0, 1200.0)), None));
        assert!(!is_watched(Some(&entry(1, 0, 600.0, 1200.0)), Some(&json!(0))));
        assert!(is_watched(Some(&entry(1, 0, 5.0, 1200.0)), Some(&json!(1))));
        assert!(!is_watched(Some(&entry(1, 0, 5.0, 1200.0)), None));
    }

    #[test]
    fn save_progress_keeps_a_known_audio_track() {
        let mut state = json!({
            "progress": { "7:5:5": { "id": 7, "season": 5, "episode": 5, "position": 10,
                                      "duration": 100, "updatedAt": 1,
                                      "audioTitle": "Дубляж" } }
        });
        save_progress(&mut state, "7:5:5", json!({ "id": 7, "position": 20, "duration": 100, "updatedAt": 2 }), 400);
        let row = &state["progress"]["7:5:5"];
        assert_eq!(row.get("audioTitle").and_then(Value::as_str), Some("Дубляж"));
        assert_eq!(row.get("position").and_then(Value::as_f64), Some(20.0));
    }

    #[test]
    fn save_progress_re_enables_a_hidden_card() {
        let mut state = json!({ "progress": {}, "hiddenContinue": { "9": 111 } });
        save_progress(&mut state, "9:0:1", entry(9, 222, 30.0, 600.0), 400);
        assert!(state["hiddenContinue"].get("9").is_none());
    }

    #[test]
    fn progress_is_trimmed_to_the_newest_entries() {
        let mut progress = Map::new();
        for i in 0..401u64 {
            progress.insert(format!("{i}:0:1"), json!({ "id": i, "updatedAt": i }));
        }
        let trimmed = trim_progress(&Value::Object(progress), 400);
        assert_eq!(trimmed.as_object().map(Map::len), Some(400));
        assert!(trimmed.get("0:0:1").is_none(), "the oldest entry must go");
        assert!(trimmed.get("400:0:1").is_some());
    }

    #[test]
    fn empty_key_is_a_no_op() {
        let mut state = json!({ "progress": { "a": 1 } });
        let before = state.clone();
        save_progress(&mut state, "", json!({ "id": 1 }), 400);
        assert_eq!(state, before);
    }

    #[test]
    fn watched_mark_off_drops_the_resume_point() {
        let mut state = json!({ "progress": { "3:1:2": { "id": 3 } }, "watched": {} });
        set_episode_watched(&mut state, "3", Some(1), Some(2), false);
        assert_eq!(state["watched"]["3:1:2"], json!(0));
        assert!(state["progress"].get("3:1:2").is_none());
    }

    #[test]
    fn continue_watching_picks_the_freshest_per_title() {
        let state = json!({
            "progress": {
                "a": entry(1, 100, 300.0, 1200.0),
                "b": entry(1, 200, 400.0, 1200.0),
                "c": entry(2, 50, 1190.0, 1200.0),
                "d": entry(3, 300, 0.0, 0.0)
            }
        });
        let rows = continue_watching(&state, 20);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("position").and_then(Value::as_f64), Some(400.0));
    }

    #[test]
    fn continue_watching_respects_a_manual_removal() {
        let state = json!({
            "progress": { "a": entry(1, 100, 300.0, 1200.0) },
            "hiddenContinue": { "1": 150 }
        });
        assert!(continue_watching(&state, 20).is_empty());
        let state = json!({
            "progress": { "a": entry(1, 200, 300.0, 1200.0) },
            "hiddenContinue": { "1": 150 }
        });
        assert_eq!(continue_watching(&state, 20).len(), 1);
    }

    #[test]
    fn history_is_newest_first_and_deduplicated() {
        let mut state = json!({ "history": [] });
        add_history(&mut state, &json!({ "id": 1, "title": "А" }), 10);
        add_history(&mut state, &json!({ "id": 2, "title": "Б" }), 20);
        add_history(&mut state, &json!({ "id": 1, "title": "А" }), 30);
        let rows = state["history"].as_array().cloned().unwrap_or_default();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("id").and_then(Value::as_i64), Some(1));
        assert_eq!(rows[1].get("id").and_then(Value::as_i64), Some(2));
    }

    #[test]
    fn favourite_toggles_both_ways() {
        let mut state = json!({ "favorites": {} });
        assert!(toggle_favorite(&mut state, &json!({ "id": 5, "name": "Фильм" }), 7));
        assert_eq!(state["favorites"]["5"]["title"], json!("Фильм"));
        assert!(!toggle_favorite(&mut state, &json!({ "id": 5 }), 8));
        assert!(state["favorites"].get("5").is_none());
    }

    #[test]
    fn library_merge_takes_the_newer_row() {
        let base = json!({
            "favorites": { "1": { "id": 1, "addedAt": 10 } },
            "progress": { "1:0:1": { "id": 1, "updatedAt": 10, "position": 10 } },
            "history": [{ "id": 1, "at": 10 }],
            "watched": { "1:0:1": 1 }
        });
        let incoming = json!({
            "favorites": { "1": { "id": 1, "addedAt": 20 } },
            "progress": { "1:0:1": { "id": 1, "updatedAt": 5, "position": 99 } },
            "history": [{ "id": 1, "at": 30 }],
            "watched": { "1:0:1": 0 }
        });
        let merged = merge_library(&base, &incoming);
        assert_eq!(merged["favorites"]["1"]["addedAt"], json!(20));
        assert_eq!(merged["progress"]["1:0:1"]["position"], json!(10));
        assert_eq!(merged["history"][0]["at"], json!(30));
        assert_eq!(merged["watched"]["1:0:1"], json!(0));
    }

    #[test]
    fn keys_use_the_js_string_form() {
        assert_eq!(progress_key("7", Some(5), Some(5)), "7:5:5");
        assert_eq!(progress_key("7", None, None), "7:0:0");
        assert_eq!(js_string(&json!(7.0)), "7");
    }
}
