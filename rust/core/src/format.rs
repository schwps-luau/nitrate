//! Display formatting ported from `src/app.js` and `src/player.js`.
//!
//! Everything here returns the exact strings the Russian UI renders today:
//! player clock, card subtitle, duration, views, plural forms, episode names.
//! Ratings and release-year ranges have no formatter in the renderer — the
//! template interpolates the raw value (`КП ${info.kp_rating}`,
//! `${info.year}`), so there is nothing to port for them.

use serde_json::Value;

use crate::{js_number, js_number_or_zero};

/// JS `String(number)` for the values these helpers concatenate.
fn js_number_text(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    // parity: `String(0)` is "0" even when the value is -0.
    if value == 0.0 {
        return "0".to_string();
    }
    // Rust's `Display` for f64 already prints `1` for `1.0` and `45.5` for
    // `45.5`, matching JS for the integer and short-fraction values used here.
    format!("{value}")
}

fn js_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(_) => js_number_text(js_number(value)),
        Value::Bool(flag) => flag.to_string(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

/// JS truthiness for a JSON value: `0`, `""`, `null`, `false` and `NaN` are
/// falsy; arrays and objects are always truthy.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number
            .as_f64()
            .map(|value| value != 0.0 && !value.is_nan())
            .unwrap_or(false),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

/// Player clock.
///
/// Mirrors `fmt` (`src/player.js:90`): `h:mm:ss` with a zero-padded minute only
/// when hours are present, `0:00` for a non-finite or negative position.
///
/// `fmt(2593)` → `"43:13"`, `fmt(3600)` → `"1:00:00"`.
pub fn fmt_time(seconds: f64) -> String {
    if !seconds.is_finite() || seconds < 0.0 {
        return "0:00".to_string();
    }
    let secs = (seconds % 60.0).floor() as u64;
    let mins = ((seconds / 60.0) % 60.0).floor() as u64;
    let hours = (seconds / 3600.0).floor() as u64;
    if hours > 0 {
        format!("{hours}:{mins:02}:{secs:02}")
    } else {
        format!("{mins}:{secs:02}")
    }
}

/// Human duration in hours and minutes.
///
/// Mirrors `fmtDuration` (`src/app.js:141`): falsy minutes give an empty
/// string, and each non-zero part is concatenated with its own suffix.
///
/// parity: `60` minutes gives `"1 ч "` with a trailing space, exactly like the
/// JS `(h ? h + ' ч ' : '') + (m ? m + ' мин' : '')`.
pub fn fmt_duration(minutes: f64) -> String {
    if minutes == 0.0 || minutes.is_nan() {
        return String::new();
    }
    let hours = (minutes / 60.0).floor();
    let rest = minutes % 60.0;
    let mut out = String::new();
    if hours != 0.0 {
        out.push_str(&js_number_text(hours));
        out.push_str(" ч ");
    }
    if rest != 0.0 {
        out.push_str(&js_number_text(rest));
        out.push_str(" мин");
    }
    out
}

/// View counter.
///
/// Mirrors `fmtViews` (`src/app.js:134`): empty for `NaN` (`!n && n !== 0`),
/// `"1,5 млн"` above a million, `"12 тыс."` above a thousand, the raw number
/// otherwise.
pub fn fmt_views(views: f64) -> String {
    if views.is_nan() {
        return String::new();
    }
    if views >= 1e6 {
        let millions = views / 1e6;
        // parity: JS `toFixed(1)` rounds halves away from zero, while Rust's
        // `{:.1}` rounds to even — so round first, format after.
        let rounded = (millions * 10.0).round() / 10.0;
        return format!("{} млн", format!("{rounded:.1}").replace('.', ","));
    }
    if views >= 1e3 {
        return format!("{} тыс.", js_number_text((views / 1e3).round()));
    }
    js_number_text(views)
}

/// Russian plural form for a count.
///
/// Mirrors `plural` (`src/app.js:148`): 1 → `one`, 2..4 → `few`, 11..14 → `many`,
/// and 5..20 / 0 / 21 → `many`/`many`/`one` accordingly. Used as
/// `plural(5, "сезон", "сезона", "сезонов")` → `"сезонов"`.
pub fn plural<'a>(n: f64, one: &'a str, few: &'a str, many: &'a str) -> &'a str {
    let num = n.abs() % 100.0;
    let last = num % 10.0;
    if num > 10.0 && num < 20.0 {
        return many;
    }
    if last == 1.0 {
        return one;
    }
    if (2.0..=4.0).contains(&last) {
        return few;
    }
    many
}

/// Episode badge text for the player.
///
/// Mirrors `episodeLabel` (`src/player.js:213`): `episode_label` wins when it is
/// a non-empty string, otherwise the plain episode number is shown.
pub fn episode_label(season: i64, episode: i64, label: Option<&str>) -> String {
    let shown = match label {
        // parity: `item.obj.episode_label || item.episode` — an empty string is
        // falsy, so the number is used instead.
        Some(text) if !text.is_empty() => text.to_string(),
        _ => episode.to_string(),
    };
    format!("Сезон {season} · Серия {shown}")
}

/// Strip a leading `"1. "` / `"1) "` / `"1 - "` episode number.
///
/// Mirrors `^\s*\d+\s*[.)\-–—]\s*` in `episodeDisplayName`
/// (`src/app.js:161`) and `episodeTitle` (`src/player.js:224`).
fn strip_number_prefix(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut index = 0;
    while index < len && chars[index].is_whitespace() {
        index += 1;
    }
    let digits_start = index;
    while index < len && chars[index].is_ascii_digit() {
        index += 1;
    }
    if index == digits_start {
        return text.trim().to_string();
    }
    let mut cursor = index;
    while cursor < len && chars[cursor].is_whitespace() {
        cursor += 1;
    }
    if cursor < len && matches!(chars[cursor], '.' | ')' | '-' | '–' | '—') {
        cursor += 1;
        while cursor < len && chars[cursor].is_whitespace() {
            cursor += 1;
        }
        let rest: String = chars[cursor..].iter().collect();
        return rest.trim().to_string();
    }
    text.trim().to_string()
}

/// `true` for `"сезон 5 …"` (`/^сезон\s+\d+/i`).
fn starts_with_season_word(low: &str) -> bool {
    let rest = match low.strip_prefix("сезон") {
        Some(rest) => rest,
        None => return false,
    };
    let mut saw_space = false;
    for ch in rest.chars() {
        if ch.is_whitespace() {
            saw_space = true;
            continue;
        }
        return saw_space && ch.is_ascii_digit();
    }
    false
}

/// `true` for `"5 сезон"` / `"5 серия"` / `"5 эпизод"` (`/^\d+\s*(сезон|серия|эпизод)/i`).
fn starts_with_number_then_episode_word(low: &str) -> bool {
    let mut chars = low.chars().peekable();
    let mut digits = 0;
    while let Some(ch) = chars.peek() {
        if ch.is_ascii_digit() {
            chars.next();
            digits += 1;
        } else {
            break;
        }
    }
    if digits == 0 {
        return false;
    }
    while let Some(ch) = chars.peek() {
        if ch.is_whitespace() {
            chars.next();
        } else {
            break;
        }
    }
    let rest: String = chars.collect();
    ["сезон", "серия", "эпизод"]
        .iter()
        .any(|word| rest.starts_with(word))
}

/// `true` when the text names its own season *and* episode, which the renderer
/// treats as a generated label rather than a real episode title.
fn names_its_own_episode(low: &str) -> bool {
    (low.contains("сезон") && (low.contains("серия") || low.contains("эпизод")))
        || starts_with_season_word(low)
        || starts_with_number_then_episode_word(low)
}

/// Episode title for the cast/list rows.
///
/// Mirrors `episodeDisplayName` (`src/app.js:157`): the numeric prefix is
/// removed, generated labels fall back to `Серия {label}`, and a real title is
/// returned as-is.
pub fn episode_display_name(raw: &str, label: &str) -> String {
    let text = raw.trim();
    let fallback = || format!("Серия {label}");
    if text.is_empty() {
        return fallback();
    }
    let clean = strip_number_prefix(text);
    if clean.is_empty() {
        return fallback();
    }
    if names_its_own_episode(&clean.to_lowercase()) {
        return fallback();
    }
    clean
}

/// Episode title for the player header.
///
/// Mirrors `episodeTitle` (`src/player.js:218`): try `name` (number prefix
/// stripped), then `title`, and skip candidates that are generated labels.
/// Returns an empty string when nothing usable is left.
pub fn episode_title(name: &str, title: &str) -> String {
    let candidates = [strip_number_prefix(name), title.trim().to_string()];
    for raw in candidates {
        if raw.is_empty() {
            continue;
        }
        if names_its_own_episode(&raw.to_lowercase()) {
            continue;
        }
        return raw;
    }
    String::new()
}

/// Russian word for a catalogue type.
///
/// Mirrors `typeWord` (`src/app.js:1554`): 2 → мультфильм, 3 → сериал,
/// 4 → аниме, everything else (including a missing type) → фильм.
pub fn type_word(item: &Value) -> &'static str {
    let item_type = item.get("type").map(js_number_or_zero).unwrap_or(0.0);
    if item_type == 2.0 {
        "мультфильм"
    } else if item_type == 3.0 {
        "сериал"
    } else if item_type == 4.0 {
        "аниме"
    } else {
        "фильм"
    }
}

/// Card subtitle on the home/catalog grids.
///
/// Mirrors `card` (`src/app.js:1565,1578`):
/// `[item.year, item.quality].filter(Boolean).join(' · ')`, followed by
/// ` · serial_status` when the status is truthy.
pub fn card_sub(item: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for key in ["year", "quality"] {
        if let Some(value) = item.get(key) {
            if truthy(value) {
                parts.push(js_text(value));
            }
        }
    }
    let mut out = parts.join(" · ");
    if let Some(status) = item.get("serial_status") {
        if truthy(status) {
            out.push_str(" · ");
            out.push_str(&js_text(status));
        }
    }
    out
}

/// Card subtitle in the library history.
///
/// Mirrors `historyCard` (`src/app.js:3176`):
/// `[f.year, typeWord(f)].filter(Boolean).join(' · ')`.
pub fn history_sub(item: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(year) = item.get("year") {
        if truthy(year) {
            parts.push(js_text(year));
        }
    }
    parts.push(type_word(item).to_string());
    parts.join(" · ")
}

/// Percentage of a title already watched.
///
/// Mirrors `progressPercent` (`src/app.js:232`): zero without a duration,
/// otherwise `Math.round(position / duration * 100)` clamped to 0..=100.
pub fn progress_percent(position: f64, duration: f64) -> u32 {
    if duration == 0.0 || duration.is_nan() {
        return 0;
    }
    // parity: `Math.round` is floor(x + 0.5); `f64::round` is half away from
    // zero — identical for the non-negative ratios used here.
    let percent = (position / duration * 100.0).round();
    percent.clamp(0.0, 100.0) as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /* Fixtures from the smoke playlist (tests/smoke.mjs:561: «Менталист» S5E5,
       duration 2593, episode_label "5", name "Red Dawn") and from
       `MASTERPIECE_LIST` / title 454. */

    #[test]
    fn fmt_time_matches_the_player_clock() {
        assert_eq!(fmt_time(2593.0), "43:13");
        assert_eq!(fmt_time(0.0), "0:00");
        assert_eq!(fmt_time(59.9), "0:59");
        assert_eq!(fmt_time(3600.0), "1:00:00");
        assert_eq!(fmt_time(3661.0), "1:01:01");
        assert_eq!(fmt_time(-5.0), "0:00");
        assert_eq!(fmt_time(f64::NAN), "0:00");
        assert_eq!(fmt_time(f64::INFINITY), "0:00");
    }

    #[test]
    fn fmt_duration_matches_the_title_page() {
        assert_eq!(fmt_duration(90.0), "1 ч 30 мин");
        assert_eq!(fmt_duration(45.0), "45 мин");
        assert_eq!(fmt_duration(0.0), "");
        // parity: the JS concatenation leaves a trailing space.
        assert_eq!(fmt_duration(120.0), "2 ч ");
        assert_eq!(fmt_duration(121.0), "2 ч 1 мин");
    }

    #[test]
    fn fmt_views_matches_the_views_row() {
        assert_eq!(fmt_views(1_500_000.0), "1,5 млн");
        assert_eq!(fmt_views(12_400.0), "12 тыс.");
        assert_eq!(fmt_views(999_999.0), "1000 тыс.");
        assert_eq!(fmt_views(800.0), "800");
        assert_eq!(fmt_views(0.0), "0");
        assert_eq!(fmt_views(f64::NAN), "");
        // 1.25 million is an exact half: JS `toFixed` rounds it up.
        assert_eq!(fmt_views(1_250_000.0), "1,3 млн");
    }

    #[test]
    fn plural_picks_russian_forms() {
        assert_eq!(plural(1.0, "сезон", "сезона", "сезонов"), "сезон");
        assert_eq!(plural(2.0, "сезон", "сезона", "сезонов"), "сезона");
        assert_eq!(plural(5.0, "сезон", "сезона", "сезонов"), "сезонов");
        assert_eq!(plural(11.0, "сезон", "сезона", "сезонов"), "сезонов");
        assert_eq!(plural(14.0, "сезон", "сезона", "сезонов"), "сезонов");
        assert_eq!(plural(21.0, "сезон", "сезона", "сезонов"), "сезон");
        assert_eq!(plural(22.0, "сезон", "сезона", "сезонов"), "сезона");
        assert_eq!(plural(0.0, "работа", "работы", "работ"), "работ");
    }

    #[test]
    fn episode_label_matches_the_player_header() {
        assert_eq!(episode_label(5, 5, Some("5")), "Сезон 5 · Серия 5");
        assert_eq!(episode_label(6, 12, None), "Сезон 6 · Серия 12");
        // parity: an empty episode_label is falsy in JS.
        assert_eq!(episode_label(5, 5, Some("")), "Сезон 5 · Серия 5");
    }

    #[test]
    fn episode_display_name_strips_prefixes_and_label_copies() {
        assert_eq!(episode_display_name("1. The Desert Rose", "1"), "The Desert Rose");
        assert_eq!(episode_display_name("Red Dawn", "5"), "Red Dawn");
        assert_eq!(episode_display_name("", "7"), "Серия 7");
        assert_eq!(episode_display_name("1. ", "3"), "Серия 3");
        // Generated labels must not become the title.
        assert_eq!(
            episode_display_name("Менталист (5 сезон) - 1 серия", "5"),
            "Серия 5"
        );
        assert_eq!(episode_display_name("сезон 5", "5"), "Серия 5");
        assert_eq!(episode_display_name("5 серия", "5"), "Серия 5");
    }

    #[test]
    fn episode_title_falls_back_from_name_to_title() {
        // The comment in `episodeTitle` names both strings.
        assert_eq!(
            episode_title("1. The Crimson Ticket", "Менталист (5 сезон) - 1 серия"),
            "The Crimson Ticket"
        );
        assert_eq!(episode_title("", "Менталист (5 сезон) - 1 серия"), "");
        assert_eq!(episode_title("", "Red Dawn"), "Red Dawn");
        assert_eq!(episode_title("2) Black Wings", ""), "Black Wings");
    }

    #[test]
    fn type_word_matches_the_card_copy() {
        assert_eq!(type_word(&json!({ "type": 3 })), "сериал");
        assert_eq!(type_word(&json!({ "type": 2 })), "мультфильм");
        assert_eq!(type_word(&json!({ "type": 4 })), "аниме");
        assert_eq!(type_word(&json!({ "type": 1 })), "фильм");
        assert_eq!(type_word(&json!({})), "фильм");
        // JS coerces a numeric string too.
        assert_eq!(type_word(&json!({ "type": "3" })), "сериал");
    }

    #[test]
    fn card_sub_joins_year_quality_and_status() {
        let mentalist = json!({
            "id": "454", "name": "Менталист", "year": 2008,
            "quality": "FHD", "serial_status": "завершён", "type": 3
        });
        assert_eq!(card_sub(&mentalist), "2008 · FHD · завершён");

        let godfather = json!({ "name": "Крёстный отец", "year": 1972, "type": 1 });
        assert_eq!(card_sub(&godfather), "1972");
        // parity: `filter(Boolean)` drops a zero year and an empty quality.
        assert_eq!(card_sub(&json!({ "year": 0, "quality": "" })), "");
    }

    #[test]
    fn history_sub_uses_the_type_word() {
        assert_eq!(
            history_sub(&json!({ "id": "454", "year": 2008, "type": 3 })),
            "2008 · сериал"
        );
        assert_eq!(history_sub(&json!({ "type": 1 })), "фильм");
    }

    #[test]
    fn progress_percent_clamps_and_rounds() {
        // Half of the S5E5 duration from the smoke playlist.
        assert_eq!(progress_percent(1296.5, 2593.0), 50);
        assert_eq!(progress_percent(0.0, 2593.0), 0);
        assert_eq!(progress_percent(2593.0, 2593.0), 100);
        assert_eq!(progress_percent(5000.0, 2593.0), 100);
        assert_eq!(progress_percent(-10.0, 2593.0), 0);
        assert_eq!(progress_percent(10.0, 0.0), 0);
    }
}
