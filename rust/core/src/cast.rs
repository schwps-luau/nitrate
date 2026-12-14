//! Episode cast assembly, ported from `episodeCastFor` (`src/app.js:2711`).
//!
//! The renderer still owns every request (IMDb GraphQL, the catalogue): this
//! module takes the three answers and decides which catalogue actor a credit
//! belongs to, what the row is called and which photo wins. That decision used
//! to be sixty lines of maps and `||` chains inside the fetch helper.

use serde_json::{json, Value};

use crate::num;
use crate::state_rules::js_string;
use crate::text::norm_name;

/// First truthy string among `keys`, the way `a || b || c` picks one.
fn first_text(row: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(text) = row.get(*key) {
            let text = match text {
                Value::String(text) => text.clone(),
                Value::Null => continue,
                other => js_string(other),
            };
            if !text.is_empty() {
                return text;
            }
        }
    }
    String::new()
}

fn trimmed(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// One catalogue actor, found either by the English credit name, the Russian
/// label, or the character name (episode credits only carry English names, so
/// the character is the reliable bridge).
fn find_actor<'a>(actor_map: &'a [(String, Value)], key: &str) -> Option<&'a Value> {
    if key.is_empty() {
        return None;
    }
    actor_map
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, actor)| actor)
}

/// `episodeCastFor` parity, from `const items = []` to the rows.
///
/// `actors` is the catalogue cast, `credits` the IMDb billing for the episode
/// (or film), `names` a `{ "nm123": { ru, en } }` map, `year` the release year
/// credited to those rows.
pub fn episode_cast(actors: &Value, credits: &Value, names: &Value, year: f64, limit: usize) -> Vec<Value> {
    let catalogue: Vec<Value> = actors.as_array().cloned().unwrap_or_default();

    /* `byRu` and `byEn` are both keyed by the Russian label: the catalogue
       keeps guests under their original name too, so one key serves both. */
    let mut by_name: Vec<(String, Value)> = Vec::new();
    let mut by_char: Vec<(String, Value)> = Vec::new();
    for actor in &catalogue {
        let ru = norm_name(actor.get("name").and_then(Value::as_str).unwrap_or(""));
        if !ru.is_empty() && !by_name.iter().any(|(key, _)| key == &ru) {
            by_name.push((ru, actor.clone()));
        }
        let characters: Vec<Value> = match actor.get("characters") {
            Some(Value::Array(rows)) => rows.clone(),
            _ => vec![actor.get("character").cloned().unwrap_or(Value::Null)],
        };
        for value in characters {
            let Some(text) = value.as_str() else { continue };
            let key = norm_name(text);
            if !key.is_empty() && !by_char.iter().any(|(existing, _)| existing == &key) {
                by_char.push((key, actor.clone()));
            }
        }
    }

    let mut items: Vec<Value> = Vec::new();
    for credit in credits.as_array().cloned().unwrap_or_default() {
        if items.len() >= limit {
            break;
        }
        let imdb = credit.get("imdb").and_then(Value::as_str).unwrap_or("");
        let info = names.get(imdb).cloned().unwrap_or(Value::Null);
        let ru = info
            .get("ru")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let en = credit
            .get("en")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        let hit = find_actor(&by_name, &norm_name(&en))
            .or_else(|| find_actor(&by_name, &norm_name(&ru)))
            .or_else(|| {
                let mut candidates: Vec<String> = Vec::new();
                candidates.push(trimmed(&credit, "character"));
                if let Some(rows) = credit.get("characters").and_then(Value::as_array) {
                    candidates.extend(rows.iter().filter_map(|row| row.as_str()).map(str::to_string));
                }
                candidates
                    .into_iter()
                    .map(|value| norm_name(&value))
                    .find_map(|key| find_actor(&by_char, &key))
            });

        let name = hit
            .and_then(|actor| actor.get("name").and_then(Value::as_str))
            .map(str::to_string)
            .filter(|text| !text.is_empty())
            .or_else(|| if ru.is_empty() { None } else { Some(ru.clone()) })
            .or_else(|| if en.is_empty() { None } else { Some(en.clone()) });
        let Some(name) = name else { continue };

        let role = trimmed(&credit, "character");
        let catalog_photo = hit
            .map(|actor| first_text(actor, &["avatar_url", "photo_url", "profile_url"]))
            .unwrap_or_default();
        let credit_img = credit
            .get("img")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let key = if !imdb.is_empty() {
            imdb.to_string()
        } else {
            format!("{}|{}", norm_name(&en), norm_name(&role))
        };
        let id = hit
            .and_then(|actor| actor.get("id"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null);

        items.push(json!({
            "key": key,
            "id": id,
            "name": name,
            "role": role,
            "alias": "",
            "photo": if catalog_photo.is_empty() { credit_img.clone() } else { catalog_photo.clone() },
            "photoKind": if catalog_photo.is_empty() {
                if credit_img.is_empty() { "" } else { "imdb" }
            } else {
                "catalog"
            },
            "imdbId": imdb,
            "en": en,
            "year": year
        }));
    }
    items
}

/// `imdbPrimaries` (`src/app.js:2788`): keep only well-formed `nm…` ids, at
/// most 40 unique ones, and drop stills that are too wide to be a headshot.
pub fn primary_ids(ids: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for row in ids.as_array().cloned().unwrap_or_default() {
        let id = match row {
            Value::String(text) => text.trim().to_string(),
            Value::Number(number) => js_string(&Value::Number(number)),
            _ => String::new(),
        };
        let shaped = id.strip_prefix("nm").map(|rest| {
            !rest.is_empty() && rest.chars().all(|ch| ch.is_ascii_digit())
        });
        if shaped != Some(true) || out.iter().any(|seen| seen == &id) {
            continue;
        }
        out.push(id);
        if out.len() >= 40 {
            break;
        }
    }
    out
}

/// The `height < width * 0.9` guard from `imdbPrimaries`: a wide still crops
/// into a stranger's shoulder.
pub fn acceptable_headshot(width: f64, height: f64) -> bool {
    !(width > 0.0 && height > 0.0 && height < width * 0.9)
}

/// Year hint above zero, matching `Number(res.year) || Number(meta.year) || 0`.
pub fn cast_year(primary: Option<&Value>, fallback: Option<&Value>) -> f64 {
    let value = num(primary);
    if value != 0.0 {
        value
    } else {
        num(fallback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actors() -> Value {
        json!([
            {
                "id": 43394, "name": "Саймон Бейкер",
                "characters": ["Patrick Jane"], "character": "Patrick Jane",
                "avatar_url": "https://cdn/avatar.jpg"
            },
            {
                "id": 51000, "name": "Робин Тани",
                "character": "Teresa Lisbon"
            }
        ])
    }

    fn credits() -> Value {
        json!([
            {
                "imdb": "nm0001", "en": "Simon Baker", "character": "Patrick Jane",
                "characters": ["Patrick Jane"], "img": "https://imdb/baker.jpg"
            },
            {
                "imdb": "nm0002", "en": "Guest Actor", "character": "Waiter",
                "characters": []
            },
            {
                "imdb": "nm0003", "en": "", "character": ""
            }
        ])
    }

    fn names() -> Value {
        json!({
            "nm0001": { "ru": "Саймон Бейкер", "en": "Simon Baker" },
            "nm0002": { "ru": "", "en": "Guest Actor" },
            "nm0003": { "ru": "", "en": "" }
        })
    }

    #[test]
    fn catalogue_row_wins_by_name_and_keeps_its_portrait() {
        let rows = episode_cast(&actors(), &credits(), &names(), 2009.0, 60);
        assert_eq!(rows.len(), 2, "the empty credit must be skipped");
        let first = &rows[0];
        assert_eq!(first.get("id").and_then(Value::as_i64), Some(43394));
        assert_eq!(first.get("name").and_then(Value::as_str), Some("Саймон Бейкер"));
        assert_eq!(first.get("role").and_then(Value::as_str), Some("Patrick Jane"));
        assert_eq!(first.get("photo").and_then(Value::as_str), Some("https://cdn/avatar.jpg"));
        assert_eq!(first.get("photoKind").and_then(Value::as_str), Some("catalog"));
        assert_eq!(first.get("year").and_then(Value::as_f64), Some(2009.0));
    }

    #[test]
    fn character_bridges_a_missing_name_hit() {
        let rows = episode_cast(&actors(), &credits(), &names(), 2009.0, 60);
        let guest = &rows[1];
        assert_eq!(guest.get("name").and_then(Value::as_str), Some("Guest Actor"));
        assert!(guest.get("id").map(Value::is_null).unwrap_or(true));
        assert_eq!(guest.get("photoKind").and_then(Value::as_str), Some(""));
        assert_eq!(guest.get("key").and_then(Value::as_str), Some("nm0002"));
    }

    #[test]
    fn limit_stops_the_billing_block() {
        let rows = episode_cast(&actors(), &credits(), &names(), 2009.0, 1);
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn no_credits_is_an_empty_list() {
        assert!(episode_cast(&actors(), &json!([]), &names(), 2009.0, 60).is_empty());
    }

    #[test]
    fn primary_ids_keep_only_imdb_shapes() {
        let ids = json!(["nm0001", " nm0001 ", "nm12a", "tt99", 42, "nm0002"]);
        assert_eq!(primary_ids(&ids), vec!["nm0001", "nm0002"]);
    }

    #[test]
    fn wide_stills_are_rejected() {
        assert!(acceptable_headshot(600.0, 800.0));
        assert!(!acceptable_headshot(800.0, 400.0));
        assert!(acceptable_headshot(0.0, 0.0));
    }

    #[test]
    fn year_prefers_the_episode() {
        assert_eq!(cast_year(Some(&json!(2009)), Some(&json!(2008))), 2009.0);
        assert_eq!(cast_year(Some(&json!(0)), Some(&json!(2008))), 2008.0);
        assert_eq!(cast_year(None, None), 0.0);
    }
}
