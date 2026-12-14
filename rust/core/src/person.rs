//! The person profile markup: cinematic hero with the portrait, the facts
//! column and the filmography shell. Fetching (catalogue person, Wikidata
//! credits) and the interactive bits (bio expand, filmography filters) stay in
//! the renderer; everything here is a pure template over the data it is given.

use serde_json::Value;

use crate::format::plural;
use crate::pages::{icon, poster};
use crate::panel::{esc, text};

const MONTHS: [&str; 12] = [
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
];

fn parse_date(value: &str) -> Option<(i64, usize, usize)> {
    let mut parts = value.split('-');
    let year = parts.next()?.parse::<i64>().ok()?;
    let month = parts.next()?.parse::<usize>().ok()?;
    let day = parts.next()?.parse::<usize>().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some((year, month, day))
}

/// `"1983-04-04"` → `"4 апреля 1983"`. Anything that is not an ISO date is
/// passed through as it came from the API.
pub fn ru_date(value: &str) -> String {
    match parse_date(value.trim()) {
        Some((year, month, day)) => format!("{day} {} {year}", MONTHS[month - 1]),
        None => value.trim().to_string(),
    }
}

/// Whole years lived between two ISO dates; `None` when either is unusable.
pub fn age_at(birthday: &str, today: &str) -> Option<i64> {
    let (birth_year, birth_month, birth_day) = parse_date(birthday.trim())?;
    let (now_year, now_month, now_day) = parse_date(today.trim())?;
    let mut age = now_year - birth_year;
    if (now_month, now_day) < (birth_month, birth_day) {
        age -= 1;
    }
    (0..130).contains(&age).then_some(age)
}

pub fn years_word(n: i64) -> &'static str {
    plural(n as f64, "год", "года", "лет")
}

/// TMDB department codes → the words the profile shows.
pub fn role_labels(roles: &[String]) -> Vec<String> {
    roles
        .iter()
        .filter_map(|role| {
            let label = match role.trim() {
                "actor" => "актёр",
                "director" => "режиссёр",
                "writer" => "сценарист",
                "production" => "продюсер",
                "crew" => "съёмочная группа",
                "sound" => "звук",
                "camera" => "оператор",
                "art" => "художник",
                "costume" => "костюмы",
                "editing" => "монтаж",
                "visual effects" => "визуальные эффекты",
                other if !other.is_empty() => other,
                _ => return None,
            };
            Some(label.to_string())
        })
        .collect()
}

fn age_line(birthday: &str, today: &str) -> String {
    let Some(age) = age_at(birthday, today) else {
        return String::new();
    };
    format!("{age} {}", years_word(age))
}

pub fn person_page(input: &Value) -> String {
    let name = text(input.get("name"));
    let photo = text(input.get("photo"));
    let birthday = text(input.get("birthday"));
    let deathday = text(input.get("deathday"));
    let place = text(input.get("place_of_birth"));
    let today = text(input.get("today"));
    let imdb = text(input.get("imdb"));
    let tmdb = text(input.get("tmdb"));
    let total = input.get("total").map(|value| text(Some(value))).unwrap_or_default();
    let total_num = input
        .get("total")
        .map(crate::js_number_or_zero)
        .unwrap_or(0.0);
    let bio = text(input.get("bio"));
    let roles: Vec<String> = input
        .get("roles")
        .and_then(Value::as_array)
        .map(|list| list.iter().map(|value| text(Some(value))).collect())
        .unwrap_or_default();
    let role_words = role_labels(&roles);

    let birth_text = ru_date(&birthday);
    let death_text = ru_date(&deathday);
    /* A deceased person is described by the age they reached, not by the age
       they would have today. */
    let age = if birthday.is_empty() {
        String::new()
    } else if deathday.trim().is_empty() {
        age_line(&birthday, &today)
    } else {
        age_line(&birthday, &deathday)
    };

    /* ----- hero ------------------------------------------------------- */
    let backdrop = if photo.is_empty() {
        String::new()
    } else {
        format!(
            "<div class=\"person-hero-bg\" style=\"background-image:url('{}')\"></div>",
            esc(&photo)
        )
    };

    /* The works count is a stat tile and an aside row; the kicker only names
       what the person does. */
    let kicker = role_words.join(", ");

    let mut facts = String::new();
    if !birth_text.is_empty() {
        facts.push_str(&format!(
            "<span class=\"person-fact\">{icon}<span>{date}{age}</span></span>",
            icon = icon("user", "xs"),
            date = esc(&birth_text),
            age = if age.is_empty() {
                String::new()
            } else {
                format!("<span class=\"person-fact-dim\"> · {}</span>", esc(&age))
            }
        ));
    }
    if !death_text.is_empty() {
        facts.push_str(&format!(
            "<span class=\"person-fact\">{icon}<span>† {date}</span></span>",
            icon = icon("user", "xs"),
            date = esc(&death_text)
        ));
    }
    if !place.is_empty() {
        facts.push_str(&format!(
            "<span class=\"person-fact\">{icon}<span>{place}</span></span>",
            icon = icon("pin", "xs"),
            place = esc(&place)
        ));
    }

    let mut actions = String::new();
    actions.push_str(&format!(
        "<button class=\"btn primary\" data-action=\"scroll-to\" data-target=\"person-filmography\">\
{film}Фильмография</button>",
        film = icon("film", "sm")
    ));
    if !imdb.is_empty() {
        actions.push_str(&format!(
            "<button class=\"btn ghost\" data-action=\"external\" data-href=\"https://www.imdb.com/name/{id}/\">\
IMDb {external}</button>",
            id = esc(imdb.trim()),
            external = icon("external", "sm")
        ));
    }
    if !tmdb.is_empty() {
        actions.push_str(&format!(
            "<button class=\"btn ghost\" data-action=\"external\" data-href=\"https://www.themoviedb.org/person/{id}\">\
TMDB {external}</button>",
            id = esc(tmdb.trim()),
            external = icon("external", "sm")
        ));
    }

    let long_bio = bio.chars().count() > 360;
    let bio_block = if bio.is_empty() {
        "<div class=\"person-bio-head\">Биография</div>\
<p class=\"person-bio is-empty\">Биография пока не заполнена.</p>"
            .to_string()
    } else {
        format!(
            "<div class=\"person-bio-head\">Биография</div>\
<p class=\"person-bio{clamped}\" id=\"person-bio\">{bio}</p>{toggle}",
            clamped = if long_bio { " is-clamped" } else { "" },
            bio = esc(&bio),
            toggle = if long_bio {
                "<button class=\"person-bio-toggle\" data-action=\"bio-toggle\" aria-expanded=\"false\">\
<span>Читать полностью</span>{chevron}</button>"
                    .replace("{chevron}", &icon("chevron-down", "xs"))
            } else {
                String::new()
            }
        )
    };

    /* ----- aside ------------------------------------------------------ */
    let mut kv = String::new();
    let mut row = |key: &str, value: String| {
        if value.is_empty() {
            return;
        }
        kv.push_str(&format!(
            "<div class=\"person-kv-row\"><dt>{key}</dt><dd>{value}</dd></div>"
        ));
    };
    row(
        "Дата рождения",
        if birth_text.is_empty() {
            String::new()
        } else {
            esc(&birth_text)
        },
    );
    row("Возраст", esc(&age));
    row(
        "Дата смерти",
        if death_text.is_empty() {
            String::new()
        } else {
            esc(&death_text)
        },
    );
    row("Место рождения", esc(&place));
    row("Карьера", esc(&role_words.join(", ")));
    row(
        "В базе",
        if total_num > 0.0 {
            format!(
                "{total} {}",
                plural(total_num, "работа", "работы", "работ")
            )
        } else {
            String::new()
        },
    );
    drop(row);

    let side = format!(
        "<aside class=\"person-aside\">\
<div class=\"person-card\"><div class=\"person-card-title\">О персоне</div>\
<dl class=\"person-kv\">{kv}</dl></div>\
<div class=\"person-card person-stats\">\
<div class=\"person-stat\"><b data-person-stat=\"works\">{total}</b><span>{works_word}</span></div>\
<div class=\"person-stat\"><b data-person-stat=\"films\">—</b><span>фильмов</span></div>\
<div class=\"person-stat\"><b data-person-stat=\"series\">—</b><span>сериалов</span></div>\
<div class=\"person-stat\"><b data-person-stat=\"years\">—</b><span>годы в кино</span></div>\
</div></aside>",
        kv = kv,
        total = if total_num > 0.0 {
            esc(&total)
        } else {
            String::from("—")
        },
        works_word = if total_num > 0.0 {
            plural(total_num, "работа", "работы", "работ")
        } else {
            "работ"
        }
    );

    let skeleton = "<div class=\"skeleton person-skeleton\" style=\"aspect-ratio:2/3;border-radius:12px\"></div>"
        .repeat(8);

    format!(
        "<div class=\"page person-page\">\
<section class=\"person-hero\">{backdrop}<div class=\"person-hero-shade\"></div>\
<div class=\"person-hero-inner\">\
<div class=\"person-portrait-wrap\">{portrait}</div>\
<div class=\"person-head\">\
<div class=\"person-kicker\">{kicker}</div>\
<h1 class=\"person-name\">{name}</h1>\
<div class=\"person-facts\">{facts}</div>\
<div class=\"person-actions\">{actions}</div>\
{bio_block}</div></div></section>\
<div class=\"person-body\"><main class=\"person-main\">\
<div class=\"person-best\" id=\"person-best\" hidden></div>\
<section class=\"row-block person-projects\" id=\"person-filmography\">\
<div class=\"section-head person-projects-head\"><div>\
<div class=\"section-title\">Фильмография</div>\
<div class=\"page-sub\" id=\"person-projects-sub\">Собираем проекты…</div></div>\
<div class=\"chips person-filter\" id=\"person-filter\" hidden></div></div>\
<div class=\"grid person-grid\" id=\"person-projects\">{skeleton}</div>\
</section></main>{side}</div></div>",
        backdrop = backdrop,
        portrait = poster(&photo, &name, "person-portrait"),
        kicker = esc(&kicker),
        name = esc(&name),
        facts = facts,
        actions = actions,
        bio_block = bio_block,
        skeleton = skeleton,
        side = side
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dates_read_in_russian() {
        assert_eq!(ru_date("1983-04-04"), "4 апреля 1983");
        assert_eq!(ru_date("1960-11-24"), "24 ноября 1960");
        assert_eq!(ru_date(""), "");
        assert_eq!(ru_date("4 апреля"), "4 апреля");
        assert_eq!(ru_date("1983-13-04"), "1983-13-04");
    }

    #[test]
    fn age_counts_full_years() {
        assert_eq!(age_at("1983-04-04", "2026-12-14"), Some(43));
        assert_eq!(age_at("1983-12-31", "2026-12-14"), Some(42));
        assert_eq!(age_at("1983-04-04", "1983-04-04"), Some(0));
        assert_eq!(age_at("", "2026-12-14"), None);
        assert_eq!(age_at("1983-04-04", "abc"), None);
        assert_eq!(years_word(43), "года");
    }

    #[test]
    fn roles_become_words() {
        assert_eq!(
            role_labels(&["actor".into(), "director".into()]),
            vec!["актёр", "режиссёр"]
        );
        assert!(role_labels(&[]).is_empty());
        assert_eq!(role_labels(&["stunts".into()]), vec!["stunts"]);
    }

    #[test]
    fn profile_carries_the_hero_the_facts_and_the_grid() {
        let html = person_page(&json!({
            "name": "Аманда Ригетти",
            "photo": "https://img.example/amanda.jpg",
            "birthday": "1983-04-04",
            "place_of_birth": "St. George, Utah, USA",
            "roles": ["actor"],
            "total": 36,
            "bio": "Amanda Righetti (born April 4, 1983) is an American actress.",
            "imdb": "nm0726525",
            "tmdb": "57166",
            "today": "2026-12-14"
        }));
        assert!(html.contains("Аманда Ригетти"));
        assert!(html.contains("4 апреля 1983"));
        assert!(html.contains("43 года"));
        assert!(html.contains("St. George, Utah, USA"));
        assert!(html.contains("https://www.imdb.com/name/nm0726525/"));
        assert!(html.contains("https://www.themoviedb.org/person/57166"));
        assert!(html.contains("background-image:url('https://img.example/amanda.jpg')"));
        assert!(html.contains("id=\"person-projects\""));
        assert!(html.contains("id=\"person-filmography\""));
        assert!(html.contains("class=\"btn primary\" data-action=\"scroll-to\" data-target=\"person-filmography\""));
        assert!(html.contains("36 работ"));
        assert!(!html.contains("person-bio-toggle"), "short bio stays open");
    }

    #[test]
    fn long_bio_gets_the_expand_toggle() {
        let html = person_page(&json!({
            "name": "Кто-то",
            "bio": "Слово ".repeat(80),
            "birthday": "1983-04-04",
            "today": "2026-12-14"
        }));
        assert!(html.contains("is-clamped"));
        assert!(html.contains("data-action=\"bio-toggle\""));
    }

    #[test]
    fn empty_profile_has_placeholders_not_blank_cards() {
        let html = person_page(&json!({ "name": "Без данных" }));
        assert!(html.contains("Биография пока не заполнена."));
        assert!(html.contains("person-portrait"));
        assert!(!html.contains("data-action=\"external\""));
        assert!(!html.contains("person-hero-bg"));
    }
}
