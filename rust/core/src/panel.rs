//! Player drawer markup (`renderVideoTab` … `renderEpisodesTab` in
//! `src/player.js`) plus the preset tables that go with it.
//!
//! Every function here returns the HTML string the renderer assigns to
//! `panelBody.innerHTML` and then wires up through `data-*` attributes.
//! Nothing touches the DOM, the media element or storage: state goes in as
//! JSON, markup comes out, and the listeners stay in the renderer where they
//! can reach `video`, `hls` and `NitrateStore`.

use serde_json::{json, Value};

use crate::player_rules::{
    eq_curve, fmt_offset, fmt_speed, scale_offset, speed_to_pct, subtitle_style,
};
use crate::state_rules::js_string;
use crate::text::person_initials;

/* --------------------------------------------------------------- helpers */

/// `esc()` from `player.js`: the five characters a catalogue title must not
/// smuggle into an attribute.
pub fn esc(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// `String(value ?? '')`.
pub(crate) fn text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(other) => js_string(other),
    }
}

/// JS truthiness for the shapes the catalogue sends (ids, counts, names).
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().map(|v| v != 0.0).unwrap_or(false),
        Some(Value::String(line)) => !line.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

/// `Number(value)` with a fallback for missing keys and junk settings.
fn number(value: Option<&Value>, fallback: f64) -> f64 {
    let parsed = value.map(crate::js_number).unwrap_or(fallback);
    if parsed.is_finite() {
        parsed
    } else {
        fallback
    }
}

/// JS prints `1` where Rust prints `1`; `-0` must still read `0`.
pub(crate) fn attr(value: f64) -> String {
    if value == 0.0 {
        return String::from("0");
    }
    let mut printed = format!("{value}");
    if printed.contains('.') {
        while printed.ends_with('0') {
            printed.pop();
        }
        if printed.ends_with('.') {
            printed.pop();
        }
    }
    printed
}

fn active_class(active: bool) -> &'static str {
    if active {
        " active"
    } else {
        ""
    }
}

fn chip(attribute: &str, value: &str, label: &str, active: bool) -> String {
    format!(
        "<button class=\"chip{}\" data-{attribute}=\"{value}\">{label}</button>",
        active_class(active)
    )
}

/* --------------------------------------------------------------- tables */

pub struct ColorPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub brightness: f64,
    pub contrast: f64,
    pub saturation: f64,
    pub hue: f64,
}

/// Picture modes: neutral, cinema, warm, cool, soft and night.
pub const COLOR_PRESETS: [ColorPreset; 6] = [
    ColorPreset { id: "off", label: "Выкл", brightness: 1.0, contrast: 1.0, saturation: 1.0, hue: 0.0 },
    ColorPreset { id: "cinema", label: "Кино", brightness: 1.04, contrast: 1.12, saturation: 1.08, hue: -4.0 },
    ColorPreset { id: "warm", label: "Тёплый", brightness: 1.05, contrast: 1.04, saturation: 1.14, hue: 6.0 },
    ColorPreset { id: "cool", label: "Холодный", brightness: 1.02, contrast: 1.06, saturation: 0.94, hue: -9.0 },
    ColorPreset { id: "soft", label: "Мягкий", brightness: 1.05, contrast: 0.94, saturation: 1.02, hue: 0.0 },
    ColorPreset { id: "night", label: "Ночь", brightness: 0.84, contrast: 1.1, saturation: 0.9, hue: -2.0 },
];

pub struct ColorKey {
    pub key: &'static str,
    pub label: &'static str,
    pub min: f64,
    pub max: f64,
    pub step: &'static str,
    pub percent: bool,
}

pub const COLOR_KEYS: [ColorKey; 4] = [
    ColorKey { key: "brightness", label: "Яркость", min: 0.6, max: 1.5, step: ".01", percent: true },
    ColorKey { key: "contrast", label: "Контраст", min: 0.6, max: 1.5, step: ".01", percent: true },
    ColorKey { key: "saturation", label: "Насыщенность", min: 0.0, max: 2.0, step: ".01", percent: true },
    ColorKey { key: "hue", label: "Оттенок", min: -180.0, max: 180.0, step: "1", percent: false },
];

pub const EQ_BANDS: [f64; 5] = [60.0, 230.0, 910.0, 3600.0, 14000.0];
pub const EQ_LABELS: [&str; 5] = ["60", "230", "910", "3.6k", "14k"];

/// VLC's published curves folded onto the five filters.
pub const EQ_PRESETS: [(&str, &str, [i64; 5]); 8] = [
    ("off", "Выкл", [0, 0, 0, 0, 0]),
    ("soft", "Мягкий", [2, 1, 0, -1, -2]),
    ("night", "Ночь", [3, 2, 0, -3, -5]),
    ("rock", "Рок", [8, 0, -6, 5, 11]),
    ("pop", "Поп", [-2, 6, 7, 0, -2]),
    ("classical", "Классика", [0, 0, 0, -7, -10]),
    ("live", "Живой", [-5, 2, 6, 4, 2]),
    ("club", "Клуб", [0, 4, 6, 5, 0]),
];

pub const SUB_COLORS: [(&str, &str); 5] = [
    ("#ffffff", "Белый"),
    ("#f4e6c8", "Тёплый"),
    ("#ffd76a", "Жёлтый"),
    ("#b9f6ca", "Зелёный"),
    ("#a7e8ff", "Голубой"),
];

pub const SUB_BG_COLORS: [(&str, &str); 5] = [
    ("#080a0c", "Чёрный"),
    ("#1b1e23", "Графит"),
    ("#2e3238", "Дым"),
    ("#4a4f57", "Серый"),
    ("#ffffff", "Белый"),
];

const CHECK_ICON: &str = "<svg class=\"icon sm\"><use href=\"#i-check\"/></svg>";

/* ---------------------------------------------------------- table lookups */

/// `COLOR_PRESETS.find(...)` for the chip handler: `null` when the id is not a
/// preset (the «Свои» chip sends `custom`).
pub fn color_preset(id: &str) -> Value {
    match COLOR_PRESETS.iter().find(|preset| preset.id == id) {
        None => Value::Null,
        Some(preset) => json!({
            "preset": preset.id,
            "brightness": preset.brightness,
            "contrast": preset.contrast,
            "saturation": preset.saturation,
            "hue": preset.hue
        }),
    }
}

/// `EQ_PRESETS.find(...)` for the chip handler.
pub fn eq_preset(id: &str) -> Value {
    match EQ_PRESETS.iter().find(|preset| preset.0 == id) {
        None => Value::Null,
        Some(preset) => json!({
            "preset": preset.0,
            "gains": preset.2.iter().map(|gain| json!(gain)).collect::<Vec<Value>>()
        }),
    }
}

/// `COLOR_KEYS.find(...)` for the slider handler: range plus readout kind.
pub fn color_key(key: &str) -> Value {
    match COLOR_KEYS.iter().find(|meta| meta.key == key) {
        None => Value::Null,
        Some(meta) => json!({
            "key": meta.key, "label": meta.label, "min": meta.min,
            "max": meta.max, "step": meta.step, "percent": meta.percent
        }),
    }
}

/// The readout a colour slider prints: `104%`, `-180°`.
pub fn grade_text(key: &str, value: f64) -> String {
    match COLOR_KEYS.iter().find(|meta| meta.key == key) {
        Some(meta) if meta.percent => format!("{}%", (value * 100.0).round()),
        _ => format!("{}°", value.round()),
    }
}

/// `SUB_FMT[key](value)` for the subtitle sliders.
pub fn sub_text(key: &str, value: f64) -> String {
    match key {
        "subtitleBg" | "subtitleSat" | "subtitleOutline" | "subtitleWidth" | "subtitlePosPct" => {
            format!("{}%", attr(value))
        }
        "subtitlePad" | "subtitleSize" => format!("{} px", attr(value)),
        "subtitleLine" => format!("{}%", (value * 100.0).round()),
        "subtitleDelay" => {
            let milli = (value * 1000.0).round();
            let sign = if milli > 0.0 { "+" } else { "" };
            format!("{sign}{milli} мс")
        }
        _ => attr(value),
    }
}

/// The equaliser readout: `+3 дБ`, `0 дБ`, `-5 дБ`.
pub fn eq_gain_text(value: f64) -> String {
    let rounded = (value * 100.0).round() / 100.0;
    let sign = if rounded > 0.0 { "+" } else { "" };
    format!("{sign}{} дБ", attr(rounded))
}

/// Swatch row for the themed colour picker (`openColorPicker`).
pub fn color_picker_swatches() -> String {
    SUB_COLORS
        .iter()
        .map(|(hex, label)| {
            format!(
                "<button class=\"cp-swatch\" type=\"button\" data-cp-hex=\"{hex}\" title=\"{label}\" \
aria-label=\"{label}\" style=\"background:{hex}\"></button>"
            )
        })
        .collect::<Vec<String>>()
        .concat()
}

/* -------------------------------------------------------------- the tabs */

/// `panelTabs.innerHTML` from `renderPanel()`.
pub fn panel_tabs(input: &Value) -> String {
    let current = text(input.get("current"));
    input
        .get("tabs")
        .and_then(Value::as_array)
        .map(|tabs| {
            tabs.iter()
                .map(|tab| {
                    let id = tab.get(0).map(|value| text(Some(value))).unwrap_or_default();
                    let label = tab.get(1).map(|value| text(Some(value))).unwrap_or_default();
                    let active = id == current;
                    format!(
                        "<button class=\"panel-tab{}\" role=\"tab\" aria-selected=\"{active}\" \
data-tab=\"{id}\">{label}</button>",
                        active_class(active)
                    )
                })
                .collect::<Vec<String>>()
                .concat()
        })
        .unwrap_or_default()
}

/// `renderVideoTab()`: quality, speed, scale and colour grading.
pub fn panel_video_tab(input: &Value) -> String {
    let grade = input.get("grade").cloned().unwrap_or_else(|| json!({}));
    let preset = {
        let raw = text(grade.get("preset"));
        if raw.is_empty() { String::from("off") } else { raw }
    };

    let auto_active = input.get("autoActive").map(|v| truthy(Some(v))).unwrap_or(true);
    let current_level = number(input.get("currentLevel"), -1.0);

    let mut quality = format!(
        "<button class=\"chip{}\" data-q=\"auto\">Авто</button>",
        active_class(auto_active)
    );
    for level in input.get("levels").and_then(Value::as_array).cloned().unwrap_or_default() {
        let height = number(level.get("height"), 0.0);
        let bitrate = number(level.get("bitrate"), 0.0);
        let index = number(level.get("index"), 0.0);
        let label = if height > 0.0 {
            format!("{}p", height as i64)
        } else {
            format!("{} kbps", (bitrate / 1000.0).round() as i64)
        };
        let active = !auto_active && current_level == index;
        quality.push_str(&format!(
            "<button class=\"chip{}\" data-q=\"{}\">{label}</button>",
            active_class(active),
            attr(index)
        ));
    }

    let speed = number(input.get("speed"), 1.0);
    let speed_text = fmt_speed(&json!(speed));
    let speed_pct = attr(speed_to_pct(speed));

    let fit = {
        let raw = text(input.get("fit"));
        if raw.is_empty() { String::from("contain") } else { raw }
    };
    let custom = truthy(input.get("custom"));
    let mut fit_chips = String::new();
    for (id, label) in [
        ("contain", "По размеру"),
        ("cover", "Убрать полосы"),
        ("fill", "Растянуть"),
    ] {
        fit_chips.push_str(&chip("fit", id, label, !custom && fit == id));
    }
    if custom {
        fit_chips.push_str(&chip("fit", "custom", "Своё", true));
    }

    let offset_x = scale_offset(input.get("scaleX").unwrap_or(&Value::Null));
    let offset_y = scale_offset(input.get("scaleY").unwrap_or(&Value::Null));

    let mut preset_chips = String::new();
    for meta in COLOR_PRESETS.iter() {
        preset_chips.push_str(&chip("color", meta.id, meta.label, preset == meta.id));
    }
    if preset == "custom" {
        preset_chips.push_str(&chip("color", "custom", "Свои", true));
    }

    let mut sliders = String::new();
    for meta in COLOR_KEYS.iter() {
        let value = number(grade.get(meta.key), if meta.percent { 1.0 } else { 0.0 });
        sliders.push_str(&format!(
            "<div class=\"panel-slider\"><label for=\"cg-{key}\">{label}</label>\
<output id=\"cg-{key}-val\">{readout}</output>\
<input id=\"cg-{key}\" type=\"range\" min=\"{min}\" max=\"{max}\" step=\"{step}\" \
value=\"{value}\" data-color-key=\"{key}\" /></div>",
            key = meta.key,
            label = meta.label,
            readout = grade_text(meta.key, value),
            min = attr(meta.min),
            max = attr(meta.max),
            step = meta.step,
            value = attr(value)
        ));
    }

    let mut html = String::new();
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Качество</span>\
<em>{}</em></div><div class=\"chips\">{quality}</div></div>",
        if auto_active { "авто" } else { "выбрано" }
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\">\
<span>Скорость</span><em id=\"speed-val\">{speed_text}</em></div>\
<div class=\"panel-slider speed-slider\">\
<input id=\"speed-range\" type=\"range\" min=\"0\" max=\"100\" step=\"1\" value=\"{speed_pct}\" \
aria-label=\"Скорость воспроизведения\" />\
<div class=\"speed-marks\"><span style=\"left:0%\">0,25×</span>\
<span style=\"left:50%\">1×</span><span style=\"left:100%\">3×</span></div></div></div>"
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Масштаб</span></div>\
<div class=\"chips\">{fit_chips}</div>\
<div class=\"panel-slider\"><label for=\"scale-x\">Ширина</label>\
<output id=\"scale-x-val\">{out_x}</output>\
<input id=\"scale-x\" type=\"range\" min=\"-50\" max=\"100\" step=\"1\" value=\"{val_x}\" \
aria-label=\"Растяжение по ширине\" /></div>\
<div class=\"panel-slider\"><label for=\"scale-y\">Высота</label>\
<output id=\"scale-y-val\">{out_y}</output>\
<input id=\"scale-y\" type=\"range\" min=\"-50\" max=\"100\" step=\"1\" value=\"{val_y}\" \
aria-label=\"Растяжение по высоте\" /></div></div>",
        out_x = fmt_offset(offset_x),
        val_x = attr(offset_x),
        out_y = fmt_offset(offset_y),
        val_y = attr(offset_y)
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Цветокоррекция</span>\
<button class=\"panel-link\" data-color-reset>Сбросить</button></div>\
<div class=\"chips\">{preset_chips}</div>{sliders}</div>"
    ));
    html
}

/// `renderAudioTab()`: track list plus the five-band equaliser.
pub fn panel_audio_tab(input: &Value) -> String {
    let tracks = input.get("tracks").and_then(Value::as_array).cloned().unwrap_or_default();
    let names = input.get("names").and_then(Value::as_array).cloned().unwrap_or_default();
    let active_track = number(input.get("active"), -1.0);

    let rows = if tracks.is_empty() {
        String::from("<div class=\"panel-hint\">В этом потоке одна аудиодорожка.</div>")
    } else {
        tracks
            .iter()
            .enumerate()
            .map(|(index, track)| {
                let name = text(track.get("name"));
                let lang = text(track.get("lang"));
                let custom = names.get(index).map(|value| text(Some(value))).unwrap_or_default();
                let label = if !custom.is_empty() {
                    custom
                } else if !name.is_empty() {
                    name
                } else if !lang.is_empty() {
                    lang.clone()
                } else {
                    format!("Дорожка {}", index + 1)
                };
                let active = active_track == index as f64;
                format!(
                    "<button class=\"panel-row{}\" data-audio=\"{index}\">\
<span class=\"row-main\"><span>{label}</span>{lang_note}</span>{check}</button>",
                    active_class(active),
                    label = esc(&label),
                    lang_note = if lang.is_empty() {
                        String::new()
                    } else {
                        format!("<small>{}</small>", esc(&lang))
                    },
                    check = if active { CHECK_ICON } else { "" }
                )
            })
            .collect::<Vec<String>>()
            .concat()
    };

    let gains_value = input.get("gains").cloned().unwrap_or_else(|| json!([]));
    let mut gains: Vec<f64> = gains_value
        .as_array()
        .map(|list| list.iter().take(EQ_BANDS.len()).map(|value| number(Some(value), 0.0)).collect())
        .unwrap_or_default();
    while gains.len() < EQ_BANDS.len() {
        gains.push(0.0);
    }
    let preset = text(input.get("preset"));
    let preset = if preset.is_empty() { String::from("off") } else { preset };

    let mut preset_chips = String::new();
    for (id, label, _) in EQ_PRESETS.iter() {
        preset_chips.push_str(&chip("eq", id, label, preset == *id));
    }

    let bands = gains
        .iter()
        .enumerate()
        .map(|(index, gain)| {
            let label = EQ_LABELS[index];
            let signed = format!("{}{}", if *gain > 0.0 { "+" } else { "" }, attr(*gain));
            format!(
                "<div class=\"eq-band\"><span>{label} Гц</span>\
<input type=\"range\" min=\"-12\" max=\"12\" step=\"1\" value=\"{value}\" data-eq-band=\"{index}\" \
aria-label=\"{label} Гц\" /><output id=\"eq-val-{index}\">{signed} дБ</output></div>",
                value = attr(*gain)
            )
        })
        .collect::<Vec<String>>()
        .concat();

    let mut html = String::new();
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Аудиодорожка</span>\
<em>{}</em></div><div class=\"panel-list\">{rows}</div></div>",
        tracks.len().max(1)
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Эквалайзер</span>\
<button class=\"panel-link\" data-eq-reset>Сбросить</button></div>\
<div class=\"chips\">{preset_chips}</div>{curve}<div class=\"eq-bands\">{bands}</div></div>",
        curve = eq_curve(&json!(gains))
    ));
    html
}

/// `renderSubsTab()`: track list, sync offset and the styling controls.
pub fn panel_subs_tab(input: &Value) -> String {
    let settings = input.get("settings").cloned().unwrap_or_else(|| json!({}));
    let style = subtitle_style(&settings);
    let subtitles = input.get("subtitles").and_then(Value::as_array).cloned().unwrap_or_default();
    let active_key = text(input.get("activeKey"));
    let audio_name = text(input.get("audioName"));
    let dub = audio_name.to_lowercase().trim().to_string();

    let mut rows = format!(
        "<button class=\"panel-row{}\" data-sub=\"\"><span class=\"row-main\">\
<span>Выключены</span></span>{}</button>",
        active_class(active_key.is_empty()),
        if active_key.is_empty() { CHECK_ICON } else { "" }
    );
    for sub in subtitles.iter() {
        let url = text(sub.get("url"));
        let name = text(sub.get("name"));
        let lang = text(sub.get("lang"));
        let active = active_key == url;
        let for_dub = !dub.is_empty() && name.to_lowercase().contains(&dub);
        let note = if for_dub { String::from("эта озвучка") } else { lang };
        rows.push_str(&format!(
            "<button class=\"panel-row{}\" data-sub=\"{url}\"><span class=\"row-main\">\
<span>{label}</span>{note}</span>{check}</button>",
            active_class(active),
            url = esc(&url),
            label = esc(if name.is_empty() { "Субтитры" } else { &name }),
            note = if note.is_empty() {
                String::new()
            } else {
                format!("<small>{}</small>", esc(&note))
            },
            check = if active { CHECK_ICON } else { "" }
        ));
    }

    let dub_matched = !dub.is_empty() && subtitles.iter().any(|sub| text(sub.get("name")).to_lowercase().contains(&dub));
    let dub_hint = if audio_name.is_empty() {
        String::new()
    } else if dub_matched {
        format!(
            "Озвучка: <b>{}</b>. Субтитры этой озвучки выбраны автоматически.",
            esc(&audio_name)
        )
    } else {
        format!(
            "Озвучка: <b>{}</b>. В базе один файл субтитров, снятый с другой озвучки: если текст \
расходится, поправьте время в «Синхронизации».",
            esc(&audio_name)
        )
    };

    let color = text(style.get("color"));
    let bg_color = text(style.get("bgColor"));

    let swatches = |attribute: &str, list: &[(&str, &str)], active: &str| -> String {
        format!("<div class=\"subs-swatches\">{}</div>", list.iter().map(|(hex, label)| {
            let on = active.to_lowercase() == *hex;
            format!(
                "<button class=\"subs-swatch{}\" data-{attribute}=\"{hex}\" title=\"{label}\" \
aria-label=\"{label}\"><i style=\"background:{hex}\"></i></button>",
                active_class(on)
            )
        }).collect::<Vec<String>>().concat())
    };

    let slider = |label: &str, key: &str, value: f64, min: f64, max: f64, step: &str| -> String {
        format!(
            "<div class=\"panel-slider\"><label for=\"sub-{key}\">{label}</label>\
<output id=\"sub-{key}-val\">{readout}</output>\
<input id=\"sub-{key}\" type=\"range\" min=\"{min}\" max=\"{max}\" step=\"{step}\" \
value=\"{value}\" data-subrange=\"{key}\"></div>",
            readout = sub_text(key, value),
            min = attr(min),
            max = attr(max),
            value = attr(value)
        )
    };

    let mut html = String::new();
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Дорожка</span>\
<em>{count}</em></div><div class=\"panel-list\">{rows}</div>{empty}{hint}</div>",
        count = subtitles.len(),
        empty = if subtitles.is_empty() {
            "<div class=\"panel-hint\" style=\"margin-top:10px\">Для этого видео субтитры не добавлены.</div>"
        } else {
            ""
        },
        hint = if audio_name.is_empty() {
            String::new()
        } else {
            format!("<div class=\"panel-hint\" style=\"margin-top:10px\">{dub_hint}</div>")
        }
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Синхронизация</span>\
</div>{}</div>",
        slider("Сдвиг", "subtitleDelay", number(style.get("delay"), 0.0), -5.0, 5.0, "0.1")
    ));
    html.push_str(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Оформление</span>\
<em>предпросмотр</em></div><div class=\"subs-preview\">\
<div class=\"subs-preview-text\">Так будут выглядеть субтитры</div></div></div>",
    );
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Фон</span></div>\
<div class=\"panel-hint\" style=\"margin:0 0 6px\">Цвет плашки</div>\
{bg_swatches}{bg}{pad}</div>",
        bg_swatches = swatches("subbgcolor", &SUB_BG_COLORS, &bg_color),
        bg = slider("Прозрачность плашки", "subtitleBg", number(style.get("bg"), 55.0), 0.0, 100.0, "1"),
        pad = slider("Размер плашки", "subtitlePad", number(style.get("pad"), 12.0), 0.0, 30.0, "1")
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Цвет текста</span>\
</div>{swatches}<button class=\"subs-custom\" id=\"sub-color-trigger\" type=\"button\" \
aria-label=\"Свой цвет текста\"><i class=\"subs-custom-dot\" id=\"sub-color-dot\" \
style=\"background:{color}\"></i><span>Свой цвет</span><em id=\"sub-color-hex\">{hex}</em>\
</button>{sat}</div>",
        swatches = swatches("subcolor", &SUB_COLORS, &color),
        hex = esc(&color),
        sat = slider("Насыщенность", "subtitleSat", number(style.get("sat"), 100.0), 0.0, 200.0, "5")
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Размер</span></div>{}</div>",
        slider("Кегль", "subtitleSize", number(style.get("size"), 22.0), 12.0, 48.0, "1")
    ));

    let font = text(style.get("font"));
    let mut font_chips = String::new();
    for (id, label) in [
        ("sans", "Системный"),
        ("serif", "С засечками"),
        ("mono", "Моно"),
        ("condensed", "Узкий"),
    ] {
        font_chips.push_str(&chip("subfont", id, label, font == id));
    }
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Шрифт</span></div>\
<div class=\"chips\">{font_chips}</div></div>"
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Жирность</span></div>\
{}</div>",
        slider("Вес", "subtitleWeight", number(style.get("weight"), 600.0), 400.0, 700.0, "100")
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Обводка</span></div>\
{}</div>",
        slider("Чёткость", "subtitleOutline", number(style.get("outline"), 55.0), 0.0, 100.0, "1")
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Положение</span>\
</div>{}</div>",
        slider("Высота", "subtitlePosPct", number(style.get("posPct"), 8.0), 0.0, 100.0, "1")
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Ширина</span></div>\
{}</div>",
        slider("Ширина блока", "subtitleWidth", number(style.get("width"), 76.0), 35.0, 100.0, "1")
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Интервал</span></div>\
{}</div>",
        slider("Межстрочный", "subtitleLine", number(style.get("line"), 1.35), 1.0, 2.0, "0.05")
    ));
    html.push_str(
        "<div class=\"panel-section\"><button class=\"panel-link\" data-subreset>\
Сбросить оформление</button></div>",
    );
    html
}

/// `renderCastTab()`: episode billing when it arrived, whole-title cast
/// otherwise, and only clickable cards get the link affordance.
pub fn panel_cast_tab(input: &Value) -> String {
    const PAGE: usize = 60;

    let title_cast = input.get("titleCast").and_then(Value::as_array).cloned().unwrap_or_default();
    let episode_cast = input.get("episodeCast").and_then(Value::as_array).cloned();
    let phase = text(input.get("phase"));
    let is_series = truthy(input.get("isSeries"));
    let expanded = truthy(input.get("expanded"));

    let is_episode = episode_cast.as_ref().map(|items| !items.is_empty()).unwrap_or(false);
    let cast = if is_episode {
        episode_cast.clone().unwrap_or_default()
    } else {
        title_cast
    };
    let counts = !is_episode
        && cast
            .iter()
            .any(|actor| number(actor.get("episode_count"), 0.0) > 0.0);
    let shown = if !is_episode && expanded {
        cast.len()
    } else {
        PAGE.min(cast.len())
    };
    let list = &cast[..shown];

    let rows = list
        .iter()
        .map(|actor| {
            let name = {
                let raw = text(actor.get("name"));
                if raw.is_empty() { String::from("Без имени") } else { raw }
            };
            let role = if is_episode {
                text(actor.get("role"))
            } else {
                actor
                    .get("characters")
                    .and_then(Value::as_array)
                    .and_then(|list| list.first())
                    .map(|value| text(Some(value)))
                    .unwrap_or_default()
            };
            let alias = if is_episode && truthy(actor.get("alias")) {
                format!(" <em class=\"panel-cast-alias\">{}</em>", esc(&text(actor.get("alias"))))
            } else {
                String::new()
            };
            let episodes = if is_episode {
                0
            } else {
                number(actor.get("episode_count"), 0.0) as i64
            };
            let photo = if is_episode {
                text(actor.get("photo"))
            } else {
                let avatar = text(actor.get("avatar_url"));
                if avatar.is_empty() { text(actor.get("photo_url")) } else { avatar }
            };
            let person_id = if truthy(actor.get("id")) { text(actor.get("id")) } else { String::new() };
            let key = text(actor.get("key"));
            format!(
                "<div class=\"panel-cast-item{link}\"{cast_key}{person}>\
<span class=\"panel-cast-photo\">\
<span class=\"panel-cast-initials\" aria-hidden=\"true\">{initials}</span>{img}</span>\
<span class=\"panel-cast-body\"><span class=\"panel-cast-name\">{name}</span>{role}</span>{eps}</div>",
                link = if person_id.is_empty() { "" } else { " is-link" },
                cast_key = if is_episode && !key.is_empty() {
                    format!(" data-cast-key=\"{}\"", esc(&key))
                } else {
                    String::new()
                },
                person = if person_id.is_empty() {
                    String::new()
                } else {
                    format!(
                        " data-person=\"{}\" role=\"button\" tabindex=\"0\"",
                        esc(&person_id)
                    )
                },
                initials = esc(&person_initials(&name)),
                img = if photo.is_empty() {
                    String::new()
                } else {
                    format!(
                        "<img src=\"{}\" alt=\"\" loading=\"lazy\" decoding=\"async\" draggable=\"false\">",
                        esc(&photo)
                    )
                },
                name = esc(&name),
                role = if role.is_empty() {
                    String::new()
                } else {
                    format!("<span class=\"panel-cast-role\">{}{alias}</span>", esc(&role))
                },
                eps = if episodes > 1 {
                    format!(
                        "<span class=\"panel-cast-eps\" title=\"Серий: {episodes}\">{episodes}</span>"
                    )
                } else {
                    String::new()
                }
            )
        })
        .collect::<Vec<String>>()
        .concat();

    let (head, hint) = if is_episode {
        let season = input.get("season");
        let episode = input.get("episode");
        let counter = if is_series && matches!(season, Some(Value::Number(_)) | Some(Value::String(_)))
        {
            format!("S{} · E{}", text(season), text(episode))
        } else {
            cast.len().to_string()
        };
        (
            format!(
                "<span>{}</span><em>{counter}</em>",
                if is_series { "В серии" } else { "В фильме" }
            ),
            if is_series {
                "Все, кто указан в титрах этой серии. Роль — как в титрах."
            } else {
                "Все, кто указан в титрах фильма. Роль — как в титрах."
            },
        )
    } else {
        let hint = if cast.is_empty() {
            "Для этого тайтла состав не указан."
        } else if phase == "loading" {
            "Собираем состав серии…"
        } else if phase == "failed" {
            "Состав серии недоступен — показан весь сериал."
        } else if phase == "ready" {
            "Состав серии не найден — показан весь сериал."
        } else if is_series && counts {
            "Цифра справа — число серий с этим актёром."
        } else {
            "Порядок — как в титрах."
        };
        (format!("<span>В ролях</span><em>{}</em>", cast.len()), hint)
    };

    let hidden = cast.len() - shown;
    let more = if !is_episode && cast.len() > PAGE {
        format!(
            "<button class=\"panel-link panel-cast-more\" data-cast-more>{}</button>",
            if expanded {
                String::from("Свернуть")
            } else {
                format!("Показать всех — ещё {hidden}")
            }
        )
    } else {
        String::new()
    };

    format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\">{head}</div>\
<div class=\"panel-hint\">{hint}</div>{list}{more}</div>",
        list = if rows.is_empty() {
            String::new()
        } else {
            format!("<div class=\"panel-cast\">{rows}</div>")
        }
    )
}

/// `renderEpisodesTab()`: season chips, the episode list with watch marks and
/// the autoplay toggle.
pub fn panel_episodes_tab(input: &Value) -> String {
    let seasons: Vec<f64> = input
        .get("seasons")
        .and_then(Value::as_array)
        .map(|list| list.iter().map(|value| number(Some(value), 0.0)).collect())
        .unwrap_or_default();
    let season = number(input.get("season"), 0.0);
    let rows_input = input.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();

    let rows = rows_input
        .iter()
        .map(|row| {
            let index = number(row.get("index"), 0.0);
            let active = truthy(row.get("active"));
            let watched = truthy(row.get("watched"));
            let title = text(row.get("title"));
            let label = text(row.get("label"));
            let title_text = if title.is_empty() {
                format!("Серия {label}")
            } else {
                title.clone()
            };
            let duration = number(row.get("duration"), 0.0);
            let mark_title = if watched {
                "Отметить непросмотренной"
            } else {
                "Отметить просмотренной"
            };
            format!(
                "<div class=\"panel-row{active}{watched}\" data-ep=\"{index}\" role=\"button\" tabindex=\"0\">\
<span class=\"row-main\"><span>{title}</span><small>Серия {label}{minutes}</small></span>\
<span class=\"ep-mark{on}\" data-ep-mark=\"{index}\" role=\"button\" tabindex=\"0\" \
title=\"{mark_title}\" aria-label=\"{mark_title}\">{check}</span></div>",
                active = active_class(active),
                watched = if watched { " watched" } else { "" },
                index = attr(index),
                title = esc(&title_text),
                label = esc(&label),
                minutes = if duration > 0.0 {
                    format!(" · {} мин", (duration / 60.0).round() as i64)
                } else {
                    String::new()
                },
                on = if watched { " on" } else { "" },
                check = CHECK_ICON
            )
        })
        .collect::<Vec<String>>()
        .concat();

    let mut html = String::new();
    if seasons.len() > 1 {
        let mut chips = String::new();
        for value in seasons.iter() {
            let label = if seasons.len() > 1 {
                format!("Сезон {}", attr(*value))
            } else {
                String::from("Все серии")
            };
            chips.push_str(&chip("season", &attr(*value), &label, *value == season));
        }
        html.push_str(&format!(
            "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Сезоны</span>\
<em>{}</em></div><div class=\"chips\">{chips}</div></div>",
            seasons.len()
        ));
    }
    html.push_str(&format!(
        "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Серии</span>\
<em>{}</em></div><div class=\"panel-list\">{rows}</div></div>",
        rows_input.len()
    ));
    html.push_str(&format!(
        "<div class=\"panel-section\"><button class=\"panel-toggle\" data-autonext>\
<span>Следующая серия автоматически</span><span class=\"switch{}\"></span></button></div>",
        if truthy(input.get("autoNext")) { " on" } else { "" }
    ));
    html
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn video_tab_builds_every_section() {
        let html = panel_video_tab(&json!({
            "grade": { "preset": "cinema", "brightness": 1.04, "contrast": 1.12, "saturation": 1.08, "hue": -4 },
            "autoActive": false,
            "currentLevel": 1,
            "levels": [
                { "height": 1080, "bitrate": 5000000, "index": 0 },
                { "height": 720, "bitrate": 2500000, "index": 1 }
            ],
            "speed": 1.25,
            "fit": "cover",
            "custom": false,
            "scaleX": 125,
            "scaleY": 100
        }));
        assert!(html.starts_with(
            "<div class=\"panel-section\"><div class=\"panel-section-head\"><span>Качество</span><em>выбрано</em></div>"
        ));
        assert!(html.contains("<button class=\"chip\" data-q=\"auto\">Авто</button>"));
        assert!(html.contains("<button class=\"chip active\" data-q=\"1\">720p</button>"));
        assert!(html.contains("<em id=\"speed-val\">1,25×</em>"));
        assert!(html.contains("value=\"56.25\" aria-label=\"Скорость воспроизведения\""));
        assert!(html.contains("<button class=\"chip active\" data-fit=\"cover\">Убрать полосы</button>"));
        assert!(html.contains("<output id=\"scale-x-val\">+25%</output>"));
        assert!(html.contains("value=\"25\" aria-label=\"Растяжение по ширине\""));
        assert!(html.contains("<button class=\"chip active\" data-color=\"cinema\">Кино</button>"));
        assert!(html.contains("<output id=\"cg-hue-val\">-4°</output>"));
        assert!(html.contains(
            "<input id=\"cg-brightness\" type=\"range\" min=\"0.6\" max=\"1.5\" step=\".01\" value=\"1.04\" data-color-key=\"brightness\" />"
        ));
        assert!(!html.contains("data-fit=\"custom\""));
    }

    #[test]
    fn a_stretched_frame_shows_the_custom_chip() {
        let html = panel_video_tab(&json!({
            "grade": { "preset": "custom" },
            "autoActive": true,
            "levels": [],
            "speed": 1,
            "fit": "contain",
            "custom": true,
            "scaleX": 140,
            "scaleY": 90
        }));
        assert!(html.contains("<button class=\"chip active\" data-fit=\"custom\">Своё</button>"));
        assert!(!html.contains("<button class=\"chip active\" data-fit=\"contain\">"));
        assert!(html.contains("<button class=\"chip active\" data-color=\"custom\">Свои</button>"));
        assert!(html.contains("<output id=\"scale-y-val\">−10%</output>"));
    }

    #[test]
    fn audio_tab_lists_tracks_and_bands() {
        let html = panel_audio_tab(&json!({
            "tracks": [
                { "name": "Дубляж", "lang": "ru" },
                { "name": "", "lang": "en" }
            ],
            "names": ["", ""],
            "active": 1,
            "gains": [3, 0, -2, 0, 5],
            "preset": "club"
        }));
        assert!(html.contains(
            "<button class=\"panel-row\" data-audio=\"0\"><span class=\"row-main\"><span>Дубляж</span><small>ru</small></span></button>"
        ));
        assert!(html.contains(
            "<button class=\"panel-row active\" data-audio=\"1\"><span class=\"row-main\"><span>en</span><small>en</small></span><svg class=\"icon sm\"><use href=\"#i-check\"/></svg></button>"
        ));
        assert!(html.contains("<button class=\"chip active\" data-eq=\"club\">Клуб</button>"));
        assert!(html.contains("<output id=\"eq-val-0\">+3 дБ</output>"));
        assert!(html.contains("<output id=\"eq-val-2\">-2 дБ</output>"));
        assert!(html.contains("class=\"eq-line\""));
        assert!(html.contains("data-eq-band=\"4\""));
    }

    #[test]
    fn a_stream_with_one_track_says_so() {
        let html = panel_audio_tab(&json!({ "tracks": [], "names": [], "active": -1, "gains": [], "preset": "off" }));
        assert!(html.contains("<div class=\"panel-hint\">В этом потоке одна аудиодорожка.</div>"));
        assert!(html.contains("<span>Аудиодорожка</span><em>1</em>"));
        assert!(html.contains("value=\"0\" data-eq-band=\"0\""));
    }

    #[test]
    fn subs_tab_marks_the_active_track_and_the_dub_hint() {
        let html = panel_subs_tab(&json!({
            "settings": { "subtitleColor": "#ffd76a", "subtitleBgColor": "#1b1e23" },
            "subtitles": [{ "url": "a.vtt", "name": "Русские (Дубляж)", "lang": "ru" }],
            "activeKey": "a.vtt",
            "audioName": "Дубляж"
        }));
        assert!(html.contains("<button class=\"panel-row\" data-sub=\"\">"));
        assert!(html.contains("<button class=\"panel-row active\" data-sub=\"a.vtt\">"));
        assert!(html.contains("<small>эта озвучка</small>"));
        assert!(html.contains("Субтитры этой озвучки выбраны автоматически."));
        assert!(html.contains("class=\"subs-swatch active\" data-subcolor=\"#ffd76a\""));
        assert!(html.contains("class=\"subs-swatch active\" data-subbgcolor=\"#1b1e23\""));
        assert!(html.contains("<em id=\"sub-color-hex\">#ffd76a</em>"));
        assert!(html.contains("data-subrange=\"subtitleLine\""));
        assert!(html.contains("<button class=\"chip active\" data-subfont=\"sans\">Системный</button>"));
        assert!(html.contains("<output id=\"sub-subtitleDelay-val\">0 мс</output>"));
    }

    #[test]
    fn subs_tab_without_files_offers_the_hint() {
        let html = panel_subs_tab(&json!({ "settings": {}, "subtitles": [], "activeKey": "", "audioName": "" }));
        assert!(html.contains("Для этого видео субтитры не добавлены."));
        assert!(html.contains("<span>Дорожка</span><em>0</em>"));
        assert!(html.contains("<button class=\"panel-row active\" data-sub=\"\">"));
    }

    #[test]
    fn cast_tab_links_only_real_people() {
        let html = panel_cast_tab(&json!({
            "titleCast": [
                { "id": 43394, "name": "Джон де Ланси", "characters": ["Ку"], "episode_count": 4 },
                { "name": "Без Ид", "characters": [] }
            ],
            "episodeCast": null,
            "phase": "idle",
            "isSeries": true,
            "expanded": false
        }));
        assert!(html.contains("data-person=\"43394\" role=\"button\" tabindex=\"0\""));
        assert_eq!(html.matches(" is-link").count(), 1);
        assert!(html.contains("<span class=\"panel-cast-initials\" aria-hidden=\"true\">ДЛ</span>"));
        assert!(html.contains("<span>В ролях</span><em>2</em>"));
        assert!(html.contains("Цифра справа — число серий с этим актёром."));
        assert!(html.contains("<span class=\"panel-cast-eps\" title=\"Серий: 4\">4</span>"));
        assert!(html.contains("<span class=\"panel-cast-role\">Ку</span>"));
    }

    #[test]
    fn cast_tab_uses_episode_billing_when_it_arrived() {
        let html = panel_cast_tab(&json!({
            "titleCast": [{ "id": 1, "name": "Весь сериал" }],
            "episodeCast": [
                { "id": 7, "name": "Актриса", "role": "Врач", "alias": "Елена", "key": "nm7", "photo": "p.jpg" }
            ],
            "phase": "ready",
            "isSeries": true,
            "expanded": false,
            "season": 2,
            "episode": 5
        }));
        assert!(html.contains("<span>В серии</span><em>S2 · E5</em>"));
        assert!(html.contains("data-cast-key=\"nm7\""));
        assert!(html.contains("<span class=\"panel-cast-role\">Врач <em class=\"panel-cast-alias\">Елена</em></span>"));
        assert!(html.contains("<img src=\"p.jpg\" alt=\"\" loading=\"lazy\" decoding=\"async\" draggable=\"false\">"));
        assert!(!html.contains("Весь сериал"));
        assert!(!html.contains("data-cast-more"));
    }

    #[test]
    fn long_cast_lists_offer_the_rest() {
        let cast: Vec<Value> = (0..61).map(|i| json!({ "name": format!("Актёр {i}") })).collect();
        let collapsed = panel_cast_tab(&json!({ "titleCast": cast, "phase": "idle", "expanded": false }));
        assert!(collapsed.contains("Показать всех — ещё 1"));
        assert!(collapsed.contains("Актёр 59"));
        assert!(!collapsed.contains("Актёр 60"));
        let expanded = panel_cast_tab(&json!({ "titleCast": cast, "phase": "idle", "expanded": true }));
        assert!(expanded.contains("Свернуть"));
        assert!(expanded.contains("Актёр 60"));
    }

    #[test]
    fn episodes_tab_marks_watched_rows_and_seasons() {
        let html = panel_episodes_tab(&json!({
            "seasons": [1, 2],
            "season": 2,
            "rows": [
                { "index": 3, "active": false, "watched": true, "title": "", "label": 2, "duration": 2700 },
                { "index": 4, "active": true, "watched": false, "title": "Финал", "label": 3, "duration": 0 }
            ],
            "autoNext": false
        }));
        assert!(html.contains("<button class=\"chip active\" data-season=\"2\">Сезон 2</button>"));
        assert!(html.contains("<div class=\"panel-row watched\" data-ep=\"3\" role=\"button\" tabindex=\"0\">"));
        assert!(html.contains("<span>Серия 2</span><small>Серия 2 · 45 мин</small>"));
        assert!(html.contains("title=\"Отметить непросмотренной\""));
        assert!(html.contains("<div class=\"panel-row active\" data-ep=\"4\" role=\"button\" tabindex=\"0\">"));
        assert!(html.contains("<span>Финал</span><small>Серия 3</small>"));
        assert!(html.contains("<em>2</em>"));
        assert!(html.contains("<span class=\"switch\"></span>"));
    }

    #[test]
    fn one_season_is_not_chipped() {
        let html = panel_episodes_tab(&json!({ "seasons": [1], "season": 1, "rows": [], "autoNext": true }));
        assert!(!html.contains("Сезоны"));
        assert!(html.contains("<span class=\"switch on\"></span>"));
    }

    #[test]
    fn tabs_mark_the_open_one() {
        let html = panel_tabs(&json!({
            "tabs": [["video", "Видео"], ["cast", "Актёры"]],
            "current": "cast"
        }));
        assert_eq!(
            html,
            "<button class=\"panel-tab\" role=\"tab\" aria-selected=\"false\" data-tab=\"video\">Видео</button><button class=\"panel-tab active\" role=\"tab\" aria-selected=\"true\" data-tab=\"cast\">Актёры</button>"
        );
    }

    #[test]
    fn preset_lookups_and_readouts_match_the_renderer() {
        assert_eq!(color_preset("cinema")["brightness"], json!(1.04));
        assert_eq!(color_preset("night")["hue"], json!(-2.0));
        assert!(color_preset("custom").is_null());
        assert_eq!(eq_preset("rock")["gains"], json!([8, 0, -6, 5, 11]));
        assert!(eq_preset("nope").is_null());
        assert_eq!(color_key("hue")["percent"], json!(false));
        assert_eq!(color_key("brightness")["step"], json!(".01"));
        assert!(color_key("gamma").is_null());
        assert_eq!(grade_text("saturation", 1.08), "108%");
        assert_eq!(grade_text("hue", -4.0), "-4°");
        assert_eq!(sub_text("subtitlePad", 12.0), "12 px");
        assert_eq!(sub_text("subtitleLine", 1.35), "135%");
        assert_eq!(sub_text("subtitleDelay", 0.2), "+200 мс");
        assert_eq!(sub_text("subtitleDelay", -0.3), "-300 мс");
        assert_eq!(eq_gain_text(3.0), "+3 дБ");
        assert_eq!(eq_gain_text(0.0), "0 дБ");
        assert_eq!(esc("a<b&c\"d'e"), "a&lt;b&amp;c&quot;d&#39;e");
        assert!(color_picker_swatches().contains("data-cp-hex=\"#ffd76a\""));
    }
}
