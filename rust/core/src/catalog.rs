//! Catalogue decisions that used to live in `src/app.js`: cast ranking, the
//! «Шедевр» title matching and the person-page project picker. Every function
//! here mirrors a named JS helper and nothing here invents behaviour the
//! renderer does not have.

use serde_json::{json, Value};

use crate::num;
use crate::text::norm_name;

/// `rankCast` (`src/app.js:241`): screen time wins, billing (`order`) is the
/// tiebreak, and titles without episode counts keep their billing order.
pub fn rank_cast(cast: &Value) -> Vec<Value> {
    let actors: Vec<Value> = cast.as_array().cloned().unwrap_or_default();
    if actors.len() < 2 {
        return actors;
    }
    let has_episodes = actors
        .iter()
        .any(|row| num(row.get("episode_count")) > 0.0);

    let episodes = |row: &Value| num(row.get("episode_count"));
    let billing = |row: &Value| {
        row.get("order")
            .and_then(Value::as_f64)
            .unwrap_or(9999.0)
    };

    let mut indexed: Vec<(usize, Value)> = actors.into_iter().enumerate().collect();
    indexed.sort_by(|(left_index, left), (right_index, right)| {
        if has_episodes {
            let (mine, theirs) = (episodes(left), episodes(right));
            if mine != theirs {
                /* descending: more episodes first */
                return theirs.partial_cmp(&mine).unwrap_or(std::cmp::Ordering::Equal);
            }
        }
        let (mine, theirs) = (billing(left), billing(right));
        if mine != theirs {
            return mine.partial_cmp(&theirs).unwrap_or(std::cmp::Ordering::Equal);
        }
        left_index.cmp(right_index)
    });
    indexed.into_iter().map(|(_, row)| row).collect()
}

/// Title fields the popularity match reads, in the order JS falls back.
fn folded(row: &Value, key: &str) -> String {
    row.get(key)
        .and_then(Value::as_str)
        .map(norm_name)
        .unwrap_or_default()
}

/// `resolveMasterpiece` (`src/app.js:1770`), minus the search request the
/// renderer makes: exact title (or original title) first, otherwise a prefix
/// match; the year hint is a hard filter within ±1 year; the IMDb rating
/// breaks a tie.
///
/// `entry` is `{ kind: "film"|"serial", name, year }`, `candidates` is the
/// `/search` answer.
pub fn resolve_masterpiece(entry: &Value, candidates: &Value) -> Value {
    let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("film");
    let name = entry.get("name").and_then(Value::as_str).unwrap_or("");
    let year = num(entry.get("year"));
    let wanted = norm_name(name);

    let pool: Vec<&Value> = candidates
        .as_array()
        .map(|rows| rows.iter().collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .filter(|row| {
            let is_series = num(row.get("type")) == 3.0;
            if kind == "serial" {
                is_series
            } else {
                !is_series
            }
        })
        .collect();

    let exact: Vec<&Value> = pool
        .iter()
        .copied()
        .filter(|row| folded(row, "name") == wanted || folded(row, "origin_name") == wanted)
        .collect();
    let loose: Vec<&Value> = pool
        .iter()
        .copied()
        .filter(|row| !wanted.is_empty() && folded(row, "name").starts_with(&wanted))
        .collect();
    let chosen = if exact.is_empty() { loose } else { exact };

    let mut ranked: Vec<(f64, f64, usize, Value)> = chosen
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let diff = if year > 0.0 {
                (num(row.get("year")) - year).abs()
            } else {
                0.0
            };
            /* rating descending: negate it so the whole tuple sorts ascending */
            (diff, -num(row.get("imdb_rating")), index, row.clone())
        })
        .filter(|(diff, _, _, _)| year <= 0.0 || *diff <= 1.0)
        .collect();

    ranked.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left.1.partial_cmp(&right.1).unwrap_or(std::cmp::Ordering::Equal))
            .then(left.2.cmp(&right.2))
    });

    ranked
        .into_iter()
        .next()
        .map(|(_, _, _, row)| row)
        .unwrap_or(Value::Null)
}

/// `pickProject` (`src/app.js:3013`) — the person page picks one catalogue row
/// per Wikidata credit. An English original-title hit scores 4, a Russian name
/// hit 3 (2 without a year), an English name hit 3; anything below 2 is not a
/// match at all.
pub fn pick_project(row: &Value, items: &Value) -> Value {
    let ru = norm_name(row.get("ru").and_then(Value::as_str).unwrap_or(""));
    let en = norm_name(row.get("en").and_then(Value::as_str).unwrap_or(""));
    let year = num(row.get("year"));

    let mut best = Value::Null;
    let mut best_score = 0;
    for item in items.as_array().cloned().unwrap_or_default() {
        let item_year = num(item.get("year"));
        let year_ok = year == 0.0 || item_year == 0.0 || (item_year - year).abs() <= 1.0;
        if !year_ok {
            continue;
        }
        let name = folded(&item, "name");
        let origin = folded(&item, "origin_name");
        let score = if !en.is_empty() && !origin.is_empty() && origin == en {
            4
        } else if !ru.is_empty() && name == ru {
            if year != 0.0 {
                3
            } else {
                2
            }
        } else if !en.is_empty() && name == en {
            3
        } else {
            0
        };
        if score > best_score {
            best = item.clone();
            best_score = score;
        }
    }
    if best_score >= 2 {
        best
    } else {
        Value::Null
    }
}

/// Keep the first row per `id` — `masterpieceItems` deduplicates its shelf.
pub fn dedupe_by_id(items: &Value) -> Vec<Value> {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<Value> = Vec::new();
    for row in items.as_array().cloned().unwrap_or_default() {
        let id = row
            .get("id")
            .map(|value| match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .unwrap_or_default();
        if id.is_empty() || seen.iter().any(|existing| existing == &id) {
            continue;
        }
        seen.push(id);
        out.push(row);
    }
    out
}

/// The fields the «Шедевр» shelf keeps, in the order the renderer stores them.
pub fn masterpiece_row(item: &Value) -> Value {
    let field = |key: &str| item.get(key).cloned().unwrap_or(Value::Null);
    json!({
        "id": field("id"),
        "type": field("type"),
        "name": field("name"),
        "origin_name": field("origin_name"),
        "poster": field("poster"),
        "year": field("year"),
        "quality": field("quality"),
        "serial_status": field("serial_status"),
        "imdb_rating": field("imdb_rating"),
        "kp_rating": field("kp_rating")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows() -> Value {
        json!([
            { "id": 1, "name": "Крёстный отец", "year": 1972, "type": 1, "imdb_rating": 9.2 },
            { "id": 2, "name": "Крёстный отец", "year": 2022, "type": 1, "imdb_rating": 5.0 },
            { "id": 3, "name": "Крёстный отец 2", "year": 1974, "type": 1, "imdb_rating": 9.0 }
        ])
    }

    #[test]
    fn masterpiece_prefers_the_matching_year() {
        let entry = json!({ "kind": "film", "name": "Крёстный отец", "year": 2022 });
        let hit = resolve_masterpiece(&entry, &rows());
        assert_eq!(hit.get("id").and_then(Value::as_i64), Some(2));
    }

    #[test]
    fn masterpiece_falls_back_to_prefix() {
        let entry = json!({ "kind": "film", "name": "Крёстный отец 2", "year": 1974 });
        let hit = resolve_masterpiece(&entry, &rows());
        assert_eq!(hit.get("id").and_then(Value::as_i64), Some(3));
    }

    #[test]
    fn masterpiece_respects_the_kind() {
        let entry = json!({ "kind": "serial", "name": "Крёстный отец", "year": 1972 });
        assert!(resolve_masterpiece(&entry, &rows()).is_null());
    }

    #[test]
    fn masterpiece_drops_a_distant_year() {
        let entry = json!({ "kind": "film", "name": "Крёстный отец", "year": 1990 });
        assert!(resolve_masterpiece(&entry, &rows()).is_null());
    }

    #[test]
    fn masterpiece_breaks_a_tie_on_the_rating() {
        let candidates = json!([
            { "id": 10, "name": "Служебный роман", "year": 1977, "type": 1, "imdb_rating": 7.9 },
            { "id": 11, "name": "Служебный роман", "year": 1977, "type": 1, "imdb_rating": 8.4 }
        ]);
        let entry = json!({ "kind": "film", "name": "Служебный роман", "year": 1977 });
        let hit = resolve_masterpiece(&entry, &candidates);
        assert_eq!(hit.get("id").and_then(Value::as_i64), Some(11));
    }

    #[test]
    fn cast_ranks_by_screen_time_then_billing() {
        let cast = json!([
            { "name": "Simon Baker", "order": 1, "episode_count": 151 },
            { "name": "Amanda Righetti", "order": 249, "episode_count": 139 },
            { "name": "Robin Tunney", "order": 2, "episode_count": 151 },
            { "name": "Guest", "order": 3 }
        ]);
        let ranked = rank_cast(&cast);
        let names: Vec<&str> = ranked
            .iter()
            .map(|row| row.get("name").and_then(Value::as_str).unwrap_or(""))
            .collect();
        assert_eq!(
            names,
            ["Simon Baker", "Robin Tunney", "Amanda Righetti", "Guest"]
        );
    }

    #[test]
    fn cast_without_episode_counts_keeps_billing_order() {
        let cast = json!([
            { "name": "B", "order": 2 },
            { "name": "A", "order": 1 }
        ]);
        let ranked = rank_cast(&cast);
        assert_eq!(ranked[0].get("name").and_then(Value::as_str), Some("A"));
    }

    #[test]
    fn dedupe_keeps_the_first_row() {
        let items = json!([{ "id": 7, "name": "a" }, { "id": 7, "name": "b" }, { "id": 8, "name": "c" }]);
        let out = dedupe_by_id(&items);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].get("name").and_then(Value::as_str), Some("a"));
    }

    #[test]
    fn project_match_prefers_the_original_title() {
        let items = json!([
            { "id": 1, "name": "Менталист", "origin_name": "The Mentalist", "year": 2008 },
            { "id": 2, "name": "Менталист", "origin_name": "Der Mentalist", "year": 2008 }
        ]);
        let credit = json!({ "ru": "Менталист", "en": "The Mentalist", "year": 2008 });
        let hit = pick_project(&credit, &items);
        assert_eq!(hit.get("id").and_then(Value::as_i64), Some(1));
    }

    #[test]
    fn project_match_needs_the_year() {
        let items = json!([{ "id": 1, "name": "Служебный роман", "year": 2026 }]);
        let credit = json!({ "ru": "Служебный роман", "en": "", "year": 1977 });
        assert!(pick_project(&credit, &items).is_null());
    }

    #[test]
    fn project_match_without_a_year_scores_two() {
        let items = json!([{ "id": 1, "name": "Служебный роман", "year": 1977 }]);
        let credit = json!({ "ru": "Служебный роман", "en": "" });
        let hit = pick_project(&credit, &items);
        assert_eq!(hit.get("id").and_then(Value::as_i64), Some(1));
    }
}
