//! The C ABI the renderer talks to (`src/core.js`).
//!
//! One request in, one answer out, both JSON:
//!
//! ```text
//! nitrate_alloc(len) -> ptr
//! nitrate_call(ptr, len) -> u64      (out_ptr << 32) | out_len
//! nitrate_free(ptr, len)
//! ```
//!
//! The pointer pack is only exact on `wasm32`, where a pointer fits in 32
//! bits; that is the only place it is used. On a 64-bit host the same logic is
//! exercised through [`handle`], which skips the packing.
//!
//! No panics may escape: the profile is `panic = "abort"`, and a trap inside
//! the webview would take the whole UI with it. Everything is defensive.

use std::alloc::{alloc, dealloc, Layout};

use serde_json::{json, Value};

use crate::catalog::{
    dedupe_by_id, masterpiece_row, pick_project, rank_cast, resolve_masterpiece,
};
use crate::format::{
    card_sub, episode_display_name, episode_label, episode_title, fmt_duration, fmt_time,
    fmt_views, history_sub, plural, type_word,
};
use crate::state_rules::{
    add_history, continue_watching, forget_progress, is_watched, js_string, merge_library,
    pick_progress, progress_key, progress_percent, save_progress, set_episode_watched,
    toggle_favorite, trim_progress, watched_flag,
};
use crate::text::{norm_name, person_initials};

const ABI_VERSION: u32 = 1;
const ALIGN: usize = 8;

fn layout(len: usize) -> Layout {
    Layout::from_size_align(len.max(1), ALIGN).expect("static layout")
}

#[no_mangle]
pub extern "C" fn nitrate_abi() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn nitrate_alloc(len: usize) -> *mut u8 {
    unsafe { alloc(layout(len)) }
}

#[no_mangle]
pub extern "C" fn nitrate_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    unsafe { dealloc(ptr, layout(len)) }
}

/// Serialise an answer into a fresh allocation; the caller owns it and frees
/// it with [`nitrate_free`] using the returned length.
fn emit_parts(value: Value) -> (usize, usize) {
    let bytes = serde_json::to_vec(&value)
        .unwrap_or_else(|_| b"{\"ok\":false,\"error\":\"encode\"}".to_vec());
    let len = bytes.len();
    let ptr = unsafe { alloc(layout(len)) };
    if ptr.is_null() {
        return (0, 0);
    }
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, len) };
    (ptr as usize, len)
}

fn string_arg(payload: &Value) -> String {
    payload.as_str().unwrap_or("").to_string()
}

fn limit_arg(payload: &Value, fallback: usize) -> usize {
    payload
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(fallback)
}

fn now_arg(payload: &Value) -> u64 {
    payload.get("nowMs").and_then(Value::as_u64).unwrap_or(0)
}

/// Season/episode numbers arrive as `"5"`/`"1"` strings from the playlist and
/// as numbers from saved progress; both name the same row. Bare `as_i64`
/// silently turned `"1"` into «no episode» → key `id:5:0`, so watched marks
/// and progress were written and read under different keys and looked lost.
fn int_arg(payload: &Value, key: &str) -> Option<i64> {
    let number = opt_num(payload, key)?;
    Some(number as i64)
}

fn text_arg(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn num_arg(payload: &Value, key: &str) -> f64 {
    crate::num(payload.get(key))
}

fn opt_num(payload: &Value, key: &str) -> Option<f64> {
    let value = payload.get(key)?;
    if value.is_null() {
        return None;
    }
    let number = crate::js_number(value);
    if number.is_nan() {
        None
    } else {
        Some(number)
    }
}

fn text_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn id_arg(payload: &Value) -> String {
    payload
        .get("id")
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => js_string(other),
        })
        .unwrap_or_default()
}

/// Read a pixel buffer that the caller already copied into the wasm linear
/// memory (`energy`-free: no copy, no JSON array of 500k numbers).
///
/// The renderer-side JSON facade never uses these ops; the main process calls
/// them through `src/core-node.js`, which owns the allocation.
#[cfg(target_arch = "wasm32")]
fn with_pixels<F>(payload: &Value, run: F) -> Value
where
    F: FnOnce(&[u8], usize, usize) -> Value,
{
    let ptr = payload.get("ptr").and_then(Value::as_u64).unwrap_or(0) as usize;
    let len = payload.get("len").and_then(Value::as_u64).unwrap_or(0) as usize;
    let width = payload.get("w").and_then(Value::as_u64).unwrap_or(0) as usize;
    let height = payload.get("h").and_then(Value::as_u64).unwrap_or(0) as usize;
    if ptr == 0 || width == 0 || height == 0 || len < width * height * 4 {
        return json!({ "error": "bad pixel buffer" });
    }
    let pixels = unsafe { std::slice::from_raw_parts(ptr as *const u8, len) };
    run(pixels, width, height)
}

#[cfg(not(target_arch = "wasm32"))]
fn with_pixels<F>(_payload: &Value, _run: F) -> Value
where
    F: FnOnce(&[u8], usize, usize) -> Value,
{
    json!({ "error": "raw pixel ops exist only in the wasm build" })
}

/// Dispatch one op; returns `None` for an unknown name so the caller gets a
/// clear `error` instead of a crash.
fn dispatch(op: &str, payload: &Value) -> Option<Value> {
    let answer = match op {
        /* text */
        "norm_name" => json!(norm_name(&string_arg(payload))),
        "person_initials" => json!(person_initials(&string_arg(payload))),

        /* catalogue */
        "rank_cast" => json!(rank_cast(payload)),        "resolve_masterpiece" => {
            let candidates = payload.get("candidates").cloned().unwrap_or_else(|| json!([]));
            json!(resolve_masterpiece(payload, &candidates))
        }
        "pick_project" => {
            let row = payload.get("row").cloned().unwrap_or_else(|| json!({}));
            let items = payload.get("items").cloned().unwrap_or_else(|| json!([]));
            json!(pick_project(&row, &items))
        }
        "dedupe_by_id" => json!(dedupe_by_id(payload)),
        "masterpiece_row" => json!(masterpiece_row(payload)),

        /* cast assembly */
        "episode_cast" => json!(crate::cast::episode_cast(
            &payload.get("actors").cloned().unwrap_or_else(|| json!([])),
            &payload.get("credits").cloned().unwrap_or_else(|| json!([])),
            &payload.get("names").cloned().unwrap_or_else(|| json!({})),
            payload.get("year").and_then(Value::as_f64).unwrap_or(0.0),
            limit_arg(payload, 60)
        )),
        "primary_ids" => json!(crate::cast::primary_ids(payload)),

        /* formatting */
        "fmt_time" => json!(fmt_time(payload.as_f64().unwrap_or(0.0))),
        "fmt_duration" => json!(fmt_duration(payload.as_f64().unwrap_or(0.0))),
        "fmt_views" => json!(fmt_views(payload.as_f64().unwrap_or(0.0))),
        "plural" => json!(plural(
            payload.get("n").and_then(Value::as_f64).unwrap_or(0.0),
            &text_arg(payload, "one"),
            &text_arg(payload, "few"),
            &text_arg(payload, "many")
        )),
        "episode_label" => {
            let label = payload.get("label").and_then(Value::as_str);
            json!(episode_label(
                int_arg(payload, "season").unwrap_or(0),
                int_arg(payload, "episode").unwrap_or(0),
                label
            ))
        }
        "episode_display_name" => json!(episode_display_name(
            &text_arg(payload, "raw"),
            &text_arg(payload, "label")
        )),
        "episode_title" => json!(episode_title(
            &text_arg(payload, "name"),
            &text_arg(payload, "title")
        )),
        "type_word" => json!(type_word(payload)),
        "card_sub" => json!(card_sub(payload)),
        "history_sub" => json!(history_sub(payload)),

        /* portraits */
        "year_from_caption" => json!(crate::portrait::year_from_caption(&string_arg(payload))),
        "caption_year_from_text" => {
            json!(crate::portrait::caption_year_from_text(&string_arg(payload)))
        }
        "year_of_slug" => json!(crate::portrait::year_of_slug(&string_arg(payload))),
        "fold" => json!(crate::portrait::fold(&string_arg(payload))),
        "caption_names_person" => json!(crate::portrait::caption_names_person(
            &text_arg(payload, "text"),
            &text_arg(payload, "person")
        )),
        "skin" => json!(crate::portrait::skin(
            payload.get("r").and_then(Value::as_u64).unwrap_or(0) as u8,
            payload.get("g").and_then(Value::as_u64).unwrap_or(0) as u8,
            payload.get("b").and_then(Value::as_u64).unwrap_or(0) as u8
        )),
        "find_head_raw" => with_pixels(payload, |pixels, width, height| {
            crate::portrait::find_head(pixels, width, height, payload.get("pico"))
        }),
        "skin_density_raw" => with_pixels(payload, |pixels, width, height| {
            json!(crate::portrait::skin_density(pixels, width, height))
        }),
        "crop_rect" => json!(crate::portrait::crop_rect(
            payload.get("width").and_then(Value::as_f64).unwrap_or(0.0),
            payload.get("height").and_then(Value::as_f64).unwrap_or(0.0),
            payload.get("head"),
            payload.get("density").and_then(Value::as_f64).unwrap_or(0.0)
        )),

        /* store rules */
        "progress_key" => json!(progress_key(
            &id_arg(payload),
            int_arg(payload, "season"),
            int_arg(payload, "episode")
        )),
        "progress_percent" => json!(progress_percent(payload)),
        "watched_flag" => json!(watched_flag(payload.get("flag"))),
        "is_watched" => json!(is_watched(payload.get("entry"), payload.get("flag"))),
        "trim_progress" => {
            let progress = payload.get("progress").cloned().unwrap_or_else(|| json!({}));
            json!(trim_progress(&progress, limit_arg(payload, 400)))
        }
        "pick_progress" => {
            let progress = payload.get("progress").cloned().unwrap_or_else(|| json!({}));
            json!(pick_progress(&progress, &id_arg(payload)))
        }
        "save_progress" => {
            let mut state = payload.get("state").cloned().unwrap_or_else(|| json!({}));
            let key = text_arg(payload, "key");
            let entry = payload.get("entry").cloned().unwrap_or_else(|| json!({}));
            save_progress(&mut state, &key, entry, limit_arg(payload, 400));
            json!(state)
        }
        "set_episode_watched" => {
            let mut state = payload.get("state").cloned().unwrap_or_else(|| json!({}));
            let watched = payload
                .get("watched")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            set_episode_watched(
                &mut state,
                &id_arg(payload),
                int_arg(payload, "season"),
                int_arg(payload, "episode"),
                watched,
            );
            json!(state)
        }
        "continue_watching" => {
            let state = payload.get("state").cloned().unwrap_or_else(|| json!({}));
            json!(continue_watching(&state, limit_arg(payload, 20)))
        }
        "add_history" => {
            let mut state = payload.get("state").cloned().unwrap_or_else(|| json!({}));
            let item = payload.get("item").cloned().unwrap_or_else(|| json!({}));
            add_history(&mut state, &item, now_arg(payload));
            json!(state)
        }
        "forget_progress" => {
            let mut state = payload.get("state").cloned().unwrap_or_else(|| json!({}));
            forget_progress(&mut state, &id_arg(payload), now_arg(payload));
            json!(state)
        }
        "toggle_favorite" => {
            let mut state = payload.get("state").cloned().unwrap_or_else(|| json!({}));
            let item = payload.get("item").cloned().unwrap_or_else(|| json!({}));
            let on = toggle_favorite(&mut state, &item, now_arg(payload));
            json!({ "state": state, "on": on })
        }
        "merge_library" => {
            let base = payload.get("base").cloned().unwrap_or_else(|| json!({}));
            let incoming = payload.get("incoming").cloned().unwrap_or_else(|| json!({}));
            json!(merge_library(&base, &incoming))
        }

        /* colour */
        "hex_to_hsl" => json!(crate::color::hex_to_hsl(&string_arg(payload))),
        "hsl_to_hex" => json!(crate::color::hsl_to_hex(
            num_arg(payload, "h"),
            num_arg(payload, "s"),
            num_arg(payload, "l")
        )),
        "hex_to_hsv" => json!(crate::color::hex_to_hsv(&string_arg(payload))),
        "hsv_to_hex" => json!(crate::color::hsv_to_hex(
            num_arg(payload, "h"),
            num_arg(payload, "s"),
            num_arg(payload, "v")
        )),
        "rgb_triplet" => json!(crate::color::rgb_triplet(&string_arg(payload))),
        "rgba" => json!(crate::color::rgba(
            &text_arg(payload, "hex"),
            &text_arg(payload, "alpha")
        )),
        "tint" => json!(crate::color::tint(
            &text_arg(payload, "hex"),
            num_arg(payload, "sat")
        )),
        "with_alpha" => json!(crate::color::with_alpha(
            &text_arg(payload, "hex"),
            num_arg(payload, "sat"),
            &text_arg(payload, "alpha")
        )),
        "theme_palette" => json!(crate::color::theme_palette(
            &text_arg(payload, "hex"),
            num_arg(payload, "depth")
        )),

        /* account */
        "progress_payload" => json!(crate::account::progress_payload(
            payload.get("entry").unwrap_or(&Value::Null)
        )),
        "unwrap_progress" => json!(crate::account::unwrap_progress(
            payload.get("raw").unwrap_or(&Value::Null)
        )),
        "server_progress" => json!(crate::account::server_progress_to_entry(
            payload.get("raw").unwrap_or(&Value::Null),
            &text_arg(payload, "id"),
            payload.get("meta").unwrap_or(&Value::Null)
        )),
        "choose_progress" => json!(crate::account::choose_progress(
            payload.get("local").unwrap_or(&Value::Null),
            payload.get("remote").unwrap_or(&Value::Null),
            num_arg(payload, "nowMs")
        )),
        "content_id_of" => json!(crate::account::content_id_of(
            payload.get("item").unwrap_or(&Value::Null)
        )),
        "id_value" => json!(crate::account::id_value(payload.get("id").unwrap_or(&Value::Null))),
        "valid_email" => json!(crate::account::valid_email(&string_arg(payload))),
        "looks_broken" => json!(crate::account::looks_broken(&string_arg(payload))),
        "friendly_error" => json!(crate::account::friendly_error(&string_arg(payload))),
        "error_text" => json!(crate::account::error_text(
            payload.get("res").unwrap_or(&Value::Null)
        )),
        "jwt_expiry" => json!(crate::account::jwt_expiry(&string_arg(payload))),
        "meta_of" => json!(crate::account::meta_of(
            &text_arg(payload, "id"),
            payload.get("batch").unwrap_or(&Value::Null),
            payload.get("favorites").unwrap_or(&Value::Null),
            payload.get("progress").unwrap_or(&Value::Null),
            payload.get("history").unwrap_or(&Value::Null)
        )),

        /* player rules */
        "flatten" => json!(crate::player_rules::flatten(
            payload.get("seasons").unwrap_or(&Value::Null)
        )),
        "find_episode" => json!(crate::player_rules::find_episode(
            payload.get("seasons").unwrap_or(&Value::Null),
            opt_num(payload, "season"),
            opt_num(payload, "episode")
        )),
        "host_of" => json!(crate::player_rules::host_of(&string_arg(payload))),
        "with_host" => json!(crate::player_rules::with_host(
            &text_arg(payload, "url"),
            &text_arg(payload, "host")
        )),
        "domain_list" => json!(crate::player_rules::domain_list(
            payload.get("playlist").unwrap_or(&Value::Null),
            &text_arg(payload, "url")
        )),
        "choose_domain" => json!(crate::player_rules::choose_domain(
            &text_list(payload.get("hosts")),
            payload.get("tried").unwrap_or(&Value::Null),
            payload.get("failed").unwrap_or(&Value::Null),
            &text_arg(payload, "preferred")
        )),
        "next_domain" => json!(crate::player_rules::next_domain(
            &text_list(payload.get("hosts")),
            &text_arg(payload, "current"),
            payload.get("tried").unwrap_or(&Value::Null),
            payload.get("failed").unwrap_or(&Value::Null)
        )),
        "stream_source" => json!(crate::player_rules::stream_source(
            payload.get("streams").unwrap_or(&Value::Null),
            &text_arg(payload, "kind")
        )),
        "speed_to_pct" => json!(crate::player_rules::speed_to_pct(num_arg(payload, "value"))),
        "pct_to_speed" => json!(crate::player_rules::pct_to_speed(num_arg(payload, "value"))),
        "fmt_speed" => json!(crate::player_rules::fmt_speed(payload.get("value").unwrap_or(&Value::Null))),
        "normalize_speed" => json!(crate::player_rules::normalize_speed(
            payload.get("value").unwrap_or(&Value::Null)
        )),
        "clamp_scale" => json!(crate::player_rules::clamp_scale(
            payload.get("value").unwrap_or(&Value::Null)
        )),
        "scale_offset" => json!(crate::player_rules::scale_offset(
            payload.get("value").unwrap_or(&Value::Null)
        )),
        "clamp_offset" => json!(crate::player_rules::clamp_offset(
            payload.get("value").unwrap_or(&Value::Null)
        )),
        "fmt_offset" => json!(crate::player_rules::fmt_offset(num_arg(payload, "offset"))),
        "video_fit" => json!(crate::player_rules::video_fit(
            &text_arg(payload, "fit"),
            payload.get("scaleX").unwrap_or(&Value::Null),
            payload.get("scaleY").unwrap_or(&Value::Null)
        )),
        "eq_points" => json!(crate::player_rules::eq_points(
            payload.get("gains").unwrap_or(&Value::Null)
        )),
        "eq_curve" => json!(crate::player_rules::eq_curve(
            payload.get("gains").unwrap_or(&Value::Null)
        )),
        "subtitle_style" => json!(crate::player_rules::subtitle_style(
            payload.get("settings").unwrap_or(&Value::Null)
        )),
        "subtitle_paint" => json!(crate::player_rules::subtitle_paint(
            payload.get("style").unwrap_or(&Value::Null),
            num_arg(payload, "scale")
        )),

        /* player drawer ------------------------------------------------- */
        "panel_tabs" => json!(crate::panel::panel_tabs(payload)),
        "panel_video_tab" => json!(crate::panel::panel_video_tab(payload)),
        "panel_audio_tab" => json!(crate::panel::panel_audio_tab(payload)),
        "panel_subs_tab" => json!(crate::panel::panel_subs_tab(payload)),
        "panel_cast_tab" => json!(crate::panel::panel_cast_tab(payload)),
        "panel_episodes_tab" => json!(crate::panel::panel_episodes_tab(payload)),
        "color_preset" => json!(crate::panel::color_preset(&text_arg(payload, "id"))),
        "eq_preset" => json!(crate::panel::eq_preset(&text_arg(payload, "id"))),
        "color_key" => json!(crate::panel::color_key(&text_arg(payload, "key"))),
        "grade_text" => json!(crate::panel::grade_text(
            &text_arg(payload, "key"),
            num_arg(payload, "value")
        )),
        "sub_text" => json!(crate::panel::sub_text(
            &text_arg(payload, "key"),
            num_arg(payload, "value")
        )),
        "color_picker_swatches" => json!(crate::panel::color_picker_swatches()),
        "eq_gain_text" => json!(crate::panel::eq_gain_text(num_arg(payload, "value"))),

        /* pages --------------------------------------------------------- */
        "icon" => json!(crate::pages::icon(
            &text_arg(payload, "name"),
            &text_arg(payload, "class")
        )),
        "poster" => json!(crate::pages::poster(
            &text_arg(payload, "url"),
            &text_arg(payload, "alt"),
            &text_arg(payload, "class")
        )),
        "card" => json!(crate::pages::card(
            payload.get("item").unwrap_or(&Value::Null),
            payload.get("opts").unwrap_or(&Value::Null)
        )),
        "row_section" => json!(crate::pages::row_section(payload)),
        "dd_select" => json!(crate::pages::dd_select(payload)),
        "skeleton_home" => json!(crate::pages::skeleton_home()),
        "skeleton_grid" => json!(crate::pages::skeleton_grid()),
        "home_page" => json!(crate::pages::home_page(payload)),
        "library_page" => json!(crate::pages::library_page(payload)),
        "person_page" => json!(crate::person::person_page(payload)),
        "settings_page" => json!(crate::pages::settings_page(payload)),
        "nav_rows" => json!(crate::pages::nav_rows(
            payload.get("s").unwrap_or(&Value::Null)
        )),

        _ => return None,
    };
    Some(answer)
}

/// One request as JSON bytes → one answer as a JSON value.
fn handle(input: &[u8]) -> Value {
    let request: Value = match serde_json::from_slice(input) {
        Ok(value) => value,
        Err(error) => return json!({ "ok": false, "error": format!("bad request: {error}") }),
    };
    let op = request.get("op").and_then(Value::as_str).unwrap_or("");
    let payload = request.get("payload").cloned().unwrap_or(Value::Null);
    match dispatch(op, &payload) {
        Some(data) => json!({ "ok": true, "data": data }),
        None => json!({ "ok": false, "error": format!("unknown op: {op}") }),
    }
}

#[no_mangle]
pub extern "C" fn nitrate_call(ptr: *mut u8, len: usize) -> u64 {
    if ptr.is_null() || len == 0 {
        let (out_ptr, out_len) = emit_parts(json!({ "ok": false, "error": "empty request" }));
        return ((out_ptr as u64) << 32) | (out_len as u64);
    }
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    let (out_ptr, out_len) = emit_parts(handle(input));
    ((out_ptr as u64) << 32) | (out_len as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Drive the same path the renderer drives: JSON bytes in, JSON bytes out.
    fn call(op: &str, payload: Value) -> Value {
        let request = serde_json::to_vec(&json!({ "op": op, "payload": payload })).expect("request");
        handle(&request)
    }

    #[test]
    fn unknown_op_is_an_error_not_a_trap() {
        let answer = call("nope", Value::Null);
        assert_eq!(answer.get("ok").and_then(Value::as_bool), Some(false));
    }

    #[test]
    fn text_ops_answer_through_the_abi() {
        let answer = call("person_initials", json!("Джон де Ланси"));
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("ДЛ"));
        let answer = call("norm_name", json!("Менталист (The Mentalist)"));
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("менталист"));
    }

    #[test]
    fn format_ops_answer_through_the_abi() {
        let answer = call("fmt_time", json!(2593));
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("43:13"));
        let answer = call("fmt_views", json!(1_500_000));
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("1,5 млн"));
        let answer = call(
            "plural",
            json!({ "n": 2, "one": "серия", "few": "серии", "many": "серий" }),
        );
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("серии"));
        let answer = call(
            "episode_display_name",
            json!({ "raw": "1. The Desert Rose", "label": "1" }),
        );
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("The Desert Rose"));
        let answer = call("card_sub", json!({ "year": 2008, "quality": 1080 }));
        assert_eq!(answer.get("data").and_then(Value::as_str), Some("2008 · 1080"));
    }

    #[test]
    fn state_ops_round_trip() {
        let state = json!({ "progress": {}, "watched": {} });
        let answer = call(
            "set_episode_watched",
            json!({ "state": state, "id": 7, "season": 1, "episode": 2, "watched": true }),
        );
        assert_eq!(answer["data"]["watched"]["7:1:2"], json!(1));

        /* The playlist sends `"episode": "2"`; the key must still be the
           numeric one the renderer reads back, otherwise the mark is lost. */
        let answer = call(
            "set_episode_watched",
            json!({ "state": { "progress": {}, "watched": {} }, "id": "7", "season": "1", "episode": "2", "watched": true }),
        );
        assert_eq!(answer["data"]["watched"]["7:1:2"], json!(1));
        assert!(answer["data"]["watched"].get("7:1:0").is_none());
        assert_eq!(
            call("progress_key", json!({ "id": "7", "season": "1", "episode": "2" }))["data"],
            json!("7:1:2")
        );

        let answer = call("continue_watching", json!({ "state": { "progress": {} }, "limit": 20 }));
        assert_eq!(answer["data"], json!([]));

        let answer = call(
            "toggle_favorite",
            json!({ "state": { "favorites": {} }, "item": { "id": 3, "name": "Фильм" }, "nowMs": 5 }),
        );
        assert_eq!(answer["data"]["on"], json!(true));
        assert_eq!(answer["data"]["state"]["favorites"]["3"]["title"], json!("Фильм"));
    }

    #[test]
    fn alloc_and_free_keep_the_same_layout() {
        let (ptr, len) = emit_parts(json!({ "ok": true, "data": "тест" }));
        assert!(ptr != 0 && len > 0);
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len) };
        let parsed: Value = serde_json::from_slice(bytes).expect("answer json");
        assert_eq!(parsed.get("data").and_then(Value::as_str), Some("тест"));
        nitrate_free(ptr as *mut u8, len);
    }

    #[test]
    fn malformed_request_does_not_trap() {
        let answer = handle(b"{not json");
        assert_eq!(answer.get("ok").and_then(Value::as_bool), Some(false));
    }
}
