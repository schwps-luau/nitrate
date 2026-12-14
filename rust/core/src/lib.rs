//! Shared logic for Nitrate.
//!
//! Built twice: as a native library for the Tauri host (`rust/app`) and as
//! `wasm32-unknown-unknown` for the renderer (`src/core.wasm`, loaded by
//! `src/core.js`). Only pure functions belong here — no filesystem, no
//! network, no threads, no clock reads (the caller passes `now_ms`).

pub mod account;
pub mod cast;
pub mod catalog;
pub mod color;
pub mod format;
pub mod panel;
pub mod pages;
pub mod person;
pub mod player_rules;
pub mod portrait;
pub mod state_rules;
pub mod text;
pub mod wasm;

pub use catalog::{dedupe_by_id, masterpiece_row, pick_project, rank_cast, resolve_masterpiece};
pub use format::{
    episode_display_name, episode_label, episode_title, fmt_duration, fmt_time, fmt_views, plural,
    type_word,
};
pub use state_rules::{
    add_history, continue_watching, forget_progress, is_watched, merge_library, pick_progress,
    progress_key, progress_percent, save_progress, set_episode_watched, toggle_favorite,
    trim_progress, watched_flag,
};
pub use text::{norm_name, person_initials};

/// JSON helper: read a number the way `Number(x) || 0` does.
pub(crate) fn num(value: Option<&serde_json::Value>) -> f64 {
    value.and_then(serde_json::Value::as_f64).unwrap_or(0.0)
}

/// JS `Number(value)` for the shapes the renderer feeds it: numbers pass
/// through, numeric strings parse, booleans become 1/0, `null` becomes 0 and
/// anything else is `NaN` (exactly what `Number('abc')` gives).
pub(crate) fn js_number(value: &serde_json::Value) -> f64 {
    match value {
        serde_json::Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        serde_json::Value::Bool(flag) => {
            if *flag {
                1.0
            } else {
                0.0
            }
        }
        serde_json::Value::Null => 0.0,
        serde_json::Value::String(text) => text.trim().parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `Number(value) || 0`: the same coercion, with `NaN` folded to zero.
pub(crate) fn js_number_or_zero(value: &serde_json::Value) -> f64 {
    let parsed = js_number(value);
    if parsed.is_nan() {
        0.0
    } else {
        parsed
    }
}
