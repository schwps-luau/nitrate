//! Name and title folding, ported from `src/app.js`.
//!
//! Nothing here may use the clock, the filesystem or a locale database: the
//! same output is expected inside the Electron renderer and inside WebView2.

/// Particles that must not become the initials of a name.
/// `src/app.js` keeps the Russian and the Latin lists in one regex.
const PARTICLES: [&str; 22] = [
    "де", "да", "ди", "ла", "ле", "ван", "фон", "дер", "дель", "аль", "эль", "of", "the", "de",
    "da", "di", "la", "le", "van", "von", "der", "al",
];

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_lowercase() || ch.is_ascii_digit() || ('а'..='я').contains(&ch)
}

/// `normName` parity: lower case, ё→е, drop `(...)` groups, fold every run of
/// non word characters into one space, trim.
pub fn norm_name(value: &str) -> String {
    let lowered: String = value
        .to_lowercase()
        .chars()
        .map(|ch| if ch == 'ё' { 'е' } else { ch })
        .collect();

    /* JS uses `replace(/\([^)]*\)/g, ' ')`: only a balanced group disappears,
       a stray parenthesis is just another separator. */
    let mut without_groups = String::with_capacity(lowered.len());
    let chars: Vec<char> = lowered.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '(' {
            if let Some(close) = chars[index + 1..].iter().position(|ch| *ch == ')') {
                without_groups.push(' ');
                index += close + 2;
                continue;
            }
        }
        without_groups.push(chars[index]);
        index += 1;
    }

    let mut out = String::with_capacity(without_groups.len());
    let mut pending_space = false;
    for ch in without_groups.chars() {
        if is_word_char(ch) {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(ch);
        } else {
            pending_space = true;
        }
    }
    out
}

/// `personInitials` parity: skip particles, take the first letter of the first
/// two remaining words, `?` when the name has nothing usable.
pub fn person_initials(name: &str) -> String {
    let mut out = String::new();
    for word in name.split_whitespace() {
        let lower = word.to_lowercase();
        if PARTICLES.contains(&lower.as_str()) {
            continue;
        }
        if let Some(ch) = word.chars().next() {
            out.extend(ch.to_uppercase());
        }
        if out.chars().count() >= 2 {
            break;
        }
    }
    if out.is_empty() {
        "?".to_string()
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initials_skip_particles() {
        assert_eq!(person_initials("Джон де Ланси"), "ДЛ");
        assert_eq!(person_initials("Simon van der Berg"), "SB");
        assert_eq!(person_initials("Менталист"), "М");
        assert_eq!(person_initials("the Mentalist"), "M");
        assert_eq!(person_initials(""), "?");
        assert_eq!(person_initials("   "), "?");
    }

    #[test]
    fn initials_skip_the_particle_but_keep_the_next_word() {
        /* JS: ["Жан-Клод", "Ван", "Дамм"] → particles filtered → Ж + Д */
        assert_eq!(person_initials("Жан-Клод Ван Дамм"), "ЖД");
    }

    #[test]
    fn norm_folds_case_yo_and_punctuation() {
        assert_eq!(norm_name("Менталист"), "менталист");
        assert_eq!(norm_name("  The   Mentalist  "), "the mentalist");
        assert_eq!(norm_name("Джанго освобождённый"), "джанго освобожденный");
        assert_eq!(
            norm_name("Операция «Ы» и другие приключения Шурика"),
            "операция ы и другие приключения шурика"
        );
    }

    #[test]
    fn norm_drops_parenthesised_groups() {
        assert_eq!(norm_name("Менталист (The Mentalist)"), "менталист");
        assert_eq!(norm_name("Фильм (2019)"), "фильм");
        /* an unbalanced parenthesis is only a separator */
        assert_eq!(norm_name("Фильм (режиссёрская"), "фильм режиссерская");
    }

    #[test]
    fn norm_keeps_english_words_separate() {
        assert_eq!(norm_name("The Mentalist"), "the mentalist");
        assert_eq!(norm_name("S.W.A.T."), "s w a t");
    }
}
