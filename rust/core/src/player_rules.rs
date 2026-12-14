//! Player-side rules with no DOM in them: the playlist cursor, CDN mirror
//! selection, the speed/scale mapping, the equaliser curve and the subtitle
//! style resolution. Ported from `src/player.js` where every branch was pure
//! arithmetic or string assembly.

use serde_json::{json, Value};

use crate::color;
use crate::js_number;
use crate::num;
use crate::state_rules::js_string;

const SPEED_MIN: f64 = 0.25;
const SPEED_MAX: f64 = 3.0;
const SCALE_MIN: f64 = 50.0;
const SCALE_MAX: f64 = 200.0;

/// Number(value) for the slider/stored-setting paths: strings parse, junk
/// becomes NaN and is then caught by the same isFinite guards JS had.
fn js_num(value: Option<&Value>) -> f64 {
    value.map(js_number).unwrap_or(0.0)
}

fn text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_string(value),
    }
}

/* ------------------------------------------------------------- playlist */

/// `flatten` (`src/player.js:193`): one list of episodes across seasons,
/// ordered by season then episode.
pub fn flatten(seasons: &Value) -> Vec<Value> {
    let mut out: Vec<(f64, f64, Value)> = Vec::new();
    for season in seasons.as_array().cloned().unwrap_or_default() {
        let season_no = js_num(season.get("season"));
        for episode in season
            .get("episodes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let episode_no = js_num(episode.get("episode"));
            out.push((
                season_no,
                episode_no,
                json!({ "season": season.get("season").cloned().unwrap_or(Value::Null), "episode": episode.get("episode").cloned().unwrap_or(Value::Null), "obj": episode }),
            ));
        }
    }
    out.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left.1.partial_cmp(&right.1).unwrap_or(std::cmp::Ordering::Equal))
    });
    out.into_iter().map(|(_, _, row)| row).collect()
}

/// `findEpisode` (`src/player.js:202`): the exact episode, else the first of
/// that season, else the first row.
pub fn find_episode(seasons: &Value, season: Option<f64>, episode: Option<f64>) -> Value {
    let list = flatten(seasons);
    if list.is_empty() {
        return Value::Null;
    }
    let Some(wanted_season) = season else {
        return list[0].clone();
    };
    let wanted_episode = episode.unwrap_or(wanted_season);
    if let Some(exact) = list
        .iter()
        .find(|row| js_num(row.get("season")) == wanted_season && js_num(row.get("episode")) == wanted_episode)
    {
        return exact.clone();
    }
    list.iter()
        .find(|row| js_num(row.get("season")) == wanted_season)
        .cloned()
        .unwrap_or_else(|| list[0].clone())
}

/* ----------------------------------------------------------------- hosts */

/// `hostOf` (`src/player.js:399`) for the absolute URLs a playlist carries.
/// A relative URL has no mirror host of its own, so it yields an empty string.
pub fn host_of(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return String::new();
    };
    if scheme.is_empty() || !scheme.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic()) {
        return String::new();
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or(authority);
    host.split(':').next().unwrap_or("").to_string()
}

/// `withHost` (`src/player.js:403`): the same path on another mirror.
pub fn with_host(url: &str, host: &str) -> String {
    if url.is_empty() || host.is_empty() {
        return url.to_string();
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_string();
    };
    let cut = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..cut];
    if host_of(url) == host {
        return url.to_string();
    }
    let userinfo = match authority.rsplit_once('@') {
        Some((user, _)) => format!("{user}@"),
        None => String::new(),
    };
    let port = authority[userinfo.len()..]
        .split_once(':')
        .map(|(_, port)| format!(":{port}"))
        .unwrap_or_default();
    format!("{scheme}://{userinfo}{host}{port}{}", &rest[cut..])
}

/// `domainList` (`src/player.js:415`): the URL's host first, then the playlist
/// mirrors, comma separated, de-duplicated.
pub fn domain_list(playlist: &Value, url: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |value: String| {
        for raw in value.split(',') {
            let host = raw.trim();
            let host = host
                .strip_prefix("https://")
                .or_else(|| host.strip_prefix("http://"))
                .or_else(|| host.strip_prefix("HTTPS://"))
                .or_else(|| host.strip_prefix("HTTP://"))
                .unwrap_or(host);
            let host = host.split('/').next().unwrap_or("").to_string();
            if !host.is_empty() && !out.iter().any(|seen| seen == &host) {
                out.push(host);
            }
        }
    };
    add(host_of(url));
    add(text(playlist.get("video_domains")));
    add(text(playlist.get("video_domains_reserve")));
    out
}

fn contains(list: &Value, key: &str) -> bool {
    list.as_array()
        .map(|rows| rows.iter().any(|row| row.as_str() == Some(key)))
        .unwrap_or(false)
}

/// `chooseDomain` (`src/player.js:429`): never a host that already failed.
pub fn choose_domain(hosts: &[String], tried: &Value, failed: &Value, preferred: &str) -> String {
    if hosts.len() < 2 {
        return String::new();
    }
    let fresh: Vec<&String> = hosts
        .iter()
        .filter(|host| !contains(tried, host) && !contains(failed, host))
        .collect();
    let pool: Vec<&String> = if !fresh.is_empty() {
        fresh
    } else {
        hosts.iter().filter(|host| !contains(tried, host)).collect()
    };
    if pool.is_empty() {
        return String::new();
    }
    if !preferred.is_empty() && pool.iter().any(|host| host.as_str() == preferred) {
        return preferred.to_string();
    }
    pool[0].clone()
}

/// `streamSource` (`src/player.js:439`).
pub fn stream_source(streams: &Value, kind: &str) -> String {
    if kind == "dash" {
        let vp9 = text(streams.get("dash_vp9"));
        if !vp9.is_empty() {
            return vp9;
        }
        return text(streams.get("dash_av1"));
    }
    text(streams.get("hls"))
}

/// `nextDomain` (`src/player.js:445`).
pub fn next_domain(hosts: &[String], current_host: &str, tried: &Value, failed: &Value) -> String {
    hosts
        .iter()
        .find(|host| {
            host.as_str() != current_host && !contains(tried, host) && !contains(failed, host)
        })
        .cloned()
        .unwrap_or_default()
}

/* ----------------------------------------------------------------- speed */

/// `speedToPct` (`src/player.js:1532`): the slider is split at 1×.
pub fn speed_to_pct(value: f64) -> f64 {
    let x = value.clamp(SPEED_MIN, SPEED_MAX);
    if x <= 1.0 {
        ((x - SPEED_MIN) / (1.0 - SPEED_MIN)) * 50.0
    } else {
        50.0 + ((x - 1.0) / (SPEED_MAX - 1.0)) * 50.0
    }
}

/// `pctToSpeed` (`src/player.js:1538`): quarter steps only.
pub fn pct_to_speed(percent: f64) -> f64 {
    let x = percent.clamp(0.0, 100.0);
    let raw = if x <= 50.0 {
        SPEED_MIN + (x / 50.0) * (1.0 - SPEED_MIN)
    } else {
        1.0 + ((x - 50.0) / 50.0) * (SPEED_MAX - 1.0)
    };
    (raw * 4.0).round().clamp(SPEED_MIN * 4.0, SPEED_MAX * 4.0) / 4.0
}

/// `fmtSpeed` (`src/player.js:1545`): `1×`, `1,25×`, `0,5×`.
pub fn fmt_speed(value: &Value) -> String {
    let speed = match value {
        Value::Null => 1.0,
        other => {
            let raw = js_num(Some(other));
            if raw == 0.0 { 1.0 } else { raw }
        }
    };
    let speed = speed.clamp(SPEED_MIN, SPEED_MAX);
    let rounded = (speed * 100.0).round() / 100.0;
    let mut text = format!("{rounded}");
    if text.contains('.') {
        while text.ends_with('0') {
            text.pop();
        }
        if text.ends_with('.') {
            text.pop();
        }
    }
    format!("{}×", text.replace('.', ","))
}

/// `normalizeSpeed` (`src/player.js:1551`).
pub fn normalize_speed(value: &Value) -> f64 {
    let raw = js_num(Some(value));
    if raw == 0.0 || !raw.is_finite() {
        return 1.0;
    }
    (raw * 4.0).round().clamp(SPEED_MIN * 4.0, SPEED_MAX * 4.0) / 4.0
}

/* ----------------------------------------------------------------- scale */

/// `clampScale` (`src/player.js:1013`).
pub fn clamp_scale(value: &Value) -> f64 {
    let raw = match value {
        Value::Null => 0.0,
        other => js_num(Some(other)),
    };
    if !raw.is_finite() || raw <= 0.0 {
        return 100.0;
    }
    raw.round().clamp(SCALE_MIN, SCALE_MAX)
}

/// `scaleOffset` (`src/player.js:1018`).
pub fn scale_offset(value: &Value) -> f64 {
    clamp_scale(value) - 100.0
}

/// `clampOffset` (`src/player.js:1021`).
pub fn clamp_offset(value: &Value) -> f64 {
    let raw = match value {
        Value::Null => 0.0,
        other => js_num(Some(other)),
    };
    if !raw.is_finite() {
        return 0.0;
    }
    raw.round().clamp(SCALE_MIN - 100.0, SCALE_MAX - 100.0)
}

/// `fmtOffset` (`src/player.js:1026`): the sign is drawn with `−`, not `-`.
pub fn fmt_offset(offset: f64) -> String {
    let sign = if offset > 0.0 { "+" } else if offset < 0.0 { "−" } else { "" };
    format!("{sign}{}%", offset.abs())
}

/// `applyVideoFit` (`src/player.js:1035`): object-fit plus the per-axis
/// transform, empty when the picture is untouched.
pub fn video_fit(fit: &str, scale_x: &Value, scale_y: &Value) -> Value {
    let object_fit = match fit {
        "cover" => "cover",
        "fill" => "fill",
        _ => "contain",
    };
    let sx = clamp_scale(scale_x) / 100.0;
    let sy = clamp_scale(scale_y) / 100.0;
    json!({
        "objectFit": object_fit,
        "transform": if sx == 1.0 && sy == 1.0 { String::new() } else { format!("scale({sx}, {sy})") }
    })
}

/* --------------------------------------------------------------- equaliser */

const EQ_X: f64 = 280.0;
const EQ_MID: f64 = 31.0;
const EQ_AMP: f64 = 26.0;
const EQ_BANDS: f64 = 5.0;

/// `eqPoints` (`src/player.js:1499`).
pub fn eq_points(gains: &Value) -> String {
    let rows = gains.as_array().cloned().unwrap_or_default();
    rows.iter()
        .enumerate()
        .map(|(index, gain)| {
            let x = (index as f64 / (EQ_BANDS - 1.0)) * EQ_X;
            let y = EQ_MID - (num(Some(gain)) / 12.0) * EQ_AMP;
            format!("{x:.1},{y:.1}")
        })
        .collect::<Vec<String>>()
        .join(" ")
}

/// `eqCurve` (`src/player.js:1510`): the whole SVG, unchanged.
pub fn eq_curve(gains: &Value) -> String {
    format!(
        "<svg class=\"eq-curve\" viewBox=\"0 0 280 62\" preserveAspectRatio=\"none\" aria-hidden=\"true\">\
<line class=\"eq-grid\" x1=\"0\" y1=\"15.5\" x2=\"280\" y2=\"15.5\"/>\
<line class=\"eq-grid\" x1=\"0\" y1=\"46.5\" x2=\"280\" y2=\"46.5\"/>\
<line class=\"eq-zero\" x1=\"0\" y1=\"31\" x2=\"280\" y2=\"31\"/>\
<polyline class=\"eq-line\" points=\"{}\"/>\
</svg>",
        eq_points(gains)
    )
}

/* -------------------------------------------------------------- subtitles */

pub const SUB_FONTS: [(&str, &str); 4] = [
    ("sans", "\"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif"),
    ("serif", "Georgia, \"Times New Roman\", serif"),
    ("mono", "Consolas, \"Courier New\", monospace"),
    ("condensed", "\"Arial Narrow\", \"Segoe UI\", sans-serif"),
];

pub fn font_stack(name: &str) -> &'static str {
    SUB_FONTS
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, value)| *value)
        .unwrap_or(SUB_FONTS[0].1)
}

fn setting(settings: &Value, key: &str, fallback: f64) -> f64 {
    match settings.get(key) {
        None | Some(Value::Null) => fallback,
        Some(value) => num(Some(value)),
    }
}

fn hex_color(settings: &Value, key: &str, fallback: &str) -> String {
    let raw = text(settings.get(key));
    if crate::color::parse_hex(&raw).is_some() && raw.len() == 7 {
        raw.to_lowercase()
    } else {
        fallback.to_string()
    }
}

/// `subtitleStyle` (`src/player.js:1286`): every stored value clamped into the
/// range its control allows, with `subtitlePos` giving the legacy percentage.
pub fn subtitle_style(settings: &Value) -> Value {
    let size = setting(settings, "subtitleSize", 22.0).clamp(12.0, 48.0);
    let font_name = text(settings.get("subtitleFont"));
    let font = if SUB_FONTS.iter().any(|(key, _)| *key == font_name) {
        font_name
    } else {
        String::from("sans")
    };
    let weight = (setting(settings, "subtitleWeight", 600.0).clamp(400.0, 700.0) / 100.0).round() * 100.0;
    let color = hex_color(settings, "subtitleColor", "#ffffff");
    let bg_color = hex_color(settings, "subtitleBgColor", "#080a0c");
    let bg = setting(settings, "subtitleBg", 55.0).clamp(0.0, 100.0);
    let pad = setting(settings, "subtitlePad", 12.0).clamp(0.0, 30.0);
    let sat = setting(settings, "subtitleSat", 100.0).clamp(0.0, 200.0);
    let outline = setting(settings, "subtitleOutline", 55.0).clamp(0.0, 100.0);
    let raw_pos = text(settings.get("subtitlePos"));
    let pos = if ["bottom", "center", "top"].contains(&raw_pos.as_str()) {
        raw_pos
    } else {
        String::from("bottom")
    };
    let legacy = match pos.as_str() {
        "top" => 90.0,
        "center" => 50.0,
        _ => 8.0,
    };
    let pos_pct = setting(settings, "subtitlePosPct", legacy).clamp(0.0, 100.0);
    let line = setting(settings, "subtitleLine", 1.35).clamp(1.0, 2.0);
    let width = setting(settings, "subtitleWidth", 76.0).clamp(35.0, 100.0);
    let delay = setting(settings, "subtitleDelay", 0.0).clamp(-10.0, 10.0);
    json!({
        "size": size, "font": font, "weight": weight, "color": color,
        "bg": bg, "bgColor": bg_color, "pad": pad, "sat": sat,
        "outline": outline, "pos": pos, "posPct": pos_pct,
        "line": line, "width": width, "delay": delay
    })
}

/// `paintSubtitleBox` (`src/player.js:1307`) without the DOM: the CSS values
/// the layer needs, so the caller only assigns them.
pub fn subtitle_paint(style: &Value, scale: f64) -> Value {
    let bg = num(style.get("bg")) / 100.0;
    let outline = num(style.get("outline")) / 100.0;
    let sat = num(style.get("sat"));
    let color_hex = text(style.get("color"));
    let color = color::tint(&color_hex, sat);
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let size = num(style.get("size"));
    let shadow = if outline > 0.0 {
        format!(
            "0 1px 2px rgba(0,0,0,{:.2}), 0 0 {}px rgba(0,0,0,{:.2}), 0 0 1px rgba(0,0,0,{:.2})",
            0.5 + outline * 0.4,
            (2.0 + outline * 9.0).round() as i64,
            0.3 + outline * 0.55,
            0.4 + outline * 0.6
        )
    } else {
        String::from("none")
    };
    json!({
        "fontFamily": font_stack(&text(style.get("font"))),
        "fontSize": format!("{}px", (size * scale).round() as i64),
        "fontWeight": text(style.get("weight")),
        "color": color,
        "lineHeight": text(style.get("line")),
        "background": if bg > 0.0 {
            format!("rgba({}, {bg:.2})", color::rgb_triplet(&text(style.get("bgColor"))))
        } else {
            String::from("transparent")
        },
        "maxWidth": format!("{}%", (num(style.get("width")) * 1000.0).round() / 1000.0),
        "textShadow": shadow,
        "hi": color,
        "lo": color::with_alpha(&color_hex, sat, "0.62")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seasons() -> Value {
        json!([
            { "season": 2, "episodes": [
                { "episode": 2, "episode_label": "S2E2" },
                { "episode": 1, "episode_label": "S2E1" }
            ] },
            { "season": 1, "episodes": [{ "episode": 3, "episode_label": "S1E3" }] }
        ])
    }

    #[test]
    fn flatten_orders_by_season_then_episode() {
        let rows = flatten(&seasons());
        let order: Vec<String> = rows
            .iter()
            .map(|row| text(row.get("obj").and_then(|obj| obj.get("episode_label"))))
            .collect();
        assert_eq!(order, vec!["S1E3", "S2E1", "S2E2"]);
        assert!(flatten(&Value::Null).is_empty());
    }

    #[test]
    fn find_episode_falls_back_to_the_first_of_the_season() {
        assert_eq!(
            text(find_episode(&seasons(), Some(2.0), Some(2.0)).get("obj").and_then(|obj| obj.get("episode_label"))),
            "S2E2"
        );
        assert_eq!(
            text(find_episode(&seasons(), Some(2.0), Some(9.0)).get("obj").and_then(|obj| obj.get("episode_label"))),
            "S2E1"
        );
        assert_eq!(
            text(find_episode(&seasons(), Some(9.0), Some(1.0)).get("obj").and_then(|obj| obj.get("episode_label"))),
            "S1E3"
        );
        assert_eq!(
            text(find_episode(&seasons(), None, None).get("obj").and_then(|obj| obj.get("episode_label"))),
            "S1E3"
        );
        assert!(find_episode(&json!([]), Some(1.0), Some(1.0)).is_null());
    }

    #[test]
    fn string_episode_numbers_still_resolve_the_row() {
        let list = json!([
            { "season": "5", "episodes": [
                { "episode": "3", "episode_label": "S5E3" },
                { "episode": "1", "episode_label": "S5E1" },
                { "episode": "2", "episode_label": "S5E2" }
            ] }
        ]);
        let labels: Vec<String> = flatten(&list)
            .iter()
            .map(|row| text(row.get("obj").and_then(|obj| obj.get("episode_label"))))
            .collect();
        assert_eq!(labels, vec!["S5E1", "S5E2", "S5E3"]);
        assert_eq!(
            text(find_episode(&list, Some(5.0), Some(2.0)).get("obj").and_then(|obj| obj.get("episode_label"))),
            "S5E2"
        );
    }

    #[test]
    fn hosts_are_read_and_swapped() {
        let url = "https://cdn-a.example/tv/1/master.m3u8?sig=abc";
        assert_eq!(host_of(url), "cdn-a.example");
        assert_eq!(host_of("master.m3u8"), "");
        assert_eq!(with_host(url, "cdn-b.example"), "https://cdn-b.example/tv/1/master.m3u8?sig=abc");
        assert_eq!(with_host(url, "cdn-a.example"), url);
        assert_eq!(with_host("master.m3u8", "cdn-b.example"), "master.m3u8");
    }

    #[test]
    fn domain_list_starts_with_the_url_host() {
        let playlist = json!({
            "video_domains": "https://cdn-b.example, cdn-c.example/path",
            "video_domains_reserve": "cdn-a.example, cdn-c.example"
        });
        let hosts = domain_list(&playlist, "https://cdn-a.example/x.m3u8");
        assert_eq!(hosts, vec!["cdn-a.example", "cdn-b.example", "cdn-c.example"]);
    }

    #[test]
    fn a_failed_mirror_is_skipped() {
        let hosts = vec![
            String::from("a.example"),
            String::from("b.example"),
            String::from("c.example"),
        ];
        let tried = json!(["a.example"]);
        let failed = json!(["b.example"]);
        assert_eq!(choose_domain(&hosts, &tried, &failed, ""), "c.example");
        assert_eq!(choose_domain(&hosts, &json!([]), &json!([]), "b.example"), "b.example");
        assert_eq!(choose_domain(&hosts[..1], &json!([]), &json!([]), ""), "");
        assert_eq!(next_domain(&hosts, "a.example", &json!([]), &failed), "c.example");
        assert_eq!(next_domain(&hosts, "c.example", &json!([]), &failed), "a.example");
    }

    #[test]
    fn dash_prefers_vp9_then_av1() {
        let streams = json!({ "hls": "h.m3u8", "dash_vp9": "vp9.mpd", "dash_av1": "av1.mpd" });
        assert_eq!(stream_source(&streams, "dash"), "vp9.mpd");
        assert_eq!(stream_source(&json!({ "dash_av1": "av1.mpd" }), "dash"), "av1.mpd");
        assert_eq!(stream_source(&streams, "hls"), "h.m3u8");
    }

    #[test]
    fn speed_slider_is_split_at_one() {
        assert_eq!(speed_to_pct(0.25), 0.0);
        assert_eq!(speed_to_pct(1.0), 50.0);
        assert_eq!(speed_to_pct(3.0), 100.0);
        assert_eq!(pct_to_speed(0.0), 0.25);
        assert_eq!(pct_to_speed(50.0), 1.0);
        assert_eq!(pct_to_speed(100.0), 3.0);
        assert_eq!(pct_to_speed(37.5), 0.75);
    }

    #[test]
    fn speed_readout_uses_a_comma_and_no_trailing_zeros() {
        assert_eq!(fmt_speed(&json!(1)), "1×");
        assert_eq!(fmt_speed(&json!(1.25)), "1,25×");
        assert_eq!(fmt_speed(&json!(0.5)), "0,5×");
        assert_eq!(fmt_speed(&json!(2)), "2×");
        assert_eq!(fmt_speed(&Value::Null), "1×");
        assert_eq!(fmt_speed(&json!(9)), "3×");
        assert_eq!(normalize_speed(&json!(1.1)), 1.0);
        assert_eq!(normalize_speed(&json!(1.15)), 1.25);
        assert_eq!(normalize_speed(&json!("")), 1.0);
    }

    #[test]
    fn scale_helpers_clamp_and_sign_the_offset() {
        assert_eq!(clamp_scale(&json!(0)), 100.0);
        assert_eq!(clamp_scale(&json!(30)), 50.0);
        assert_eq!(clamp_scale(&json!(1000)), 200.0);
        assert_eq!(scale_offset(&json!(150)), 50.0);
        assert_eq!(clamp_offset(&json!(400)), 100.0);
        assert_eq!(fmt_offset(15.0), "+15%");
        assert_eq!(fmt_offset(-15.0), "−15%");
        assert_eq!(fmt_offset(0.0), "0%");
        let fit = video_fit("cover", &json!(150), &json!(80));
        assert_eq!(fit.get("objectFit").and_then(Value::as_str), Some("cover"));
        assert_eq!(fit.get("transform").and_then(Value::as_str), Some("scale(1.5, 0.8)"));
        let plain = video_fit("contain", &json!(100), &json!(100));
        assert_eq!(plain.get("transform").and_then(Value::as_str), Some(""));
    }

    #[test]
    fn eq_curve_is_five_points_and_one_svg() {
        assert_eq!(eq_points(&json!([0, 0, 0, 0, 0])), "0.0,31.0 70.0,31.0 140.0,31.0 210.0,31.0 280.0,31.0");
        assert_eq!(eq_points(&json!([12, 0, 0, 0, -12])), "0.0,5.0 70.0,31.0 140.0,31.0 210.0,31.0 280.0,57.0");
        let svg = eq_curve(&json!([6, 3, 0, -3, -6]));
        assert!(svg.starts_with("<svg class=\"eq-curve\""));
        assert!(svg.contains("<polyline class=\"eq-line\""));
    }

    #[test]
    fn subtitle_style_clamps_every_control() {
        let style = subtitle_style(&json!({
            "subtitleSize": 99, "subtitleWeight": 655, "subtitleColor": "#FFD76A",
            "subtitleBg": 140, "subtitleBgColor": "nope", "subtitleSat": 40,
            "subtitlePos": "top", "subtitleWidth": 10, "subtitleLine": 9
        }));
        assert_eq!(style.get("size").and_then(Value::as_f64), Some(48.0));
        assert_eq!(style.get("weight").and_then(Value::as_f64), Some(700.0));
        assert_eq!(style.get("color").and_then(Value::as_str), Some("#ffd76a"));
        assert_eq!(style.get("bgColor").and_then(Value::as_str), Some("#080a0c"));
        assert_eq!(style.get("bg").and_then(Value::as_f64), Some(100.0));
        assert_eq!(style.get("pos").and_then(Value::as_str), Some("top"));
        assert_eq!(style.get("posPct").and_then(Value::as_f64), Some(90.0));
        assert_eq!(style.get("width").and_then(Value::as_f64), Some(35.0));
        assert_eq!(style.get("line").and_then(Value::as_f64), Some(2.0));
    }

    #[test]
    fn subtitle_paint_builds_the_css_values() {
        let style = subtitle_style(&json!({ "subtitleColor": "#ffd76a", "subtitleBg": 50, "subtitleSat": 100 }));
        let paint = subtitle_paint(&style, 1.0);
        assert_eq!(paint.get("fontSize").and_then(Value::as_str), Some("22px"));
        assert_eq!(paint.get("color").and_then(Value::as_str), Some("#ffd76a"));
        assert_eq!(paint.get("background").and_then(Value::as_str), Some("rgba(8, 10, 12, 0.50)"));
        assert_eq!(paint.get("lo").and_then(Value::as_str), Some("rgba(255, 215, 106, 0.62)"));
        assert!(paint.get("textShadow").and_then(Value::as_str).unwrap_or("").starts_with("0 1px 2px"));
        let scaled = subtitle_paint(&style, 1.5);
        assert_eq!(scaled.get("fontSize").and_then(Value::as_str), Some("33px"));
    }
}
