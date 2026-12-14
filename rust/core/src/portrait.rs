//! Portrait selection, ported from `portrait.js`.
//!
//! The main process keeps everything that touches the network, the filesystem
//! and Electron's `nativeImage`: downloading the JPEG, reading its caption,
//! the pico face cascade, and the final crop. This module owns the decisions
//! that used to sit between those steps — which candidate is the same person,
//! where the head is inside the frame, and how to frame a 3:4 card.
//!
//! Pixel buffers arrive as Electron's `toBitmap()` layout, i.e. **BGRA**, one
//! byte per channel, so index `p` is blue, `p+1` green, `p+2` red — the same
//! offsets `portrait.js` used.
//!
//! The pico cascade is *not* ported (it is a 240 KB Viola-Jones model driven
//! by JS). `find_head` takes its best detection as an optional rectangle: when
//! present the analysis is identical to the `engine: "pico"` branch, otherwise
//! the skin/edge fallback runs exactly as before.

use serde_json::{json, Value};

use crate::num;

fn clamp(value: f64, min: f64, max: f64) -> f64 {
    value.max(min).min(max)
}

/* ------------------------------------------------------------- captions */

const MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

/// Position of a month name at or after `from`, case-insensitively. JS tries
/// the twelve alternatives in order at every position, which is what this
/// loop does too.
fn month_at(bytes: &[u8], from: usize) -> Option<usize> {
    (from..bytes.len()).find(|index| {
        let index = *index;
        MONTHS.iter().any(|month| {
            let name = month.as_bytes();
            bytes.len() >= index + name.len()
                && bytes[index..index + name.len()]
                    .iter()
                    .zip(name.iter())
                    .all(|(a, b)| a.to_ascii_lowercase() == *b)
        })
    })
}

fn skip_ws(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && (bytes[index] as char).is_whitespace() {
        index += 1;
    }
    index
}

fn digits(bytes: &[u8], index: usize, max: usize) -> usize {
    let mut count = 0;
    while count < max && index + count < bytes.len() && bytes[index + count].is_ascii_digit() {
        count += 1;
    }
    count
}

/// `(?:19|20)\d{2}` at `index`.
fn year_at(bytes: &[u8], index: usize) -> Option<i64> {
    if index + 4 > bytes.len() {
        return None;
    }
    let head: String = bytes[index..index + 2].iter().map(|b| *b as char).collect();
    if head != "19" && head != "20" {
        return None;
    }
    if !bytes[index + 2..index + 4].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let text: String = bytes[index..index + 4].iter().map(|b| *b as char).collect();
    text.parse().ok()
}

/// `yearFromCaption` (`portrait.js:100`): the shoot date first, the copyright
/// year only as a fallback.
pub fn year_from_caption(text: &str) -> i64 {
    let bytes = text.as_bytes();
    let mut search = 0;
    while let Some(at) = month_at(bytes, search) {
        let month_len = MONTHS
            .iter()
            .filter(|month| {
                let name = month.as_bytes();
                bytes.len() >= at + name.len()
                    && bytes[at..at + name.len()]
                        .iter()
                        .zip(name.iter())
                        .all(|(a, b)| a.to_ascii_lowercase() == *b)
            })
            .map(|month| month.len())
            .max()
            .unwrap_or(0);
        let cursor = skip_ws(bytes, at + month_len);
        let day = digits(bytes, cursor, 2);
        /* `\d{1,2}` is greedy but backtracks when the separator is missing. */
        for take in (1..=day).rev() {
            let after_day = cursor + take;
            /* `(?:month)\s+\d{1,2},\s*(year)` */
            let probe = skip_ws(bytes, after_day);
            if probe < bytes.len() && bytes[probe] == b',' {
                if let Some(year) = year_at(bytes, skip_ws(bytes, probe + 1)) {
                    return year;
                }
            }
            /* `(?:month)\s+\d{1,2}\s+(year)` */
            if after_day < bytes.len() && (bytes[after_day] as char).is_whitespace() {
                if let Some(year) = year_at(bytes, skip_ws(bytes, after_day)) {
                    return year;
                }
            }
        }
        search = at + 1;
    }
    caption_year_from_text(text)
}

/// `\(((?:19|20)\d{2})\)` first, then `\bin\s+((?:19|20)\d{2})\b`.
pub fn caption_year_from_text(text: &str) -> i64 {
    let bytes = text.as_bytes();
    for index in 0..bytes.len() {
        if bytes[index] == b'(' {
            if let Some(year) = year_at(bytes, index + 1) {
                if index + 5 < bytes.len() && bytes[index + 5] == b')' {
                    return year;
                }
            }
        }
    }
    for index in 0..bytes.len().saturating_sub(1) {
        let word_ok = (bytes[index] == b'i' || bytes[index] == b'I')
            && (bytes[index + 1] == b'n' || bytes[index + 1] == b'N')
            && (index == 0 || !bytes[index - 1].is_ascii_alphabetic());
        if !word_ok {
            continue;
        }
        let probe = skip_ws(bytes, index + 2);
        if probe == index + 2 {
            continue;
        }
        if let Some(year) = year_at(bytes, probe) {
            if probe + 4 >= bytes.len() || !bytes[probe + 4].is_ascii_digit() {
                return year;
            }
        }
    }
    0
}

/// `yearOfSlug` (`portrait.js:438`): the year inside a Getty/IMDb URL, with a
/// non-digit boundary on both sides.
pub fn year_of_slug(url: &str) -> i64 {
    let bytes = url.as_bytes();
    for index in 0..bytes.len() {
        if index > 0 && bytes[index - 1].is_ascii_digit() {
            continue;
        }
        if let Some(year) = year_at(bytes, index) {
            let after = index + 4;
            if after >= bytes.len() || !bytes[after].is_ascii_digit() {
                return year;
            }
        }
    }
    0
}

/// `fold` (`portrait.js:114`): `NFD`, drop combining marks, lower case. The
/// crate uses a small decomposition table instead of a Unicode database so the
/// wasm build stays small; the letters that appear in cast captions are the
/// Latin-1 / Latin-Extended-A ranges.
pub fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        let base = match ch {
            'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' | 'Ā' | 'Ă' | 'Ą' => 'a',
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
            'Ç' | 'Ć' | 'Ĉ' | 'Ċ' | 'Č' => 'c',
            'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => 'c',
            'Ď' | 'Đ' => 'd',
            'ď' | 'đ' => 'd',
            'È' | 'É' | 'Ê' | 'Ë' | 'Ē' | 'Ĕ' | 'Ė' | 'Ę' | 'Ě' => 'e',
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => 'e',
            'Ĝ' | 'Ğ' | 'Ġ' | 'Ģ' => 'g',
            'ĝ' | 'ğ' | 'ġ' | 'ģ' => 'g',
            'Ĥ' | 'Ħ' => 'h',
            'ĥ' | 'ħ' => 'h',
            'Ì' | 'Í' | 'Î' | 'Ï' | 'Ĩ' | 'Ī' | 'Ĭ' | 'Į' | 'İ' => 'i',
            'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => 'i',
            'Ĵ' => 'j',
            'ĵ' => 'j',
            'Ķ' => 'k',
            'ķ' => 'k',
            'Ĺ' | 'Ļ' | 'Ľ' | 'Ŀ' | 'Ł' => 'l',
            'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => 'l',
            'Ñ' | 'Ń' | 'Ņ' | 'Ň' => 'n',
            'ñ' | 'ń' | 'ņ' | 'ň' => 'n',
            'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' | 'Ø' | 'Ō' | 'Ŏ' | 'Ő' => 'o',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => 'o',
            'Ŕ' | 'Ŗ' | 'Ř' => 'r',
            'ŕ' | 'ŗ' | 'ř' => 'r',
            'Ś' | 'Ŝ' | 'Ş' | 'Š' => 's',
            'ś' | 'ŝ' | 'ş' | 'š' => 's',
            'Ţ' | 'Ť' | 'Ŧ' => 't',
            'ţ' | 'ť' | 'ŧ' => 't',
            'Ù' | 'Ú' | 'Û' | 'Ü' | 'Ũ' | 'Ū' | 'Ŭ' | 'Ů' | 'Ű' | 'Ų' => 'u',
            'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => 'u',
            'Ŵ' => 'w',
            'ŵ' => 'w',
            'Ý' | 'Ŷ' | 'Ÿ' => 'y',
            'ý' | 'ÿ' | 'ŷ' => 'y',
            'Ź' | 'Ż' | 'Ž' => 'z',
            'ź' | 'ż' | 'ž' => 'z',
            other => other,
        };
        for lower in base.to_lowercase() {
            out.push(lower);
        }
    }
    out
}

/// `captionNamesPerson` (`portrait.js:121`): every distinctive word of the
/// person's name must appear in the caption, because a stock search for
/// «Halbert Hernandez 2014» happily returns two other people.
pub fn caption_names_person(text: &str, person: &str) -> bool {
    let words: Vec<String> = fold(person)
        .split(|ch: char| !ch.is_alphabetic())
        .filter(|word| word.chars().count() > 1)
        .map(str::to_string)
        .collect();
    if words.is_empty() {
        return false;
    }
    let wanted: Vec<&String> = words.iter().filter(|word| word.chars().count() >= 3).collect();
    let check: Vec<&String> = if wanted.is_empty() {
        words.iter().collect()
    } else {
        wanted
    };
    let haystack = fold(text);
    check.iter().all(|word| haystack.contains(word.as_str()))
}

/* ----------------------------------------------------------------- head */

/// `skin` (`portrait.js:179`): YCbCr gate plus the red-dominance check.
pub fn skin(r: u8, g: u8, b: u8) -> bool {
    let (r, g, b) = (r as f64, g as f64, b as f64);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    if r < 70.0 || g < 30.0 || b < 15.0 {
        return false;
    }
    if max - min < 12.0 {
        return false;
    }
    if !(r > g && r > b) {
        return false;
    }
    if r - g < 10.0 {
        return false;
    }
    let cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    let cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    (72.0..=133.0).contains(&cb) && (128.0..=180.0).contains(&cr)
}

/// `skinDensity` (`portrait.js:340`): share of skin pixels in the top 30%.
pub fn skin_density(bgra: &[u8], width: usize, height: usize) -> f64 {
    if width == 0 || height == 0 || bgra.len() < width * height * 4 {
        return 0.0;
    }
    let rows = (height as f64 * 0.3) as usize;
    let mut skin_top: usize = 0;
    let mut total_top: usize = 0;
    for y in 0..rows.min(height) {
        for x in 0..width {
            let p = (y * width + x) * 4;
            if skin(bgra[p + 2], bgra[p + 1], bgra[p]) {
                skin_top += 1;
            }
            total_top += 1;
        }
    }
    if total_top == 0 {
        0.0
    } else {
        skin_top as f64 / total_top as f64
    }
}

/// `findHead` (`portrait.js:193`), minus Electron's `nativeImage`.
///
/// `pico` is the cascade's best detection (`{x,y,w,h}` in these pixels) or
/// `null`; the fallback path below is the skin/edge analysis.
pub fn find_head(bgra: &[u8], width: usize, height: usize, pico: Option<&Value>) -> Value {
    let (w, h) = (width, height);
    let neutral = || {
        json!({
            "W": w, "H": h, "face": Value::Null, "head": Value::Null,
            "density": 0.0, "engine": "none"
        })
    };
    if w == 0 || h == 0 || bgra.len() < w * h * 4 {
        return neutral();
    }

    if let Some(rect) = pico {
        if rect.is_object() {
            return json!({
                "W": w, "H": h,
                "face": rect,
                "head": rect,
                "density": skin_density(bgra, w, h),
                "engine": "pico"
            });
        }
    }

    let mut gray = vec![0f32; w * h];
    for i in 0..w * h {
        let p = i * 4;
        gray[i] = 0.299 * bgra[p + 2] as f32 + 0.587 * bgra[p + 1] as f32 + 0.114 * bgra[p] as f32;
    }

    let mut edges = vec![0f32; w * h];
    for y in 1..h.saturating_sub(1) {
        for x in 1..w.saturating_sub(1) {
            let i = y * w + x;
            let gx = -gray[i - w - 1] - 2.0 * gray[i - 1] - gray[i + w - 1]
                + gray[i - w + 1]
                + 2.0 * gray[i + 1]
                + gray[i + w + 1];
            let gy = -gray[i - w - 1] - 2.0 * gray[i - w] - gray[i - w + 1]
                + gray[i + w - 1]
                + 2.0 * gray[i + w]
                + gray[i + w + 1];
            edges[i] = gx.abs() + gy.abs();
        }
    }

    let mut mask = vec![0u8; w * h];
    let upper = (h as f64 * 0.58) as usize;
    for y in 0..upper.min(h) {
        for x in 0..w {
            let i = y * w + x;
            let p = i * 4;
            if edges[i] < 22.0 {
                continue;
            }
            if !skin(bgra[p + 2], bgra[p + 1], bgra[p]) {
                continue;
            }
            mask[i] = 1;
        }
    }

    let mut seen = vec![0u8; w * h];
    let mut comps: Vec<(usize, usize, usize, usize, f64)> = Vec::new();
    for sy in 0..h {
        for sx in 0..w {
            let start = sy * w + sx;
            if mask[start] == 0 || seen[start] != 0 {
                continue;
            }
            let mut stack: Vec<usize> = vec![start];
            seen[start] = 1;
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (sx, sx, sy, sy);
            let mut score = 0f64;
            while let Some(p) = stack.pop() {
                let px = p % w;
                let py = p / w;
                score += edges[p].min(80.0) as f64;
                min_x = min_x.min(px);
                max_x = max_x.max(px);
                min_y = min_y.min(py);
                max_y = max_y.max(py);
                let neighbours = [p.wrapping_sub(1), p + 1, p.wrapping_sub(w), p + w];
                for q in neighbours {
                    if q >= w * h {
                        continue;
                    }
                    if (q % w).abs_diff(px) > 1 {
                        continue;
                    }
                    if mask[q] == 0 || seen[q] != 0 {
                        continue;
                    }
                    seen[q] = 1;
                    stack.push(q);
                }
            }
            comps.push((min_x, min_y, max_x - min_x + 1, max_y - min_y + 1, score));
        }
    }

    /* `sort((a, b) => b.score - a.score)` — descending, stable. */
    comps.sort_by(|left, right| right.4.partial_cmp(&left.4).unwrap_or(std::cmp::Ordering::Equal));

    let picked = comps.iter().find(|(x, y, cw, ch, _)| {
        let ratio = *cw as f64 / *ch as f64;
        if (*y as f64) < h as f64 * 0.05 && (*ch as f64) < h as f64 * 0.16 {
            return false;
        }
        (*cw as f64) >= w as f64 * 0.05
            && (*cw as f64) <= w as f64 * 0.65
            && (*ch as f64) >= h as f64 * 0.04
            && ratio > 0.35
            && ratio < 2.2
            && (*y as f64) < h as f64 * 0.45
            && *x + *cw <= w
    });

    let face = picked.map(|(x, y, cw, ch, score)| {
        json!({ "x": x, "y": y, "w": cw, "h": ch, "score": score })
    });

    let mut head = Value::Null;
    if let Some((px, py, pw, ph, _)) = picked {
        let (x, y, cw, ch) = (*px as f64, *py as f64, *pw as f64, *ph as f64);
        if ch <= cw * 1.6 {
            head = json!({ "x": x, "y": y, "w": cw, "h": ch });
        } else {
            let band_h = (ch * 0.22).round().max(5.0);
            let mut min_x = w as f64;
            let mut max_x = -1f64;
            let mut touches: usize = 0;
            let y_end = h.min(y as usize + band_h as usize);
            for row in (y as usize)..y_end {
                for col in (x as usize)..((x + cw) as usize).min(w) {
                    if mask[row * w + col] == 0 {
                        continue;
                    }
                    let col = col as f64;
                    if col < min_x {
                        min_x = col;
                    }
                    if col > max_x {
                        max_x = col;
                    }
                    touches += 1;
                }
            }
            if touches > 0 {
                let width = clamp(max_x - min_x + 1.0, w as f64 * 0.04, cw);
                head = json!({
                    "x": ((min_x + max_x) / 2.0 - width / 2.0).round(),
                    "y": y,
                    "w": width,
                    "h": ch.min(width * 1.45)
                });
            }
        }
    }

    json!({
        "W": w,
        "H": h,
        "face": face.unwrap_or(Value::Null),
        "head": head,
        "density": skin_density(bgra, w, h),
        "engine": if picked.is_some() { "skin" } else { "none" }
    })
}

/// `cropRect` (`portrait.js:352`): a square around the head, with the face
/// sitting ~62% down the frame.
pub fn crop_rect(width: f64, height: f64, head: Option<&Value>, density: f64) -> Value {
    let min_dim = width.min(height);
    let (side, cx, cy);
    match head {
        Some(head) if head.is_object() => {
            let head_x = num(head.get("x"));
            let head_y = num(head.get("y"));
            let head_w = num(head.get("w"));
            let head_h = num(head.get("h"));
            cx = head_x + head_w / 2.0;
            let mut size = (head_w * 2.6).max(head_h * 2.0);
            let close_up = head_w >= width * 0.3 || density > 0.5;
            if close_up {
                size = size.max(min_dim * 0.62);
            }
            side = clamp(size, min_dim * 0.18, min_dim);
            cy = head_y + head_h / 2.0 - side * 0.12;
        }
        _ => {
            side = clamp(
                min_dim * if density > 0.18 { 1.0 } else { 0.45 },
                min_dim * 0.18,
                min_dim,
            );
            cx = width / 2.0;
            cy = side / 2.0 + height * 0.04;
        }
    }
    let x = clamp(cx - side / 2.0, 0.0, width - side);
    let y = clamp(cy - side / 2.0, 0.0, height - side);
    json!({ "x": x, "y": y, "side": side })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blob(width: usize, height: usize, hole: bool) -> Vec<u8> {
        let mut bgra = vec![20u8; width * height * 4];
        let (cx, cy, r) = (width / 2, height / 4, width / 6);
        for y in 0..height {
            for x in 0..width {
                let p = (y * width + x) * 4;
                let inside = x.abs_diff(cx) < r && y.abs_diff(cy) < r && !(hole && x == cx && y == cy);
                if inside {
                    bgra[p] = 150; // blue
                    bgra[p + 1] = 170; // green
                    bgra[p + 2] = 210; // red
                }
            }
        }
        bgra
    }

    #[test]
    fn caption_year_prefers_the_shoot_date() {
        let caption = "LOS ANGELES, CA - OCTOBER 25: Simon Baker arrives on October 25, 2009 in Los Angeles. © 2014 Getty Images";
        assert_eq!(year_from_caption(caption), 2009);
        assert_eq!(year_from_caption("Photo taken October 25 2009 in LA"), 2009);
        assert_eq!(year_from_caption("Simon Baker at the 2014 ceremony"), 0);
        assert_eq!(year_from_caption("shot in 2014 in Malibu"), 2014);
        assert_eq!(year_from_caption("no year here"), 0);
    }

    #[test]
    fn caption_year_falls_back_to_the_parenthesised_year() {
        assert_eq!(caption_year_from_text("The Mentalist (2014)"), 2014);
        assert_eq!(caption_year_from_text("shot in 2008 in Malibu"), 2008);
        assert_eq!(caption_year_from_text("nothing"), 0);
        assert_eq!(year_of_slug("https://media.gettyimages.com/id/1234/photo/x.jpg"), 0);
        assert_eq!(year_of_slug("https://x/2009/photo"), 2009);
    }

    #[test]
    fn caption_must_name_the_person() {
        let person = json!("Halbert Hernandez");
        let caption = "LOS ANGELES - OCTOBER 25: Halbert Hernandez and Ana Ortiz in 2014";
        assert!(caption_names_person(caption, person.as_str().unwrap()));
        assert!(!caption_names_person("Sofia Hernandez with a friend", person.as_str().unwrap()));
        assert!(!caption_names_person("", person.as_str().unwrap()));
    }

    #[test]
    fn fold_removes_diacritics() {
        assert_eq!(fold("Penélope Cruz"), "penelope cruz");
        assert_eq!(fold("Жан-Клод Ван Дамм"), "жан-клод ван дамм");
        assert_eq!(fold("Müller"), "muller");
    }

    #[test]
    fn skin_rejects_grey_and_accepts_a_face_tone() {
        assert!(skin(210, 170, 150));
        assert!(!skin(128, 128, 128));
        assert!(!skin(40, 30, 20));
        assert!(!skin(200, 200, 240));
    }

    #[test]
    fn density_counts_the_top_band() {
        let bgra = blob(120, 160, false);
        let density = skin_density(&bgra, 120, 160);
        assert!(density > 0.1 && density < 1.0, "density {density}");
        assert_eq!(skin_density(&[], 0, 0), 0.0);
    }

    #[test]
    fn head_is_found_in_the_upper_half() {
        let bgra = blob(320, 426, false);
        let analysis = find_head(&bgra, 320, 426, None);
        assert_eq!(analysis.get("engine").and_then(Value::as_str), Some("skin"));
        let head = analysis.get("head").expect("head");
        let y = num(head.get("y"));
        assert!(y < 426.0 * 0.45, "head y {y}");
    }

    #[test]
    fn pico_short_circuits_the_analysis() {
        let bgra = blob(320, 426, false);
        let rect = json!({ "x": 90, "y": 40, "w": 100, "h": 100 });
        let analysis = find_head(&bgra, 320, 426, Some(&rect));
        assert_eq!(analysis.get("engine").and_then(Value::as_str), Some("pico"));
        assert_eq!(analysis.get("head"), Some(&rect));
    }

    #[test]
    fn crop_stays_in_bounds_and_is_square() {
        for (w, h, density) in [(320.0, 426.0, 0.3), (320.0, 180.0, 0.1), (200.0, 200.0, 0.6)] {
            let analysis = {
                let bgra = vec![20u8; (w as usize) * (h as usize) * 4];
                find_head(&bgra, w as usize, h as usize, None)
            };
            let rect = crop_rect(w, h, analysis.get("head"), density);
            let (side, x, y) = (
                num(rect.get("side")),
                num(rect.get("x")),
                num(rect.get("y")),
            );
            assert!(side > 0.0 && side <= w.min(h));
            assert!(x >= 0.0 && x + side <= w + 0.001, "x {x} side {side}");
            assert!(y >= 0.0 && y + side <= h + 0.001, "y {y} side {side}");
        }
    }

    #[test]
    fn crop_without_a_head_centres_the_top() {
        let rect = crop_rect(320.0, 180.0, None, 0.0);
        assert_eq!(num(rect.get("x")), 160.0 - num(rect.get("side")) / 2.0);
        assert_eq!(num(rect.get("side")), 180.0 * 0.45);
    }
}
