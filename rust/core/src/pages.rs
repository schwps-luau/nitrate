//! Page markup for the Electron renderer: the card, the rows and the four
//! screens that are plain template strings in `src/app.js` (home, «Моё»,
//! settings, person).
//!
//! Each function takes the data the screen already has — settings, catalogue
//! rows, the profile — and returns the HTML `setView()` expects. Fetching,
//! event wiring, caches and effects stay in the renderer.

use serde_json::{json, Value};

use crate::format::{card_sub, history_sub, type_word};
use crate::panel::{attr, esc, text, truthy};
use crate::state_rules::{js_string, progress_percent};

/* --------------------------------------------------------------- pieces */

/// `icon(name, cls)` from `app.js`: the sprite lives in `index.html`.
pub fn icon(name: &str, class: &str) -> String {
    format!(
        "<svg class=\"icon{}{class}\" aria-hidden=\"true\"><use href=\"#i-{name}\"/></svg>",
        if class.is_empty() { "" } else { " " }
    )
}

/// `posterImg(url, alt, cls)`: a placeholder keeps the grid from collapsing.
pub fn poster(url: &str, alt: &str, class: &str) -> String {
    if url.is_empty() {
        format!(
            "<div class=\"img-ph {class}\" role=\"img\" aria-label=\"{}\"></div>",
            esc(alt)
        )
    } else {
        format!(
            "<img class=\"{class}\" loading=\"lazy\" src=\"{}\" alt=\"{}\" draggable=\"false\">",
            esc(url),
            esc(alt)
        )
    }
}

fn bar(width: i64) -> String {
    format!("<div class=\"card-progress\"><i style=\"width:{width}%\"></i></div>")
}

/// `card(item, opts)`: poster, badge, favourite button, progress strip.
/// `opts` carries `fav`, `remove` and an optional `progress` entry.
pub fn card(item: &Value, opts: &Value) -> String {
    let name = text(item.get("name"));
    let title = if name.is_empty() { text(item.get("title")) } else { name };
    let sub = card_sub(item);
    let fav = truthy(opts.get("fav"));
    let remove = truthy(opts.get("remove"));
    let pct: i64 = match opts.get("progress") {
        Some(progress) if !progress.is_null() => progress_percent(progress),
        _ => 0,
    };
    let quality = text(item.get("quality"));
    let id = text(item.get("id"));
    let poster_url = text(item.get("poster"));
    let year = text(item.get("year"));
    let kind = if truthy(item.get("type")) { text(item.get("type")) } else { String::from("0") };

    let corner = if remove {
        format!(
            "<button class=\"card-x\" data-action=\"unfav\" data-id=\"{}\" title=\"Убрать из \
избранного\" aria-label=\"Убрать из избранного\">{close}</button>",
            esc(&id),
            close = icon("close", "sm")
        )
    } else {
        format!(
            "<button class=\"card-fav{}{}\" data-action=\"fav\" data-id=\"{}\" title=\"В \
избранное\">{heart}</button>",
            if fav { " on" } else { "" },
            if quality.is_empty() { "" } else { " quality-offset" },
            esc(&id),
            heart = icon("heart", "sm")
        )
    };

    format!(
        "<div class=\"card\" role=\"button\" tabindex=\"0\" data-id=\"{id}\" data-title=\"{title}\" \
data-poster=\"{poster_url}\" data-year=\"{year}\" data-type=\"{kind}\" data-action=\"open\">\
<div class=\"card-poster\">{img}{badge}{corner}{progress}</div>\
<div class=\"card-title\">{title_text}</div><div class=\"card-sub\">{sub_text}</div></div>",
        id = esc(&id),
        title = esc(&title),
        poster_url = esc(&poster_url),
        year = esc(&year),
        kind = esc(&kind),
        img = poster(&poster_url, &title, ""),
        badge = if quality.is_empty() {
            String::new()
        } else {
            format!("<span class=\"card-badge quality\">{}</span>", esc(&quality))
        },
        progress = if pct > 0 { bar(pct) } else { String::new() },
        title_text = esc(&title),
        sub_text = esc(&sub)
    )
}

/// `rowSection(title, items, opts)`: a shelf with an optional «Смотреть все».
/// Items arrive with their own `fav` flag already folded in.
pub fn row_section(input: &Value) -> String {
    let items = input.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    if items.is_empty() {
        return String::new();
    }
    let more = text(input.get("more"));
    let more_button = if more.is_empty() {
        String::new()
    } else {
        format!(
            "<button class=\"section-more\" data-action=\"more\" data-href=\"{}\">Смотреть все{}</button>",
            esc(&more),
            icon("chevron-right", "sm")
        )
    };
    let cards = items
        .iter()
        .map(|item| card(item, &json!({ "fav": item.get("fav").cloned().unwrap_or(Value::Bool(false)) })))
        .collect::<Vec<String>>()
        .concat();
    format!(
        "<section class=\"row-block\"><div class=\"section-head\"><div class=\"section-title\">{}</div>\
{more_button}</div><div class=\"row-scroll\">{cards}</div></section>",
        esc(&text(input.get("title")))
    )
}

/// `ddSelect({ id, value, options })`: the themed dropdown.
pub fn dd_select(input: &Value) -> String {
    let options = input.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
    let wanted = match input.get("value") {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_string(value),
    };
    let pair = |row: &Value| {
        (
            row.get(0).map(|value| text(Some(value))).unwrap_or_default(),
            row.get(1).map(|value| text(Some(value))).unwrap_or_default(),
        )
    };
    let current = options
        .iter()
        .find(|row| pair(row).0 == wanted)
        .or_else(|| options.first())
        .map(pair)
        .unwrap_or_else(|| (String::new(), String::new()));
    let id = text(input.get("id"));
    let filter = text(input.get("filter"));
    let menu = options
        .iter()
        .map(|row| {
            let (value, label) = pair(row);
            let active = value == current.0;
            format!(
                "<button class=\"dd-opt{}\" type=\"button\" role=\"option\" data-value=\"{}\">\
<span>{}</span><svg class=\"icon xs dd-tick\" aria-hidden=\"true\"><use href=\"#i-check\"/></svg>\
</button>",
                if active { " active" } else { "" },
                esc(&value),
                esc(&label)
            )
        })
        .collect::<Vec<String>>()
        .concat();
    format!(
        "<div class=\"dd\"><input type=\"hidden\"{id}{filter} value=\"{value}\">\
<button class=\"dd-btn\" type=\"button\" aria-haspopup=\"listbox\" aria-expanded=\"false\">\
<span class=\"dd-value\">{label}</span>\
<svg class=\"icon xs dd-caret\" aria-hidden=\"true\"><use href=\"#i-chevron-down\"/></svg>\
</button><div class=\"dd-menu\" role=\"listbox\" hidden>{menu}</div></div>",
        id = if id.is_empty() { String::new() } else { format!(" id=\"{}\"", esc(&id)) },
        filter = if filter.is_empty() {
            String::new()
        } else {
            format!(" data-filter=\"{}\"", esc(&filter))
        },
        value = esc(&current.0),
        label = esc(&current.1)
    )
}

/* ------------------------------------------------------------ placeholder */

/// `skeletonHome()`: the hero block plus three empty shelves.
pub fn skeleton_home() -> String {
    let row = "<section class=\"row-block\"><div class=\"section-head\">\
<div class=\"skeleton\" style=\"width:180px;height:20px\"></div></div><div class=\"sk-row\">\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div>\
<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div><div class=\"skeleton sk-line short\"></div></div></div></section>";
    format!(
        "<div class=\"page\"><div class=\"skeleton\" style=\"height:280px;border-radius:16px;\
margin-bottom:26px\"></div><div class=\"rows\">{row}{row}{row}</div></div>"
    )
}

/// `skeletonGrid()`: a title block and eighteen empty posters.
pub fn skeleton_grid() -> String {
    let card = "<div class=\"sk-card\"><div class=\"skeleton sk-poster\"></div>\
<div class=\"skeleton sk-line\"></div></div>";
    format!(
        "<div class=\"page\"><div class=\"skeleton\" style=\"width:240px;height:32px;\
margin-bottom:24px\"></div><div class=\"grid\">{}</div></div>",
        card.repeat(18)
    )
}

/* ------------------------------------------------------------------ home */

fn continue_card(entry: &Value) -> String {
    let id = text(entry.get("id"));
    let title = text(entry.get("title"));
    let poster_url = text(entry.get("poster"));
    let pct = progress_percent(entry);
    let episode = text(entry.get("episode"));
    let display_episode = match text(entry.get("displayEpisode")) {
        value if value.is_empty() => episode.clone(),
        value => value,
    };
    let episode_title = text(entry.get("episodeTitle"));
    let mut parts = Vec::new();
    if !display_episode.is_empty() {
        parts.push(format!("Серия {display_episode}"));
    }
    if !episode_title.is_empty() {
        parts.push(episode_title.clone());
    }
    let sub = parts.join(" · ");
    format!(
        "<div class=\"card\" role=\"button\" tabindex=\"0\" data-action=\"open\" data-id=\"{id}\" \
data-continue data-cont-id=\"{id}\" data-cont-season=\"{season}\" data-cont-episode=\"{episode}\" \
data-cont-title=\"{title_attr}\"><div class=\"card-poster\">{img}\
<button class=\"card-x\" data-action=\"forget\" data-id=\"{id}\" title=\"Убрать из продолжения\" \
aria-label=\"Убрать из продолжения\">{close}</button>{bar}</div>\
<div class=\"card-title\">{title_text}</div>{sub}</div>",
        id = esc(&id),
        season = esc(&text(entry.get("season"))),
        episode = esc(&episode),
        title_attr = esc(&episode_title),
        img = poster(&poster_url, &title, ""),
        close = icon("close", "sm"),
        bar = bar(pct),
        title_text = esc(&title),
        sub = if sub.is_empty() {
            String::new()
        } else {
            format!("<div class=\"card-sub\" data-cont-sub>{}</div>", esc(&sub))
        }
    )
}

fn hero(item: &Value, genres: &[String], description: &str) -> String {
    let id = text(item.get("id"));
    let name = text(item.get("name"));
    let poster_url = text(item.get("poster"));
    let mut meta = String::new();
    if truthy(item.get("year")) {
        meta.push_str(&format!("<span>{}</span>", esc(&text(item.get("year")))));
    }
    if truthy(item.get("quality")) {
        meta.push_str(&format!("<span>{}</span>", esc(&text(item.get("quality")))));
    }
    if truthy(item.get("kp_rating")) {
        meta.push_str(&format!("<span>КП {}</span>", esc(&text(item.get("kp_rating")))));
    }
    if truthy(item.get("imdb_rating")) {
        meta.push_str(&format!(
            "<span>IMDb {}</span>",
            esc(&text(item.get("imdb_rating")))
        ));
    }
    if !genres.is_empty() {
        meta.push_str(&format!(
            "<span>{}</span>",
            esc(&genres.iter().take(3).cloned().collect::<Vec<String>>().join(" · "))
        ));
    }
    if truthy(item.get("serial_status")) {
        meta.push_str(&format!(
            "<span>{}</span>",
            esc(&text(item.get("serial_status")))
        ));
    }
    format!(
        "<div class=\"hero fx-host\" data-fx-surface>\
<div class=\"hero-bg\" style=\"background-image:url('{bg}')\"></div><div class=\"hero-shade\"></div>\
<canvas class=\"fx-surface\" aria-hidden=\"true\"></canvas><div class=\"hero-inner\">\
<div class=\"tilt-card\">{poster}<span class=\"tilt-glare\"></span></div>\
<div class=\"hero-info\"><div class=\"hero-kicker\">Новинка · {kind}</div>\
<h1 class=\"hero-title\">{title}</h1><div class=\"hero-meta\">{meta}</div>\
<div class=\"hero-desc\">{description}</div><div class=\"hero-actions\">\
<span class=\"star-border\"><button class=\"btn primary\" data-action=\"play\" data-id=\"{id}\">\
{play}Смотреть</button></span>\
<button class=\"btn\" data-action=\"open\" data-id=\"{id}\">Подробнее</button></div>\
</div></div></div>",
        bg = esc(&poster_url),
        poster = poster(&poster_url, &name, "hero-poster"),
        kind = esc(&type_word(item)),
        title = esc(&name),
        description = esc(description),
        id = esc(&id),
        play = icon("play", "sm")
    )
}

/// `renderHome`: hero, «Продолжить просмотр» and the catalogue shelves.
pub fn home_page(input: &Value) -> String {
    let hero_html = match input.get("hero") {
        Some(item) if !item.is_null() => {
            let genres = input
                .get("heroGenres")
                .and_then(Value::as_array)
                .map(|list| list.iter().map(|value| text(Some(value))).collect::<Vec<String>>())
                .unwrap_or_default();
            hero(item, &genres, &text(input.get("heroDesc")))
        }
        _ => String::new(),
    };

    let entries = input.get("continue").and_then(Value::as_array).cloned().unwrap_or_default();
    let continue_row = if entries.is_empty() {
        String::new()
    } else {
        format!(
            "<section class=\"row-block\"><div class=\"section-head\">\
<div class=\"section-title\">Продолжить просмотр</div>\
<button class=\"section-more\" data-action=\"more\" data-href=\"#/library\">Все{}</button></div>\
<div class=\"row-scroll\">{}</div></section>",
            icon("chevron-right", "sm"),
            entries.iter().map(continue_card).collect::<Vec<String>>().concat()
        )
    };

    let rows = input
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(row_section)
        .collect::<Vec<String>>()
        .concat();

    format!("<div class=\"page\">{hero_html}<div class=\"rows\">{continue_row}{rows}</div></div>")
}

/* --------------------------------------------------------------- library */

fn history_card(entry: &Value) -> String {
    let name = text(entry.get("title"));
    let title = if name.is_empty() { text(entry.get("name")) } else { name };
    let id = text(entry.get("id"));
    let poster_url = text(entry.get("poster"));
    format!(
        "<div class=\"card\" role=\"button\" tabindex=\"0\" data-id=\"{id}\" data-title=\"{title}\" \
data-poster=\"{poster_url}\" data-year=\"{year}\" data-type=\"{kind}\" data-action=\"open\">\
<div class=\"card-poster\">{img}<button class=\"card-x\" data-action=\"forget-history\" \
data-id=\"{id}\" title=\"Удалить из истории\" aria-label=\"Удалить из истории\">{close}</button></div>\
<div class=\"card-title\">{title_text}</div><div class=\"card-sub\">{sub}</div></div>",
        id = esc(&id),
        title = esc(&title),
        poster_url = esc(&poster_url),
        year = esc(&text(entry.get("year"))),
        kind = esc(&if truthy(entry.get("type")) {
            text(entry.get("type"))
        } else {
            String::from("0")
        }),
        img = poster(&poster_url, &title, ""),
        close = icon("close", "sm"),
        title_text = esc(&title),
        sub = esc(&history_sub(entry))
    )
}

fn library_continue_card(entry: &Value) -> String {
    let id = text(entry.get("id"));
    let title = text(entry.get("title"));
    let poster_url = text(entry.get("poster"));
    let pct = progress_percent(entry);
    let season = text(entry.get("season"));
    let episode = text(entry.get("episode"));
    let shown_episode = match text(entry.get("displayEpisode")) {
        value if value.is_empty() => episode,
        value => value,
    };
    let episode_title = text(entry.get("episodeTitle"));
    format!(
        "<div class=\"card\" role=\"button\" tabindex=\"0\" data-action=\"open\" data-id=\"{id}\">\
<div class=\"card-poster\">{img}<button class=\"card-x\" data-action=\"forget\" data-id=\"{id}\" \
title=\"Убрать из продолжения\" aria-label=\"Убрать из продолжения\">{close}</button>{badge}{bar}\
</div><div class=\"card-title\">{title_text}</div><div class=\"card-sub\">{pct}%{episode}</div></div>",
        id = esc(&id),
        img = poster(&poster_url, &title, ""),
        close = icon("close", "sm"),
        badge = if season.is_empty() {
            String::new()
        } else {
            format!(
                "<span class=\"card-badge\">S{} E{}</span>",
                esc(&season),
                esc(&shown_episode)
            )
        },
        bar = bar(pct),
        title_text = esc(&title),
        pct = pct,
        episode = if episode_title.is_empty() {
            String::new()
        } else {
            format!(" · {}", esc(&episode_title))
        }
    )
}

/// `renderLibrary`: «Продолжить», «Избранное», «История».
pub fn library_page(input: &Value) -> String {
    let active = text(input.get("active"));
    let active = if ["continue", "favorites", "history"].contains(&active.as_str()) {
        active
    } else {
        String::from("continue")
    };
    let entries = input.get("continue").and_then(Value::as_array).cloned().unwrap_or_default();
    let favorites = input.get("favorites").and_then(Value::as_array).cloned().unwrap_or_default();
    let history = input.get("history").and_then(Value::as_array).cloned().unwrap_or_default();

    let empty = |title: &str, sub: &str| {
        format!(
            "<div class=\"empty\"><div class=\"empty-title\">{title}</div>\
<div class=\"empty-sub\">{sub}</div></div>"
        )
    };

    let content = if active == "continue" {
        if entries.is_empty() {
            empty("Пока ничего не смотрели", "Запустите фильм или сериал — прогресс сохранится здесь")
        } else {
            format!(
                "<div class=\"grid\">{}</div>",
                entries.iter().map(library_continue_card).collect::<Vec<String>>().concat()
            )
        }
    } else if active == "favorites" {
        if favorites.is_empty() {
            empty("В избранном пусто", "Нажмите на сердечко на карточке фильма")
        } else {
            let items = favorites
                .iter()
                .map(|fav| {
                    let item = json!({
                        "id": fav.get("id").cloned().unwrap_or(Value::Null),
                        "name": fav.get("title").cloned().unwrap_or(Value::Null),
                        "poster": fav.get("poster").cloned().unwrap_or(Value::Null),
                        "year": fav.get("year").cloned().unwrap_or(Value::Null),
                        "type": fav.get("type").cloned().unwrap_or(Value::Null),
                        "fav": true
                    });
                    card(&item, &json!({ "fav": true, "remove": true }))
                })
                .collect::<Vec<String>>()
                .concat();
            format!("<div class=\"grid\">{items}</div>")
        }
    } else if history.is_empty() {
        empty("История пуста", "Здесь появятся открытые вами фильмы")
    } else {
        format!(
            "<div class=\"grid\">{}</div>",
            history.iter().map(history_card).collect::<Vec<String>>().concat()
        )
    };

    let chip = |key: &str, label: &str, count: usize| {
        format!(
            "<button class=\"chip {}\" data-action=\"lib-tab\" data-key=\"{key}\">{label} ({count})</button>",
            if active == key { "active" } else { "" }
        )
    };

    format!(
        "<div class=\"page\"><div class=\"page-head\"><div><h1 class=\"page-title\">Моё</h1>\
<div class=\"page-sub\">Продолжить просмотр, избранное и история</div></div>{clear}</div>\
<div class=\"lib-tabs\">{tabs}</div>{content}</div>",
        clear = if active == "history" && !history.is_empty() {
            "<button class=\"btn small ghost\" data-action=\"clear-history\">Очистить историю</button>"
        } else {
            ""
        },
        tabs = format!(
            "{}{}{}",
            chip("continue", "Продолжить", entries.len()),
            chip("favorites", "Избранное", favorites.len()),
            chip("history", "История", history.len())
        )
    )
}

/* -------------------------------------------------------------- settings */

pub const NAV_ITEMS: [(&str, &str, &str); 8] = [
    ("home", "Главная", "home"),
    ("films", "Фильмы", "film"),
    ("series", "Сериалы", "tv"),
    ("cartoons", "Мультфильмы", "clapper"),
    ("anime_films", "Аниме", "star"),
    ("tvshows", "ТВ-шоу", "monitor"),
    ("search", "Поиск", "search"),
    ("library", "Моё", "heart"),
];

pub const NAV_DEFAULT_HIDDEN: [&str; 3] = ["cartoons", "anime_films", "tvshows"];

pub const THEMES: [(&str, &str, &str); 8] = [
    ("graphite", "Графит", "#15181d"),
    ("warm", "Тёплый", "#1b1713"),
    ("cool", "Холодный", "#131920"),
    ("contrast", "Контраст", "#141414"),
    ("rose", "Розовый", "#2a1522"),
    ("lilac", "Лаванда", "#1e1629"),
    ("mint", "Мята", "#0f211c"),
    ("ember", "Терракота", "#2a1712"),
];

pub const BG_EFFECTS: [(&str, &str); 9] = [
    ("none", "Без фона"),
    ("triangles", "Геометрия"),
    ("grid", "Сетка"),
    ("dots", "Точки"),
    ("waves", "Волны"),
    ("stars", "Звёзды"),
    ("aurora", "Сияние"),
    ("orbits", "Орбиты"),
    ("scan", "Скан"),
];

fn strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|list| list.iter().map(|entry| text(Some(entry))).collect())
        .unwrap_or_default()
}

/// `navConfigRows(s)`: every section with its arrows and its switch.
pub fn nav_rows(settings: &Value) -> String {
    let keys: Vec<&str> = NAV_ITEMS.iter().map(|item| item.0).collect();
    let mut order: Vec<String> = strings(settings.get("navOrder"))
        .into_iter()
        .filter(|key| keys.contains(&key.as_str()))
        .collect();
    for key in keys.iter() {
        if !order.iter().any(|seen| seen == key) {
            order.push((*key).to_string());
        }
    }
    let hidden = match settings.get("navHidden") {
        Some(Value::Array(list)) => strings(Some(&Value::Array(list.clone()))),
        _ => NAV_DEFAULT_HIDDEN.iter().map(|key| (*key).to_string()).collect(),
    };

    let mut items: Vec<&(&str, &str, &str)> = NAV_ITEMS.iter().collect();
    items.sort_by_key(|item| order.iter().position(|key| key == item.0).unwrap_or(usize::MAX));

    items
        .iter()
        .map(|(key, label, icon_name)| {
            let fixed = *key == "home";
            let visible = fixed || !hidden.iter().any(|hidden_key| hidden_key == key);
            format!(
                "<div class=\"nav-config-row\" data-nav-row=\"{key}\">\
<span class=\"nav-config-ico\">{icon_sm}</span>\
<span class=\"nav-config-name\">{label}{always}</span>\
<div class=\"nav-config-move\">\
<button class=\"mini-btn\" type=\"button\" data-nav-move=\"-1\" {disabled} aria-label=\"Выше\">{up}</button>\
<button class=\"mini-btn\" type=\"button\" data-nav-move=\"1\" {disabled} aria-label=\"Ниже\">{down}</button>\
</div><button class=\"switch {on}\" type=\"button\" data-nav-toggle=\"{key}\" {disabled} \
aria-label=\"Показывать {label}\"></button></div>",
                icon_sm = icon(icon_name, "sm"),
                label = esc(label),
                always = if fixed { "<small>всегда сверху</small>" } else { "" },
                disabled = if fixed { "disabled" } else { "" },
                up = icon("chevron-up", "xs"),
                down = icon("chevron-down", "xs"),
                on = if visible { "on" } else { "" }
            )
        })
        .collect::<Vec<String>>()
        .concat()
}

fn avatar_content(settings: &Value, fallback: &str) -> String {
    let avatar = text(settings.get("avatar"));
    if !avatar.is_empty() {
        return format!("<img src=\"{}\" alt=\"\">", esc(&avatar));
    }
    let name = {
        let profile = text(settings.get("profileName"));
        if profile.is_empty() { fallback.to_string() } else { profile }
    };
    let name = if name.is_empty() { String::from("?") } else { name };
    esc(&name.trim().chars().next().map(|ch| ch.to_uppercase().to_string()).unwrap_or_default())
}

/// `renderSettings`: tabbed settings (design, player, integrations, data).
pub fn settings_page(input: &Value) -> String {
    let settings = input.get("s").cloned().unwrap_or_else(|| json!({}));
    let info = input.get("info").cloned().unwrap_or_else(|| json!({}));
    let flash = text(input.get("flash"));
    let official = input.get("official").filter(|value| !value.is_null()).cloned();
    let local = input.get("acc").filter(|value| !value.is_null()).cloned();
    let zona = input.get("zona").filter(|value| !value.is_null()).cloned();

    let tab_req = text(input.get("tab"));
    let tab = match tab_req.as_str() {
        "player" => "player",
        "integrations" => "integrations",
        "data" => "data",
        _ => "design",
    };

    let source = {
        let raw = text(settings.get("contentSource"));
        if raw == "zona" { "zona" } else { "lift" }
    };

    let official_name = official
        .as_ref()
        .map(|account| text(account.get("name")))
        .unwrap_or_default();
    let official_email = official
        .as_ref()
        .map(|account| text(account.get("email")))
        .unwrap_or_default();
    let official_label = {
        let raw = if official_name.is_empty() { official_email.clone() } else { official_name };
        let profile = text(settings.get("profileName"));
        if profile.is_empty() { raw } else { profile }
    };
    let local_email = local
        .as_ref()
        .map(|account| text(account.get("email")))
        .unwrap_or_default();

    let zona_name = zona
        .as_ref()
        .map(|account| text(account.get("name")))
        .unwrap_or_default();
    let zona_email = zona
        .as_ref()
        .map(|account| text(account.get("email")))
        .unwrap_or_default();
    let zona_label = if zona_name.is_empty() { zona_email.clone() } else { zona_name };

    let has_avatar = truthy(settings.get("avatar"));
    let account = if official.is_some() {
        format!(
            r#"<div class="account-head"><div class="account-avatar{avatar_class}">{avatar}</div><div class="account-id"><div class="setting-label">{label}</div><div class="setting-value">{email}</div></div><button class="btn small" id="acc-logout">Выйти</button></div><div class="setting-desc" style="margin:14px 0 0">Синхронизация включена: прогресс и избранное совпадают с приложением Lift на телефоне. Начните смотреть на телефоне — на компьютере откроется тот же момент.</div><div id="acc-status" class="setting-value"></div>"#,
            avatar_class = if has_avatar { " has-img" } else { "" },
            avatar = avatar_content(&settings, &official_label),
            label = esc(&official_label),
            email = esc(&official_email)
        )
    } else {
        format!(
            r#"<div class="setting-desc">Войдите в аккаунт Lift, чтобы продолжить просмотр с телефона на компьютере и наоборот. Это тот же аккаунт, что в оригинальном приложении. Вход необязателен для источника Lift.</div>{local}<div class="account-form"><input id="acc-email" type="email" placeholder="E-mail Lift" autocomplete="username" value="{email}"><input id="acc-pass" type="password" placeholder="Пароль Lift" autocomplete="current-password"><div class="account-actions"><button class="btn primary" id="acc-login">Войти в Lift</button><button class="btn" id="acc-register">Создать аккаунт</button></div><div id="acc-status" class="setting-value"></div></div>"#,
            local = if local.is_some() {
                format!(
                    r#"<div class="account-local">Локальные данные Nitrate сохранены для <b>{}</b>. Вход в Lift не выполнен — после входа этот прогресс синхронизируется с телефоном.</div>"#,
                    esc(&local_email)
                )
            } else {
                String::new()
            },
            email = esc(&local_email)
        )
    };

    let zona_card = if zona.is_some() {
        let zona_avatar = avatar_content(&settings, &zona_label);
        format!(
            r#"<div class="setting-card fx-host" data-fx-surface id="zona-card"><div class="setting-title">Аккаунт Zona</div><div class="account-head"><div class="account-avatar{avatar_class}">{avatar}</div><div class="account-id"><div class="setting-label">{label}</div><div class="setting-value">{email}</div></div><button class="btn small" id="zona-logout">Выйти</button></div><div class="setting-desc" style="margin:14px 0 0">Вход в Zona выполнен. Аккаунт используется для источников видео Zona; данные прогресса Nitrate остаются локальными.</div><div id="zona-status" class="setting-value"></div></div>"#,
            avatar_class = if has_avatar { " has-img" } else { "" },
            avatar = zona_avatar,
            label = esc(&zona_label),
            email = esc(&zona_email)
        )
    } else {
        r#"<div class="setting-card fx-host" data-fx-surface id="zona-card"><div class="setting-title">Аккаунт Zona</div><div class="setting-desc">Вход в Zona обязателен для источника Zona и просмотра его видео. Используйте e-mail и пароль аккаунта Zona — авторизация проходит через официальный сервер zonasearch.com без обхода проверок.</div><div class="account-form"><input id="zona-email" type="email" placeholder="E-mail Zona" autocomplete="username"><input id="zona-pass" type="password" placeholder="Пароль Zona" autocomplete="current-password"><div class="account-actions"><button class="btn primary" id="zona-login">Войти в Zona</button></div><div id="zona-status" class="setting-value"></div></div></div>"#.to_string()
    };

    let profile_avatar = avatar_content(
        &settings,
        &{
            let raw = if official.is_some() {
                official_label.clone()
            } else if local.is_some() {
                let name = local
                    .as_ref()
                    .map(|account| text(account.get("name")))
                    .unwrap_or_default();
                if name.is_empty() { local_email.clone() } else { name }
            } else {
                String::from("Nitrate")
            };
            raw
        },
    );

    let theme = {
        let raw = text(settings.get("theme"));
        if raw.is_empty() { String::from("graphite") } else { raw }
    };
    let theme_color = text(settings.get("themeColor"));
    let mut theme_chips = String::new();
    for (key, label, dot) in THEMES.iter() {
        let active = theme_color.is_empty() && theme == *key;
        theme_chips.push_str(&format!(
            r#"<button class="chip theme-chip {class}" data-theme="{key}"><i class="theme-dot" style="background:{dot}"></i>{label}</button>"#,
            class = if active { "active" } else { "" }
        ));
    }
    theme_chips.push_str(&format!(
        r#"<button class="chip theme-chip {class}" data-theme-custom><i class="theme-dot" style="background:{dot}"></i>Свой цвет</button>"#,
        class = if theme_color.is_empty() { "" } else { "active" },
        dot = esc(&if theme_color.is_empty() { "#39404c".to_string() } else { theme_color.clone() })
    ));

    let effect = {
        let raw = text(settings.get("bgEffect"));
        if raw.is_empty() { String::from("none") } else { raw }
    };
    let mut effect_chips = String::new();
    for (key, label) in BG_EFFECTS.iter() {
        effect_chips.push_str(&format!(
            r#"<button class="chip {class}" data-bgeffect="{key}">{label}</button>"#,
            class = if effect == *key { "active" } else { "" }
        ));
    }

    let intensity = match settings.get("bgIntensity") {
        None | Some(Value::Null) => 45.0,
        Some(value) => crate::js_number(value),
    };
    let intensity = if intensity.is_finite() { intensity } else { 45.0 };

    let base = text(settings.get("apiBase"));
    let profile_name = text(settings.get("profileName"));

    let dash_switch = if truthy(settings.get("preferDash")) { "switch on" } else { "switch" };
    let auto_switch = if matches!(settings.get("autoNext"), Some(Value::Bool(false))) { "switch" } else { "switch on" };
    let discord_switch = if matches!(settings.get("discordRpc"), Some(Value::Bool(false))) { "switch" } else { "switch on" };
    let remove_avatar = if has_avatar { "" } else { "hidden" };

    let theme_hex = esc(&if theme_color.is_empty() { "#39404c".to_string() } else { theme_color.clone() });
    let code_buttons = if local.is_some() {
        r#"<button class="btn small" id="acc-export">Создать код</button><button class="btn small" id="acc-copy">Копировать</button>"#
    } else {
        ""
    };
    let quality = dd_select(&json!({
        "id": "set-quality",
        "value": settings.get("quality").cloned().unwrap_or(Value::Null),
        "options": [["auto", "Авто"], ["1080", "1080p"], ["720", "720p"], ["480", "480p"]]
    }));
    let seek = {
        let value = settings.get("seekStep").cloned().unwrap_or(Value::Null);
        dd_select(&json!({
            "id": "set-seek",
            "value": value,
            "options": [[5, "5 секунд"], [10, "10 секунд"], [15, "15 секунд"], [30, "30 секунд"]]
        }))
    };
    let data_desc = if local.is_some() {
        format!("Данные ниже относятся к аккаунту {}.", esc(&local_email))
    } else {
        String::from("Прогресс, избранное и история хранятся локально на этом компьютере.")
    };
    let nav_rows_html = nav_rows(&settings);
    let version = esc(&text(info.get("version")));
    let electron = esc(&text(info.get("electron")));

    let source_lift_class = if source == "lift" { "source-option active" } else { "source-option" };
    let source_zona_class = if source == "zona" { "source-option active" } else { "source-option" };
    let source_status = if source == "zona" {
        if zona.is_some() {
            String::from("Активный источник: Zona")
        } else {
            String::from("Источник Zona выбран, но вход в аккаунт Zona не выполнен")
        }
    } else {
        String::from("Активный источник: Lift")
    };

    let source_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="source-card"><div class="setting-title">Источник контента</div><div class="setting-desc">Откуда Nitrate берёт каталог, поиск и видео. Lift работает по умолчанию и не требует входа; Zona доступна после входа в аккаунт Zona.</div><div class="source-options" id="source-options" role="radiogroup" aria-label="Источник контента"><button class="{lift_class}" type="button" role="radio" aria-checked="{lift_checked}" data-source="lift" id="source-lift"><span class="source-option-name">Lift</span><span class="source-option-sub">Каталог Lift · вход необязателен</span></button><button class="{zona_class}" type="button" role="radio" aria-checked="{zona_checked}" data-source="zona" id="source-zona"><span class="source-option-name">Zona</span><span class="source-option-sub">Нужен аккаунт Zona</span></button></div><div id="source-status" class="setting-value">{status}</div></div>"#,
        lift_class = source_lift_class,
        lift_checked = if source == "lift" { "true" } else { "false" },
        zona_class = source_zona_class,
        zona_checked = if source == "zona" { "true" } else { "false" },
        status = esc(&source_status)
    );

    let account_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="account-card"><div class="setting-title">Аккаунт Lift</div>{account}<div class="setting-row" style="display:block;margin-top:16px"><div class="setting-label" style="margin-bottom:8px">Код синхронизации Nitrate</div><textarea id="acc-code" class="account-code" spellcheck="false" placeholder="Создайте код здесь или вставьте код с другого компьютера"></textarea><div class="account-actions">{code_buttons}<button class="btn small" id="acc-import">Применить код</button></div><div id="acc-import-status" class="setting-value"></div></div></div>"#,
        account = account,
        code_buttons = code_buttons
    );

    let server_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="server-card"><div class="setting-title">Сервер</div><div class="setting-desc">Адрес API Lift. Оставьте пустым для автоматического выбора. Активный сервер: <b id="set-base-active">определяется…</b></div><div style="display:flex;gap:10px"><input id="set-base" type="text" placeholder="https://api.example.com" value="{base}" style="flex:1"><button class="btn" id="set-base-save">Сохранить</button><button class="btn ghost" id="set-base-test">Проверить</button></div><div id="base-status" class="setting-value"></div></div>"#,
        base = esc(&base)
    );

    let profile_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="profile-card"><div class="setting-title">Профиль в клиенте</div><div class="setting-desc">Имя и аватар видны только в Nitrate. Они не меняют аккаунт Lift и не влияют на синхронизацию.</div><div class="profile-edit"><div class="profile-avatar{avatar_class}" id="profile-avatar">{profile_avatar}</div><div class="profile-fields"><input id="profile-name" type="text" maxlength="32" placeholder="Имя в клиенте" value="{profile_name}"><div class="account-actions"><button class="btn small primary" id="profile-save">Сохранить имя</button><label class="btn small" for="profile-file">Загрузить аватар</label><input id="profile-file" type="file" accept="image/png,image/jpeg,image/webp" hidden><button class="btn small ghost" id="profile-reset" {remove_avatar}>Убрать аватар</button></div></div></div><div id="profile-status" class="setting-value"></div></div>"#,
        avatar_class = if has_avatar { " has-img" } else { "" },
        profile_avatar = profile_avatar,
        profile_name = esc(&profile_name),
        remove_avatar = remove_avatar
    );

    let appearance_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="appearance-card"><div class="setting-title">Оформление</div><div class="setting-desc">Темы интерфейса и единый живой фон: анимация на заднем плане продолжается внутри героя и панели плеера, а не повторяется отдельно на каждом блоке.</div><div class="setting-row" style="display:block"><div class="setting-label" style="margin-bottom:8px">Тема интерфейса</div><div class="chips" id="theme-chips">{theme_chips}</div><div class="theme-picker" id="theme-picker" hidden><div class="theme-picker-head"><span class="theme-picker-preview" id="theme-preview"></span><div><div class="setting-label">Своя тема</div><div class="theme-picker-hex" id="theme-hex">{theme_hex}</div></div></div><div class="panel-slider"><label for="theme-hue">Оттенок</label><output id="theme-hue-val">210°</output><input id="theme-hue" type="range" min="0" max="360" step="1" value="210"></div><div class="panel-slider"><label for="theme-sat">Насыщенность</label><output id="theme-sat-val">28%</output><input id="theme-sat" type="range" min="0" max="100" step="1" value="28"></div><div class="panel-slider"><label for="theme-depth">Глубина</label><output id="theme-depth-val">100%</output><input id="theme-depth" type="range" min="60" max="160" step="5" value="100"></div><div class="theme-picker-foot"><span>Цвет применяется ко всему интерфейсу</span><button class="btn small" data-theme-reset>Сбросить</button></div></div></div><div class="setting-row" style="display:block"><div class="setting-label" style="margin-bottom:8px">Анимированный фон</div><div class="chips" id="bgeffect-chips">{effect_chips}</div></div><div class="setting-row" style="display:block"><div class="setting-label" style="margin-bottom:6px">Яркость фона</div><input id="set-bgintensity" type="range" min="0" max="100" step="5" value="{intensity}" style="width:100%"></div></div>"#,
        theme_chips = theme_chips,
        theme_hex = theme_hex,
        effect_chips = effect_chips,
        intensity = attr(intensity)
    );

    let nav_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="nav-card"><div class="setting-title">Разделы меню</div><div class="setting-desc">Оставьте только то, чем пользуетесь, и расставьте разделы в удобном порядке. Каталог внутри страницы по-прежнему содержит все категории.</div><div class="nav-config" id="nav-config">{nav_rows}</div></div>"#,
        nav_rows = nav_rows_html
    );

    let playback_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="playback-card"><div class="setting-title">Воспроизведение</div><div class="setting-desc">Плеер использует HLS (hls.js). DASH можно включить как резервный вариант для VP9/AV1.</div><div class="setting-row"><div><div class="setting-label">Предпочитать DASH (VP9)</div><div class="setting-value">Если HLS работает плохо</div></div><button class="{dash}" data-toggle="preferDash"></button></div><div class="setting-row"><div><div class="setting-label">Автопереход к следующей серии</div><div class="setting-value">Включать следующую серию после окончания</div></div><button class="{auto}" data-toggle="autoNext"></button></div><div class="setting-row"><div><div class="setting-label">Discord Rich Presence</div><div class="setting-value">Показывать в профиле Discord, что вы смотрите</div></div><button class="{discord}" data-toggle="discordRpc"></button></div><div class="setting-row"><div><div class="setting-label">Качество по умолчанию</div></div>{quality}</div><div class="setting-row"><div><div class="setting-label">Шаг перемотки</div></div>{seek}</div></div>"#,
        dash = dash_switch,
        auto = auto_switch,
        discord = discord_switch,
        quality = quality,
        seek = seek
    );

    let data_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="data-card"><div class="setting-title">Данные</div><div class="setting-desc">{data_desc}</div><div class="setting-row"><div><div class="setting-label">Очистить историю</div></div><button class="btn small" data-clear="history">Очистить</button></div><div class="setting-row"><div><div class="setting-label">Очистить избранное</div></div><button class="btn small" data-clear="favorites">Очистить</button></div><div class="setting-row"><div><div class="setting-label">Очистить прогресс просмотра</div></div><button class="btn small" data-clear="progress">Очистить</button></div></div>"#,
        data_desc = data_desc
    );

    let about_card = format!(
        r#"<div class="setting-card fx-host" data-fx-surface id="about-card"><div class="setting-title">О приложении</div><div class="setting-desc">Nitrate для Windows · версия {version} · Electron {electron}</div><div class="setting-desc">Клиент использует открытый каталог сервиса. Все названия, постеры и видео принадлежат их правообладателям.</div></div>"#,
        version = version,
        electron = electron
    );

    let mut tab_buttons = String::new();
    for (key, label) in [("design", "Дизайн"), ("player", "Плеер"), ("integrations", "Интеграции"), ("data", "Данные")] {
        let active = tab == key;
        tab_buttons.push_str(&format!(
            r#"<button class="chip settings-tab{active}" type="button" role="tab" aria-selected="{selected}" data-settings-tab="{key}">{label}</button>"#,
            active = if active { " active" } else { "" },
            selected = if active { "true" } else { "false" }
        ));
    }

    let panel = |key: &str, body: String| format!(
        r#"<div class="settings-panel" data-settings-panel="{key}" role="tabpanel"{hidden}>{body}</div>"#,
        hidden = if tab == key { "" } else { " hidden" }
    );
    let design_panel = panel("design", format!("{profile_card}{appearance_card}{nav_card}"));
    let player_panel = panel("player", playback_card);
    let integrations_panel = panel("integrations", format!("{source_card}{account_card}{zona_card}{server_card}"));
    let data_panel = panel("data", format!("{data_card}{about_card}"));

    let flash_html = if flash.is_empty() {
        String::new()
    } else {
        format!(
            r#"<div class="settings-flash">{}{}</div>"#,
            icon("check", "sm"),
            esc(&flash)
        )
    };

    format!(
        r#"<div class="page"><div class="page-head"><div><h1 class="page-title">Настройки</h1><div class="page-sub">Оформление, плеер, аккаунты и источник контента</div></div></div>{flash_html}<div class="settings"><div class="settings-tabs" id="settings-tabs" role="tablist" aria-label="Разделы настроек">{tab_buttons}</div>{design_panel}{player_panel}{integrations_panel}{data_panel}</div></div>"#,
        flash_html = flash_html,
        tab_buttons = tab_buttons,
        design_panel = design_panel,
        player_panel = player_panel,
        integrations_panel = integrations_panel,
        data_panel = data_panel
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_card_carries_every_attribute_the_handler_needs() {
        let html = card(
            &json!({ "id": 501, "name": "Титан", "poster": "https://x/p.jpg", "year": 2021, "type": 1, "quality": "1080p" }),
            &json!({ "fav": true }),
        );
        assert!(html.contains(
            "data-id=\"501\" data-title=\"Титан\" data-poster=\"https://x/p.jpg\" data-year=\"2021\" data-type=\"1\" data-action=\"open\""
        ));
        assert!(html.contains("<span class=\"card-badge quality\">1080p</span>"));
        assert!(html.contains("<button class=\"card-fav on quality-offset\" data-action=\"fav\" data-id=\"501\" title=\"В избранное\">"));
        assert!(html.contains("<img class=\"\" loading=\"lazy\" src=\"https://x/p.jpg\" alt=\"Титан\" draggable=\"false\">"));
        assert!(!html.contains("card-progress"));
    }

    #[test]
    fn a_favourite_card_offers_removal_and_a_progress_strip() {
        let html = card(
            &json!({ "id": 7, "name": "Дюна", "year": 2021, "type": 1 }),
            &json!({ "remove": true, "progress": { "position": 30, "duration": 60 } }),
        );
        assert!(html.contains("data-action=\"unfav\""));
        assert!(!html.contains("card-fav"));
        assert!(html.contains("<div class=\"card-progress\"><i style=\"width:50%\"></i></div>"));
        assert!(html.contains("<div class=\"img-ph \" role=\"img\" aria-label=\"Дюна\"></div>"));
    }

    #[test]
    fn a_row_shows_the_more_button_only_when_asked() {
        let items = json!([{ "id": 1, "name": "A", "fav": false }]);
        let with = row_section(&json!({ "title": "Новинки", "more": "#/catalog/all", "items": items }));
        assert!(with.starts_with(
            "<section class=\"row-block\"><div class=\"section-head\"><div class=\"section-title\">Новинки</div><button class=\"section-more\" data-action=\"more\" data-href=\"#/catalog/all\">Смотреть все"
        ));
        assert_eq!(with.matches("class=\"card\"").count(), 1);
        assert!(with.contains("data-action=\"fav\""));
        let without = row_section(&json!({ "title": "Новинки", "items": items }));
        assert!(!without.contains("section-more"));
        assert_eq!(row_section(&json!({ "title": "x", "items": [] })), "");
    }

    #[test]
    fn the_dropdown_marks_the_current_option() {
        let html = dd_select(
            &json!({ "id": "set-seek", "value": 10, "options": [[5, "5 секунд"], [10, "10 секунд"]] }),
        );
        assert!(html.contains("<input type=\"hidden\" id=\"set-seek\" value=\"10\">"));
        assert!(html.contains("<span class=\"dd-value\">10 секунд</span>"));
        assert!(html.contains(
            "<button class=\"dd-opt active\" type=\"button\" role=\"option\" data-value=\"10\">"
        ));
        assert!(html.contains(
            "<button class=\"dd-opt\" type=\"button\" role=\"option\" data-value=\"5\">"
        ));
        let empty = dd_select(&json!({ "options": [] }));
        assert!(empty.contains("<input type=\"hidden\" value=\"\">"));
        assert!(empty.contains("<span class=\"dd-value\"></span>"));
    }

    #[test]
    fn skeletons_hold_the_layout_before_data_arrives() {
        assert_eq!(skeleton_home().matches("sk-card").count(), 8 * 3);
        assert_eq!(skeleton_grid().matches("sk-poster").count(), 18);
        assert!(skeleton_home().starts_with("<div class=\"page\">"));
        assert!(skeleton_grid().contains("<div class=\"grid\">"));
    }

    #[test]
    fn the_home_page_puts_the_hero_first_then_the_rows() {
        let html = home_page(&json!({
            "hero": { "id": 9, "name": "Дюна", "poster": "p.jpg", "year": 2021, "type": 1, "quality": "1080p" },
            "heroGenres": ["Фантастика", "Драма", "Приключения", "Лишний"],
            "heroDesc": "Песок и черви",
            "continue": [{ "id": 3, "title": "Титан", "season": 1, "episode": 2, "episodeTitle": "Пилот", "position": 10, "duration": 40 }],
            "rows": [{ "title": "Новинки", "more": "#/catalog/all", "items": [{ "id": 4, "name": "A", "fav": true }] }]
        }));
        assert!(html.starts_with("<div class=\"page\"><div class=\"hero fx-host\" data-fx-surface>"));
        assert!(html.contains("<div class=\"hero-kicker\">Новинка · фильм</div>"));
        assert!(html.contains("<span>Фантастика · Драма · Приключения</span>"));
        assert!(html.contains("<div class=\"hero-desc\">Песок и черви</div>"));
        assert!(html.contains("data-action=\"play\" data-id=\"9\""));
        assert!(html.contains("data-cont-season=\"1\" data-cont-episode=\"2\" data-cont-title=\"Пилот\""));
        assert!(html.contains("Серия 2 · Пилот"));
        assert!(html.contains("<i style=\"width:25%\"></i>"));
        assert!(html.contains("<div class=\"section-title\">Новинки</div>"));
        assert!(!html.contains("Лишний"));
    }

    #[test]
    fn the_library_tabs_count_their_rows() {
        let html = library_page(&json!({
            "active": "favorites",
            "continue": [],
            "favorites": [{ "id": 5, "title": "Дюна", "poster": "p.jpg", "year": 2021, "type": 1 }],
            "history": []
        }));
        assert!(html.contains("Продолжить (0)"));
        assert!(html.contains(
            "<button class=\"chip active\" data-action=\"lib-tab\" data-key=\"favorites\">Избранное (1)</button>"
        ));
        assert!(html.contains("data-action=\"unfav\""));
        assert!(!html.contains("Очистить историю"));
    }

    #[test]
    fn an_empty_history_explains_itself() {
        let html = library_page(&json!({ "active": "history", "history": [] }));
        assert!(html.contains("История пуста"));
        assert!(!html.contains("clear-history"));
        let filled = library_page(&json!({ "active": "history", "history": [{ "id": 1, "title": "A" }] }));
        assert!(filled.contains("data-action=\"clear-history\""));
        assert!(filled.contains("data-action=\"forget-history\""));
    }

    #[test]
    fn settings_page_keeps_every_control_id_the_wiring_expects() {
        let html = settings_page(&json!({
            "s": { "profileName": "Ваня", "theme": "warm", "bgEffect": "dots", "bgIntensity": 60, "preferDash": true },
            "info": { "version": "0.5.29", "electron": "33.0.0" },
            "flash": "Сохранено",
            "official": null,
            "acc": { "name": "Ваня", "email": "v@example.com" }
        }));
        for id in [
            "acc-email", "acc-pass", "acc-login", "acc-register", "acc-code", "acc-export",
            "acc-copy", "acc-import", "acc-status", "acc-import-status", "profile-name",
            "profile-avatar", "profile-save", "profile-file", "profile-reset", "profile-status",
            "set-base", "set-base-save", "set-base-test", "set-base-active", "base-status",
            "theme-chips", "theme-picker", "theme-preview", "theme-hex", "theme-hue", "theme-sat",
            "theme-depth", "bgeffect-chips", "set-bgintensity", "nav-config", "set-quality", "set-seek",
        ] {
            assert!(html.contains(&format!("id=\"{id}\"")), "missing {id}");
        }
        assert!(html.contains("Локальные данные Nitrate сохранены для <b>v@example.com</b>"));
        assert!(html.contains("<button class=\"chip theme-chip active\" data-theme=\"warm\">"));
        assert!(html.contains("<button class=\"chip active\" data-bgeffect=\"dots\">Точки</button>"));
        assert!(html.contains("value=\"60\" style=\"width:100%\""));
        assert!(html.contains("<div class=\"settings-flash\"><svg class=\"icon sm\""));
        assert!(html.contains("версия 0.5.29 · Electron 33.0.0"));
        assert!(html.contains("<button class=\"switch on\" data-toggle=\"preferDash\">"));
        assert!(html.contains("<button class=\"switch on\" data-toggle=\"autoNext\">"));
        assert!(html.contains("<button class=\"switch on\" data-toggle=\"discordRpc\">"));
        let disabled = settings_page(&json!({ "s": { "discordRpc": false }, "info": {}, "flash": "", "official": null, "acc": null }));
        assert!(disabled.contains("<button class=\"switch\" data-toggle=\"discordRpc\">"));
    }

    #[test]
    fn continue_cards_show_canonical_episode_and_keep_raw_identity() {
        let entry = json!({
            "id": "83906", "title": "Декстер: Воскрешение", "poster": "", "year": 2025, "type": 3,
            "season": 2, "episode": 3, "displayEpisode": "2", "episodeTitle": "Fallen",
            "position": 10, "duration": 100
        });
        let card = continue_card(&entry);
        assert!(card.contains("data-cont-episode=\"3\""), "raw episode stays the progress key: {card}");
        assert!(card.contains("Серия 2 · Fallen"), "canonical episode is shown: {card}");
        let library = library_continue_card(&entry);
        assert!(library.contains("S2 E2"), "library badge follows canonical numbering: {library}");
        assert!(library.contains("Fallen"));
    }

    #[test]
    fn a_signed_in_account_hides_the_login_form() {
        let html = settings_page(&json!({
            "s": {},
            "info": {},
            "official": { "name": "", "email": "a@b.c" },
            "acc": null,
            "flash": ""
        }));
        assert!(html.contains("id=\"acc-logout\""));
        assert!(!html.contains("id=\"acc-login\""));
        assert!(!html.contains("account-local"));
        assert!(html.contains("<div class=\"account-avatar\">A</div>"));
        assert!(html.contains("Синхронизация включена"));
        assert!(!html.contains("settings-flash"));
    }

    #[test]
    fn nav_rows_follow_the_saved_order_and_hide_sections() {
        let html = nav_rows(&json!({ "navOrder": ["library", "home"], "navHidden": ["films"] }));
        let home = html.find("data-nav-row=\"home\"").expect("home row");
        let library = html.find("data-nav-row=\"library\"").expect("library row");
        assert!(library < home);
        assert!(html.contains(
            "data-nav-toggle=\"films\"  aria-label=\"Показывать Фильмы\""
        ));
        assert!(html.contains("<span class=\"nav-config-name\">Главная<small>всегда сверху</small></span>"));
        assert!(html.contains("data-nav-toggle=\"home\" disabled aria-label=\"Показывать Главная\""));
        assert!(html.contains("<svg class=\"icon sm\" aria-hidden=\"true\"><use href=\"#i-heart\"/></svg>"));
        let defaults = nav_rows(&json!({}));
        assert!(defaults.contains("data-nav-toggle=\"cartoons\"  aria-label=\"Показывать Мультфильмы\""));
        assert!(defaults.contains("data-nav-toggle=\"films\"  aria-label=\"Показывать Фильмы\""));
    }

    #[test]
    fn settings_tabs_split_panels_and_keep_integration_accounts() {
        let design = settings_page(&json!({
            "s": { "contentSource": "lift" },
            "info": {},
            "tab": "design"
        }));
        assert!(design.contains("class=\"settings-tabs\""));
        assert!(design.contains("data-settings-tab=\"design\""));
        assert!(design.contains("data-settings-panel=\"design\" role=\"tabpanel\">"));
        assert!(design.contains("data-settings-panel=\"integrations\" role=\"tabpanel\" hidden>"));
        assert!(design.contains("id=\"source-lift\""));
        assert!(design.contains("id=\"source-zona\""));
        assert!(design.contains("id=\"zona-email\""));
        assert!(design.contains("id=\"zona-login\""));
        assert!(design.contains("id=\"account-card\""));
        assert!(design.contains("id=\"source-status\" class=\"setting-value\">Активный источник: Lift"));

        let zona = settings_page(&json!({
            "s": { "contentSource": "zona" },
            "info": {},
            "tab": "integrations",
            "zona": { "name": "Вася", "email": "z@example.com" }
        }));
        assert!(zona.contains("data-settings-panel=\"integrations\" role=\"tabpanel\">"));
        assert!(zona.contains("data-settings-panel=\"design\" role=\"tabpanel\" hidden>"));
        assert!(zona.contains("id=\"zona-logout\""));
        assert!(!zona.contains("id=\"zona-login\""));
        assert!(zona.contains("Активный источник: Zona"));
    }
}
