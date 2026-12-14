//! Account plumbing that used to sit inside `src/app.js`: the payload sent to
//! Lift, the shape read back from it, and the rule that decides which side of
//! a conflict wins.
//!
//! Everything here works on plain JSON, so the renderer keeps the network and
//! the wasm module keeps the mapping.

use serde_json::{json, Map, Value};

use crate::num;
use crate::state_rules::js_string;

fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => js_string(other),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Null) | None => false,
        Some(Value::Bool(on)) => *on,
        Some(Value::Number(number)) => number.as_f64().map(|n| n != 0.0).unwrap_or(false),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(rows)) => !rows.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

/// `officialProgressPayload` (`src/app.js:722`): nothing is sent for a film
/// without a position, and a series episode is sent even at 0:00.
pub fn progress_payload(entry: &Value) -> Value {
    if !entry.is_object() {
        return Value::Null;
    }
    let id = entry.get("id");
    if !truthy(id) && !matches!(id, Some(Value::Number(n)) if n.as_f64() == Some(0.0)) {
        if id.is_none() || id == Some(&Value::Null) {
            return Value::Null;
        }
    }
    let position = num(entry.get("position"));
    let duration = num(entry.get("duration"));
    if !(position > 0.0) {
        return Value::Null;
    }
    let season = num(entry.get("season"));
    let episode = match entry.get("episode") {
        Some(Value::Null) | None => String::new(),
        Some(value) => text(value).trim().to_string(),
    };
    let is_series = season > 0.0 && !episode.is_empty();
    json!({
        "id": num(entry.get("id")).floor() as i64,
        "season": if is_series { season as i64 } else { 0 },
        "episode": if is_series { Value::String(episode) } else { Value::String(String::new()) },
        "position": (position * 100.0).round() / 100.0,
        "duration": (duration * 100.0).round() / 100.0,
        "subtitlesDisabled": truthy(entry.get("subtitlesDisabled")),
        "audioTitle": text(&entry.get("audioTitle").cloned().unwrap_or(Value::Null)),
        "subtitleLabel": text(&entry.get("subtitleLabel").cloned().unwrap_or(Value::Null))
    })
}

/// `unwrapProgress` (`src/app.js:783`): servers wrap the row in one of five
/// envelopes, and the first truthy object is the row.
pub fn unwrap_progress(raw: &Value) -> Value {
    if !raw.is_object() {
        return Value::Null;
    }
    for key in ["progress", "item", "data", "result"] {
        let inner = raw.get(key);
        if truthy(inner) {
            return inner.cloned().unwrap_or(Value::Null);
        }
    }
    raw.clone()
}

/// `serverProgressToEntry` (`src/app.js:788`).
pub fn server_progress_to_entry(raw: &Value, id: &str, meta: &Value) -> Value {
    let progress = unwrap_progress(raw);
    if !progress.is_object() {
        return Value::Null;
    }
    let position = match progress.get("position").filter(|value| !value.is_null()) {
        Some(value) => num(Some(value)),
        None => num(progress.get("positionMs")) / 1000.0,
    };
    let duration = match progress.get("duration").filter(|value| !value.is_null()) {
        Some(value) => num(Some(value)),
        None => num(progress.get("durationMs")) / 1000.0,
    };
    let season = num(progress.get("season"));
    let episode = match progress.get("episode") {
        Some(Value::Null) | None => String::new(),
        Some(value) => text(value).trim().to_string(),
    };
    /* The phone stores "you are on S5E7, 0:00" as a real entry. */
    if !(position > 0.0) && !(season > 0.0 && !episode.is_empty()) {
        return Value::Null;
    }
    let mut updated_at = 0.0;
    for key in ["updatedAt", "updated_at", "updatedAtMs", "updated_at_ms", "lastUpdatedAt"] {
        let value = num(progress.get(key));
        if value != 0.0 {
            updated_at = value;
            break;
        }
    }
    let field = |key: &str| -> Value {
        meta.get(key).cloned().filter(|value| !value.is_null()).unwrap_or(json!(""))
    };
    json!({
        "id": id,
        "title": field("title"),
        "poster": field("poster"),
        "year": field("year"),
        "type": field("type"),
        "season": if season > 0.0 { season as i64 } else { 0 },
        "episode": if season > 0.0 { Value::String(episode) } else { Value::String(String::new()) },
        "position": position,
        "duration": duration,
        "subtitlesDisabled": truthy(progress.get("subtitlesDisabled")),
        "audioTitle": text(&progress.get("audioTitle").cloned().unwrap_or(Value::Null)),
        "subtitleLabel": text(&progress.get("subtitleLabel").cloned().unwrap_or(Value::Null)),
        "updatedAt": updated_at,
        "source": "lift"
    })
}

/// `chooseProgress` (`src/app.js:819`): a local write younger than a minute
/// always wins, because it just came from this machine's player.
pub fn choose_progress(local: &Value, remote: &Value, now_ms: f64) -> Value {
    if !remote.is_object() {
        return if local.is_object() { local.clone() } else { Value::Null };
    }
    if !local.is_object() {
        return remote.clone();
    }
    if now_ms - num(local.get("updatedAt")) < 60000.0 {
        return local.clone();
    }
    let local_at = num(local.get("updatedAt"));
    let remote_at = num(remote.get("updatedAt"));
    if remote_at > local_at {
        return remote.clone();
    }
    if remote_at == 0.0 && num(remote.get("position")) > num(local.get("position")) + 30.0 {
        return remote.clone();
    }
    local.clone()
}

/// `contentIdOf` (`src/app.js:868`).
pub fn content_id_of(item: &Value) -> String {
    if !item.is_object() {
        return String::new();
    }
    match item.get("id").filter(|value| !value.is_null()) {
        Some(value) => text(value).trim().to_string(),
        None => text(&item.get("contentId").cloned().unwrap_or(Value::Null))
            .trim()
            .to_string(),
    }
}

/// `idValue` (`src/app.js:872`): numeric-looking ids travel as numbers.
pub fn id_value(id: &Value) -> Value {
    let raw = text(id);
    if !raw.is_empty() && raw.chars().all(|ch| ch.is_ascii_digit()) {
        if let Ok(number) = raw.parse::<u64>() {
            return json!(number);
        }
    }
    json!(raw)
}

/// `validEmail` (`src/app.js:381`): `^[^@\s]+@[^@\s]+\.[^@\s]{2,}$`.
pub fn valid_email(value: &str) -> bool {
    let mut parts = value.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let clean = |part: &str| !part.is_empty() && !part.chars().any(|ch| ch.is_whitespace());
    if !clean(local) || !clean(domain) {
        return false;
    }
    match domain.rsplit_once('.') {
        Some((head, tail)) => !head.is_empty() && tail.chars().count() >= 2 && clean(tail),
        None => false,
    }
}

/// `looksBroken` (`src/app.js:893`): UTF-8 read as CP1251 shows up as a lead
/// byte followed by one of the second-byte characters.
pub fn looks_broken(text_value: &str) -> bool {
    const SECOND: &str = "ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ";
    let mut chars = text_value.chars().peekable();
    while let Some(ch) = chars.next() {
        if (ch == 'Р' || ch == 'С') && chars.peek().is_some_and(|next| SECOND.contains(*next)) {
            return true;
        }
    }
    false
}

/// `officialErrorText` (`src/app.js:582`).
pub fn error_text(res: &Value) -> String {
    let data = res.get("data").cloned().unwrap_or(Value::Null);
    if let Value::String(text) = &data {
        if !text.trim().is_empty() {
            return text.trim().to_string();
        }
    }
    if let Value::Object(map) = &data {
        for key in ["message", "error_description", "error", "code"] {
            if truthy(map.get(key)) {
                return text(&map[key]);
            }
        }
    }
    let status = num(res.get("status"));
    if status != 0.0 {
        format!("Сервер Lift вернул {}", status as i64)
    } else {
        String::from("Сервер Lift вернул ошибку сети")
    }
}

/// `friendlyOfficialError` (`src/app.js:592`): the server speaks in codes, the
/// form speaks Russian.
pub fn friendly_error(message: &str) -> String {
    let lower = message.to_ascii_lowercase();
    let has = |needle: &str| lower.contains(needle);
    if has("user_not_found") || has("not_found") {
        return String::from("Аккаунт Lift с таким e-mail не найден");
    }
    if has("invalid_password") || has("wrong_password") || has("invalid_credentials") || has("invalid_grant") {
        return String::from("Неверный пароль Lift");
    }
    if has("not_verified") || has("email_not") {
        return String::from("E-mail не подтверждён. Подтвердите его в письме от Lift и войдите снова.");
    }
    if has("already_exists") || has("user_exists") || has("taken") {
        return String::from("Такой аккаунт Lift уже существует");
    }
    if has("unauthorized") || has("invalid_token") || has("token_expired") {
        return String::from("Сессия Lift истекла, войдите снова");
    }
    if has("invalid json") {
        return String::from("Сервер Lift отклонил запрос");
    }
    if message.is_empty() {
        String::from("Не удалось связаться с сервером Lift")
    } else {
        message.to_string()
    }
}

fn base64url(text_value: &str) -> Option<Vec<u8>> {
    let mut out: Vec<u8> = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for ch in text_value.chars() {
        let value = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            'a'..='z' => ch as u32 - 'a' as u32 + 26,
            '0'..='9' => ch as u32 - '0' as u32 + 52,
            '+' | '-' => 62,
            '/' | '_' => 63,
            '=' => break,
            _ => return None,
        };
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    Some(out)
}

/// `jwtExpiry` (`src/app.js:571`): milliseconds, or zero for a malformed
/// token — the caller then treats the session as anonymous.
pub fn jwt_expiry(token: &str) -> f64 {
    let Some(part) = token.split('.').nth(1) else {
        return 0.0;
    };
    let Some(bytes) = base64url(part) else {
        return 0.0;
    };
    let Ok(text_value) = String::from_utf8(bytes) else {
        return 0.0;
    };
    let Ok(json) = serde_json::from_str::<Value>(&text_value) else {
        return 0.0;
    };
    num(json.get("exp")) * 1000.0
}

/// `knownMeta` + `metaOf` (`src/app.js:897`, `907`): the row shown for an id
/// when the catalogue batch has nothing. `favorites` is an id map, `progress`
/// an id map too, `history` a list.
pub fn known_meta(id: &str, favorites: &Value, progress: &Value, history: &Value) -> Value {
    if let Some(fav) = favorites.get(id) {
        if truthy(fav.get("title")) {
            return fav.clone();
        }
    }
    if let Value::Object(map) = progress {
        for row in map.values() {
            if row.get("id").map(|value| text(value) == id).unwrap_or(false) && truthy(row.get("title")) {
                return row.clone();
            }
        }
    }
    if let Value::Array(rows) = history {
        for row in rows {
            if row.get("id").map(|value| text(value) == id).unwrap_or(false) && truthy(row.get("title")) {
                return row.clone();
            }
        }
    }
    Value::Null
}

/// `metaOf` (`src/app.js:907`): a batch row beats the remembered one.
pub fn meta_of(id: &str, batch: &Value, favorites: &Value, progress: &Value, history: &Value) -> Value {
    if let Some(item) = batch.get(id).filter(|value| value.is_object()) {
        return json!({
            "title": first_string(item, &["name", "title"]),
            "poster": first_string(item, &["poster"]),
            "year": or_empty(item.get("year")),
            "type": or_empty(item.get("type"))
        });
    }
    let known = known_meta(id, favorites, progress, history);
    if !known.is_object() {
        return json!({ "title": "", "poster": "", "year": "", "type": "" });
    }
    json!({
        "title": known.get("title").cloned().unwrap_or(json!("")),
        "poster": known.get("poster").cloned().unwrap_or(json!("")),
        "year": or_empty(known.get("year")),
        "type": or_empty(known.get("type"))
    })
}

/// `value || ''` for the meta fields: a zero year or type is sent as empty.
fn or_empty(value: Option<&Value>) -> Value {
    match value {
        Some(value) if truthy(Some(value)) => value.clone(),
        _ => json!(""),
    }
}

fn first_string(row: &Value, keys: &[&str]) -> Value {    for key in keys {
        let value = row.get(*key);
        if truthy(value) {
            return value.cloned().unwrap_or(json!(""));
        }
    }
    json!("")
}

/// The `mergeLibrary` counterpart lives in `state_rules`; this helper keeps the
/// signature symmetrical for the account screen (`emptyLibrary`).
pub fn empty_library() -> Map<String, Value> {
    let mut map = Map::new();
    map.insert(String::from("favorites"), json!({}));
    map.insert(String::from("progress"), json!({}));
    map.insert(String::from("history"), json!([]));
    map.insert(String::from("watched"), json!({}));
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> Value {
        json!({
            "id": 7, "title": "Менталист", "poster": "p.jpg", "year": 2008, "type": 3,
            "season": 5, "episode": "7", "position": 20.456, "duration": 2600.4,
            "audioTitle": "Дубляж", "subtitleLabel": "Русские", "updatedAt": 1000
        })
    }

    #[test]
    fn payload_keeps_a_series_episode_and_drops_a_stopped_film() {
        let payload = progress_payload(&entry());
        assert_eq!(payload.get("id").and_then(Value::as_i64), Some(7));
        assert_eq!(payload.get("season").and_then(Value::as_i64), Some(5));
        assert_eq!(payload.get("episode").and_then(Value::as_str), Some("7"));
        assert_eq!(payload.get("position").and_then(Value::as_f64), Some(20.46));
        assert_eq!(payload.get("duration").and_then(Value::as_f64), Some(2600.4));

        let stopped = json!({ "id": 7, "season": 0, "episode": "", "position": 0 });
        assert!(progress_payload(&stopped).is_null());
        assert!(progress_payload(&Value::Null).is_null());
    }

    #[test]
    fn payload_accepts_a_zero_id() {
        let zero = json!({ "id": 0, "position": 10 });
        assert_eq!(progress_payload(&zero).get("id").and_then(Value::as_i64), Some(0));
    }

    #[test]
    fn envelope_is_unwrapped_once() {
        let wrapped = json!({ "progress": { "position": 12 } });
        assert_eq!(unwrap_progress(&wrapped).get("position").and_then(Value::as_f64), Some(12.0));
        assert!(unwrap_progress(&json!(null)).is_null());
        let bare = json!({ "position": 3 });
        assert_eq!(unwrap_progress(&bare).get("position").and_then(Value::as_f64), Some(3.0));
    }

    #[test]
    fn server_rows_read_milliseconds_and_snake_case() {
        let raw = json!({ "data": { "positionMs": 90500, "durationMs": 2600000,
            "season": 5, "episode": 7, "updated_at": 4242, "subtitlesDisabled": true } });
        let row = server_progress_to_entry(&raw, "7", &json!({ "title": "Менталист" }));
        assert_eq!(row.get("position").and_then(Value::as_f64), Some(90.5));
        assert_eq!(row.get("episode").and_then(Value::as_str), Some("7"));
        assert_eq!(row.get("updatedAt").and_then(Value::as_f64), Some(4242.0));
        assert_eq!(row.get("source").and_then(Value::as_str), Some("lift"));
        assert_eq!(row.get("subtitlesDisabled").and_then(Value::as_bool), Some(true));
    }

    #[test]
    fn server_rows_keep_an_episode_at_zero_but_not_a_film() {
        let row = server_progress_to_entry(&json!({ "position": 0, "season": 2, "episode": "1" }), "7", &Value::Null);
        assert_eq!(row.get("season").and_then(Value::as_i64), Some(2));
        assert!(server_progress_to_entry(&json!({ "position": 0 }), "7", &Value::Null).is_null());
    }

    #[test]
    fn a_fresh_local_write_wins_the_conflict() {
        let local = json!({ "position": 10, "updatedAt": 1_000_000 });
        let remote = json!({ "position": 900, "updatedAt": 2_000_000 });
        assert_eq!(choose_progress(&local, &remote, 1_030_000.0).get("position").and_then(Value::as_f64), Some(10.0));
        /* Older than a minute: the newer timestamp wins. */
        assert_eq!(choose_progress(&local, &remote, 1_200_000.0).get("position").and_then(Value::as_f64), Some(900.0));
        /* No timestamps at all: a much later remote position wins. */
        let plain = json!({ "position": 10 });
        let ahead = json!({ "position": 90 });
        assert_eq!(choose_progress(&plain, &ahead, 1_700_000_000_000.0).get("position").and_then(Value::as_f64), Some(90.0));
        assert!(choose_progress(&Value::Null, &Value::Null, 0.0).is_null());
    }

    #[test]
    fn ids_keep_their_numeric_shape() {
        assert_eq!(id_value(&json!("43394")), json!(43394));
        assert_eq!(id_value(&json!("tt99")), json!("tt99"));
        assert_eq!(content_id_of(&json!({ "contentId": " 12 " })), "12");
        assert_eq!(content_id_of(&json!({ "id": 12 })), "12");
        assert_eq!(content_id_of(&Value::Null), "");
    }

    #[test]
    fn email_validation_matches_the_regex() {
        assert!(valid_email("user@lift.ws"));
        assert!(valid_email("a@b.co"));
        assert!(!valid_email("a@b.c"));
        assert!(!valid_email("user@"));
        assert!(!valid_email("@lift.ws"));
        assert!(!valid_email("a b@lift.ws"));
        assert!(!valid_email("a@b@lift.ws"));
    }

    #[test]
    fn broken_encoding_is_detected() {
        assert!(looks_broken("Р Р°Р»С‹С€"));
        assert!(!looks_broken("Менталист"));
        assert!(!looks_broken("Р"));
    }

    #[test]
    fn errors_speak_russian() {
        assert_eq!(friendly_error("user_not_found"), "Аккаунт Lift с таким e-mail не найден");
        assert_eq!(friendly_error("invalid_grant"), "Неверный пароль Lift");
        assert_eq!(friendly_error("token_expired"), "Сессия Lift истекла, войдите снова");
        assert_eq!(friendly_error("boom"), "boom");
        assert_eq!(friendly_error(""), "Не удалось связаться с сервером Lift");
        assert_eq!(
            error_text(&json!({ "status": 502, "data": "bad gateway" })),
            "bad gateway"
        );
        assert_eq!(error_text(&json!({ "status": 502 })), "Сервер Lift вернул 502");
    }

    #[test]
    fn jwt_expiry_reads_the_second_segment() {
        /* {"exp": 1700000000} */
        let token = "x.eyJleHAiOjE3MDAwMDAwMDB9.y";
        assert_eq!(jwt_expiry(token), 1_700_000_000_000.0);
        assert_eq!(jwt_expiry("x.y"), 0.0);
        assert_eq!(jwt_expiry("nodots"), 0.0);
        assert_eq!(jwt_expiry("x.not-base64!.y"), 0.0);
    }

    #[test]
    fn meta_prefers_the_batch_then_the_remembered_row() {
        let favorites = json!({ "7": { "title": "Менталист", "poster": "fav.jpg" } });
        let progress = json!({ "7:5:7": { "id": "7", "title": "Серия" } });
        let history = json!([{ "id": "9", "title": "Дом" }]);
        let batch = json!({ "7": { "name": "The Mentalist", "year": 2008 } });
        let meta = meta_of("7", &batch, &favorites, &progress, &history);
        assert_eq!(meta.get("title").and_then(Value::as_str), Some("The Mentalist"));
        assert_eq!(meta.get("year").and_then(Value::as_i64), Some(2008));
        let fallback = meta_of("7", &json!({}), &favorites, &progress, &history);
        assert_eq!(fallback.get("title").and_then(Value::as_str), Some("Менталист"));
        let remembered = meta_of("9", &json!({}), &favorites, &progress, &history);
        assert_eq!(remembered.get("title").and_then(Value::as_str), Some("Дом"));
        assert_eq!(meta_of("1", &json!({}), &favorites, &progress, &history).get("title").and_then(Value::as_str), Some(""));
    }
}
