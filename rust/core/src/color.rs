//! Colour maths shared by the interface theme and the subtitle layer.
//!
//! `hexToRgb`, `hexToRgba`, `hexToHsl`, `hslToHex`, `hexToHsv`, `hsvToHex`,
//! `tintColor` and `colorWithAlpha` used to live in **both** `src/app.js` and
//! `src/player.js` with identical bodies; `applyThemeColor` derived the whole
//! custom theme palette from them. This module is the single copy.

/// `^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$` — the only shape every
/// helper accepts.
pub fn parse_hex(hex: &str) -> Option<(u8, u8, u8)> {
    let text = hex.trim();
    let digits = text.strip_prefix('#').unwrap_or(text);
    if digits.len() != 6 || !digits.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return None;
    }
    let channel = |from: usize| u8::from_str_radix(&digits[from..from + 2], 16).ok();
    Some((channel(0)?, channel(2)?, channel(4)?))
}

fn hex_of(rgb: [f64; 3]) -> String {
    let mut out = String::from("#");
    for value in rgb {
        out.push_str(&format!("{:02x}", (value * 255.0).round().clamp(0.0, 255.0) as u8));
    }
    out
}

/// `hexToHsl`: `[hue 0..360, saturation %, lightness %]`.
pub fn hex_to_hsl(hex: &str) -> Option<[f64; 3]> {
    let (r, g, b) = parse_hex(hex)?;
    let (r, g, b) = (r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    let mut h = 0.0;
    let mut s = 0.0;
    if max != min {
        let d = max - min;
        s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
        if max == r {
            h = (g - b) / d + if g < b { 6.0 } else { 0.0 };
        } else if max == g {
            h = (b - r) / d + 2.0;
        } else {
            h = (r - g) / d + 4.0;
        }
        h /= 6.0;
    }
    Some([h * 360.0, s * 100.0, l * 100.0])
}

/// `hslToHex`.
pub fn hsl_to_hex(h: f64, s: f64, l: f64) -> String {
    let h = (((h % 360.0) + 360.0) % 360.0) / 360.0;
    let s = s.clamp(0.0, 100.0) / 100.0;
    let l = l.clamp(0.0, 100.0) / 100.0;
    if s == 0.0 {
        return hex_of([l, l, l]);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let hue = |mut t: f64| {
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    hex_of([hue(h + 1.0 / 3.0), hue(h), hue(h - 1.0 / 3.0)])
}

/// `hexToHsv`: `[hue 0..360, saturation 0..1, value 0..1]`.
pub fn hex_to_hsv(hex: &str) -> [f64; 3] {
    let Some((r, g, b)) = parse_hex(hex) else {
        return [0.0, 0.0, 1.0];
    };
    let (r, g, b) = (r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let d = max - min;
    let mut h = 0.0;
    if d != 0.0 {
        if max == r {
            h = (g - b) / d + if g < b { 6.0 } else { 0.0 };
        } else if max == g {
            h = (b - r) / d + 2.0;
        } else {
            h = (r - g) / d + 4.0;
        }
        h *= 60.0;
    }
    let s = if max != 0.0 { d / max } else { 0.0 };
    [h, s, max]
}

/// `hsvToHex`.
pub fn hsv_to_hex(h: f64, s: f64, v: f64) -> String {
    let c = v * s;
    let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
    let m = v - c;
    let (r, g, b) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    hex_of([r + m, g + m, b + m])
}

/// `hexToRgb`: the `"r, g, b"` fragment `rgba(...)` needs.
pub fn rgb_triplet(hex: &str) -> String {
    match parse_hex(hex) {
        Some((r, g, b)) => format!("{r}, {g}, {b}"),
        None => String::from("8, 10, 12"),
    }
}

/// `hexToRgba`.
pub fn rgba(hex: &str, alpha: &str) -> String {
    match parse_hex(hex) {
        Some((r, g, b)) => format!("rgba({r}, {g}, {b}, {alpha})"),
        None => format!("rgba(255,255,255,{alpha})"),
    }
}

/// `tintColor`: the saturation slider scales the colour's own saturation,
/// keeping hue and lightness.
pub fn tint(hex: &str, saturation: f64) -> String {
    if saturation == 0.0 || saturation == 100.0 {
        return hex.to_string();
    }
    let Some(hsl) = hex_to_hsl(hex) else {
        return hex.to_string();
    };
    let s = (hsl[1] * saturation / 100.0).clamp(0.0, 100.0);
    format!("hsl({:.0}, {s:.0}%, {:.0}%)", hsl[0], hsl[2])
}

/// `colorWithAlpha`: same tint, expressed as `hsla` so the alpha survives.
pub fn with_alpha(hex: &str, saturation: f64, alpha: &str) -> String {
    if saturation == 0.0 || saturation == 100.0 {
        return rgba(hex, alpha);
    }
    let Some(hsl) = hex_to_hsl(hex) else {
        return rgba(hex, alpha);
    };
    let s = (hsl[1] * saturation / 100.0).clamp(0.0, 100.0);
    format!("hsla({:.0}, {s:.0}%, {:.0}%, {alpha})", hsl[0], hsl[2])
}

/// `applyThemeColor` without the DOM: the picked colour sets the hue and the
/// app keeps its own dark contrast ramp. Values are CSS colour strings in the
/// order the stylesheet expects them.
pub fn theme_palette(hex: &str, depth_percent: f64) -> Vec<(&'static str, String)> {
    let Some(hsl) = hex_to_hsl(hex) else {
        return Vec::new();
    };
    let depth = depth_percent.clamp(0.0, 200.0);
    let depth = if (60.0..=160.0).contains(&depth) { depth } else if depth < 60.0 { 60.0 } else { 160.0 } / 100.0;
    let h = hsl[0].round();
    let sat = (hsl[1] * 0.34).clamp(6.0, 26.0);
    let hsl_str = |s: f64, l: f64| format!("hsl({h:.0}, {s:.1}%, {:.1}%)", l * depth);
    vec![
        ("--bg", hsl_str(sat * 0.55, 4.2)),
        ("--bg-deep", hsl_str(sat * 0.55, 2.8)),
        ("--surface", hsl_str(sat * 0.8, 6.6)),
        ("--surface-2", hsl_str(sat, 8.8)),
        ("--surface-3", hsl_str(sat, 12.2)),
        ("--line", format!("hsla({h:.0}, {sat:.0}%, 92%, .07)")),
        ("--line-2", format!("hsla({h:.0}, {sat:.0}%, 92%, .14)")),
        ("--text", hsl_str((sat * 0.3).min(10.0), 95.0)),
        ("--text-2", hsl_str((sat * 0.36).min(12.0), 66.0)),
        ("--text-3", hsl_str((sat * 0.36).min(12.0), 47.0)),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips_through_hsl() {
        for hex in ["#39404c", "#ffd76a", "#ffffff", "#000000", "#b9f6ca"] {
            let [h, s, l] = hex_to_hsl(hex).expect("hsl");
            assert_eq!(hsl_to_hex(h, s, l), hex, "round trip {hex}");
        }
    }

    #[test]
    fn parse_rejects_shapes_the_old_regex_rejected() {
        assert!(parse_hex("#39404c").is_some());
        assert!(parse_hex("39404c").is_some());
        assert!(parse_hex("#39404").is_none());
        assert!(parse_hex("#gggggg").is_none());
        assert!(parse_hex("").is_none());
    }

    #[test]
    fn hsv_round_trips_through_hex() {
        let [h, s, v] = hex_to_hsv("#a7e8ff");
        assert_eq!(hsv_to_hex(h, s, v), "#a7e8ff");
        assert_eq!(hex_to_hsv("nope"), [0.0, 0.0, 1.0]);
    }

    #[test]
    fn rgb_fragments_match_the_old_helpers() {
        assert_eq!(rgb_triplet("#0a0c10"), "10, 12, 16");
        assert_eq!(rgb_triplet("bad"), "8, 10, 12");
        assert_eq!(rgba("#ffffff", "0.62"), "rgba(255, 255, 255, 0.62)");
        assert_eq!(rgba("bad", "0.5"), "rgba(255,255,255,0.5)");
    }

    #[test]
    fn tint_keeps_hue_and_lightness() {
        assert_eq!(tint("#ffffff", 100.0), "#ffffff");
        assert_eq!(tint("#ffffff", 0.0), "#ffffff");
        assert_eq!(tint("#ffd76a", 40.0), "hsl(44, 40%, 71%)");
        assert_eq!(with_alpha("#ffd76a", 40.0, "0.62"), "hsla(44, 40%, 71%, 0.62)");
        assert_eq!(with_alpha("#ffd76a", 100.0, "0.62"), "rgba(255, 215, 106, 0.62)");
    }

    #[test]
    fn palette_pins_every_custom_property() {
        let palette = theme_palette("#39404c", 100.0);
        let keys: Vec<&str> = palette.iter().map(|(key, _)| *key).collect();
        assert_eq!(
            keys,
            vec![
                "--bg", "--bg-deep", "--surface", "--surface-2", "--surface-3", "--line", "--line-2",
                "--text", "--text-2", "--text-3"
            ]
        );
        assert_eq!(palette[0].1, "hsl(218, 3.3%, 4.2%)");
        assert_eq!(palette[5].1, "hsla(218, 6%, 92%, .07)");
        /* Depth is clamped into 60..160 before it scales the ramp. */
        let flat = theme_palette("#39404c", 10.0);
        assert_eq!(flat[0].1, "hsl(218, 3.3%, 2.5%)");
    }

    #[test]
    fn bad_hex_yields_no_palette() {
        assert!(theme_palette("nope", 100.0).is_empty());
    }
}
