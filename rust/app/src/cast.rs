//! Episode cast resolution.
//!
//! Ported from the renderer's `episodeCastFor` chain in `src/app.js`. The
//! catalogue only knows a title-wide cast, so the per-episode billing block
//! comes from IMDb's public GraphQL: title search, episode list, credits, then
//! one Wikidata round trip for Russian labels and portraits.
//!
//! Why Rust: the renderer ran those four hops one after another on the UI
//! thread's event loop, and the title search alone is a round trip per name
//! variant. Here the name variants are searched concurrently, the resolved
//! graph is cached on disk between launches, and the UI thread never waits.
//!
//! The renderer keeps the catalogue matching: it already holds
//! `info.people.actors`, and matching 19 credits against it costs nothing.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::state::data_dir;

const GQL: &str = "https://api.graphql.imdb.com/";
const SPARQL: &str = "https://query.wikidata.org/sparql";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Nitrate/0.6";
const TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS: u64 = 3 * 24 * 60 * 60 * 1000;
const ACTOR_LIMIT: usize = 60;

const SERIES_TYPES: [&str; 2] = ["tvSeries", "tvMiniSeries"];
const FILM_TYPES: [&str; 5] = ["movie", "tvMovie", "short", "video", "tvSpecial"];

pub struct Cast {
    client: reqwest::Client,
    cache: Mutex<Cache>,
    dir: PathBuf,
}

#[derive(Default)]
struct Cache {
    series: HashMap<String, Value>,
    episodes: HashMap<String, Value>,
    credits: HashMap<String, Value>,
    names: HashMap<String, Value>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A cache row is `{ "at": <ms>, ... }`; a miss is stored with an older `at`
/// so it is retried after three days instead of thirty.
fn fresh(entry: &Value) -> bool {
    entry
        .get("at")
        .and_then(Value::as_u64)
        .map(|at| at + TTL_MS > now_ms())
        .unwrap_or(false)
}

impl Cast {
    pub fn new() -> Cast {
        let dir = data_dir();
        let cache = load_cache(&dir);
        let client = reqwest::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("http client");
        Cast {
            client,
            cache: Mutex::new(cache),
            dir,
        }
    }

    /// Resolve the billing block of one episode (or of a film).
    ///
    /// Returns `{ imdb, episodeImdb, credits: [...], names: { id: {...} } }`,
    /// or `null` when IMDb has nothing usable — the caller then keeps its own
    /// catalogue-wide fallback.
    pub async fn resolve(&self, payload: Value) -> Value {
        let title = string_field(&payload, "title");
        let origin = string_field(&payload, "originName");
        let id = string_field(&payload, "id").unwrap_or_default();
        let year = payload.get("year").and_then(Value::as_u64).unwrap_or(0) as i64;
        let is_series = payload
            .get("isSeries")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let season = payload.get("season").and_then(Value::as_u64).unwrap_or(0) as i64;
        let episode = payload.get("episode").and_then(Value::as_u64).unwrap_or(0) as i64;

        let mut terms: Vec<String> = Vec::with_capacity(2);
        for term in [origin.clone(), title.clone()].into_iter().flatten() {
            let term = term.trim().to_string();
            if !term.is_empty() && !terms.contains(&term) {
                terms.push(term);
            }
        }
        if terms.is_empty() {
            return Value::Null;
        }

        let imdb = match self.title_id(&id, &terms, year, is_series).await {
            Some(id) => id,
            None => return Value::Null,
        };

        let mut tt = imdb.clone();
        let mut credit_year = year;
        if is_series {
            let (season_imdb, season_year) = match self.episode_id(&imdb, season, episode).await {
                Some(found) => found,
                None => return Value::Null,
            };
            tt = season_imdb;
            if season_year > 0 {
                credit_year = season_year;
            }
        }

        let credits = self.credits(&tt).await;
        if credits.is_empty() {
            return Value::Null;
        }

        let ids: Vec<String> = credits
            .iter()
            .filter_map(|c| c.get("imdb").and_then(Value::as_str).map(str::to_string))
            .collect();
        let names = self.names(&ids).await;

        json!({
            "imdb": imdb,
            "episodeImdb": tt,
            "year": credit_year,
            "credits": credits,
            "names": names
        })
    }

    /* ------------------------------------------------------------------ IMDb */

    async fn title_id(&self, key: &str, terms: &[String], year: i64, is_series: bool) -> Option<String> {
        /* Titles without a catalogue id still need a stable cache key. */
        let key = if key.is_empty() {
            norm_name(terms.first().map(String::as_str).unwrap_or(""))
        } else {
            key.to_string()
        };
        let cache_key = format!("{key}|{}", if is_series { "s" } else { "f" });
        if let Some(entry) = self.cached("series", &cache_key) {
            return entry
                .get("imdb")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
        }

        /* First term first: the original title is the usual hit, and racing
           both variants made the common case pay for the second request. */
        let wanted: &[&str] = if is_series { &SERIES_TYPES } else { &FILM_TYPES };
        let queries: Vec<String> = terms
            .iter()
            .map(|term| {
                format!(
                    "query {{ mainSearch(first: 10, options: {{ searchTerm: {}, type: TITLE }}) \
                     {{ edges {{ node {{ entity {{ ... on Title {{ id titleText {{ text }} releaseYear {{ year }} titleType {{ id }} }} }} }} }} }} }}",
                    gql_string(term)
                )
            })
            .collect();
        let mut results: Vec<Value> = Vec::with_capacity(queries.len());
        for query in &queries {
            results.push(self.gql(query, None).await);
        }

        for (index, result) in results.iter().enumerate() {
            let mut best = String::new();
            let mut best_score: i64 = 0;
            for edge in search_edges(result) {
                let Some(entity) = edge.get("node").and_then(|n| n.get("entity")) else {
                    continue;
                };
                let Some(id) = entity.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let type_id = entity
                    .get("titleType")
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !wanted.contains(&type_id) {
                    continue;
                }
                let name = norm_name(
                    entity
                        .get("titleText")
                        .and_then(|t| t.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                );
                let want = norm_name(&terms[index]);
                let mut score: i64 = 40;
                if !name.is_empty() && name == want {
                    score += 35;
                } else if !name.is_empty() && !want.is_empty() && (name.contains(&want) || want.contains(&name)) {
                    score += 12;
                } else {
                    score -= 25;
                }
                let found_year = entity
                    .get("releaseYear")
                    .and_then(|y| y.get("year"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                if found_year > 0 && year > 0 {
                    let diff = (found_year - year).abs();
                    if diff == 0 {
                        score += 25;
                    } else if diff <= 1 {
                        score += 10;
                    } else {
                        score -= 30;
                    }
                }
                score += (10 - index as i64).max(0);
                if score > best_score {
                    best_score = score;
                    best = id.to_string();
                }
            }
            if !best.is_empty() && best_score >= 60 {
                self.remember("series", &cache_key, json!({ "imdb": best, "at": now_ms() }));
                return Some(best);
            }
        }

        self.remember(
            "series",
            &cache_key,
            json!({ "imdb": "", "at": now_ms().saturating_sub(TTL_MS - MISS_TTL_MS) }),
        );
        None
    }

    async fn episode_id(&self, imdb: &str, season: i64, episode: i64) -> Option<(String, i64)> {
        let list = self.episode_list(imdb).await;
        list.iter()
            .find(|row| {
                row.get("season").and_then(Value::as_i64) == Some(season)
                    && row.get("episode").and_then(Value::as_i64) == Some(episode)
            })
            .and_then(|row| {
                let id = row.get("imdb").and_then(Value::as_str)?.to_string();
                let year = row.get("year").and_then(Value::as_i64).unwrap_or(0);
                Some((id, year))
            })
    }

    async fn episode_list(&self, imdb: &str) -> Vec<Value> {
        if let Some(entry) = self.cached("episodes", imdb) {
            return entry
                .get("list")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
        }
        let mut out: Vec<Value> = Vec::new();
        let mut cursor = String::new();
        for _ in 0..6 {
            let after = if cursor.is_empty() {
                String::new()
            } else {
                format!(", after: {}", gql_string(&cursor))
            };
            let query = format!(
                "query {{ title(id: {}) {{ episodes {{ episodes(first: 250{}) \
                 {{ total pageInfo {{ hasNextPage endCursor }} edges {{ node {{ id releaseDate {{ year }} \
                 series {{ episodeNumber {{ episodeNumber seasonNumber }} }} }} }} }} }} }} }}",
                gql_string(imdb),
                after
            );
            let data = self.gql(&query, None).await;
            let conn = data
                .get("title")
                .and_then(|t| t.get("episodes"))
                .and_then(|e| e.get("episodes"));
            let Some(conn) = conn else {
                break;
            };
            for edge in conn.get("edges").and_then(Value::as_array).cloned().unwrap_or_default() {
                let node = edge.get("node").cloned().unwrap_or(Value::Null);
                let id = node.get("id").and_then(Value::as_str).unwrap_or("");
                let num = node
                    .get("series")
                    .and_then(|s| s.get("episodeNumber"))
                    .cloned()
                    .unwrap_or(Value::Null);
                let season = num.get("seasonNumber").and_then(Value::as_i64).unwrap_or(-1);
                let episode = num.get("episodeNumber").and_then(Value::as_i64).unwrap_or(-1);
                if id.is_empty() || season < 0 || episode < 0 {
                    continue;
                }
                out.push(json!({
                    "imdb": id,
                    "season": season,
                    "episode": episode,
                    "year": node.get("releaseDate").and_then(|d| d.get("year")).and_then(Value::as_i64).unwrap_or(0)
                }));
            }
            let info = conn.get("pageInfo").cloned().unwrap_or(Value::Null);
            let next = info.get("hasNextPage").and_then(Value::as_bool).unwrap_or(false);
            let cursor_next = info
                .get("endCursor")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !next || cursor_next.is_empty() {
                break;
            }
            cursor = cursor_next;
        }
        if out.is_empty() {
            return out;
        }
        self.remember("episodes", imdb, json!({ "at": now_ms(), "list": out.clone() }));
        out
    }

    async fn credits(&self, tt: &str) -> Vec<Value> {
        if let Some(entry) = self.cached("credits", tt) {
            return entry
                .get("list")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
        }
        let query = format!(
            "query {{ title(id: {}) {{ credits(first: 100, filter: {{ categories: [\"actor\", \"actress\"] }}) \
             {{ edges {{ node {{ name {{ id nameText {{ text }} primaryImage {{ url width height }} }} \
             ... on Cast {{ characters {{ name }} }} }} }} }} }} }}",
            gql_string(tt)
        );
        let data = self.gql(&query, None).await;
        let mut list: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        let edges = data
            .get("title")
            .and_then(|t| t.get("credits"))
            .and_then(|c| c.get("edges"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for edge in edges {
            let node = edge.get("node").cloned().unwrap_or(Value::Null);
            let name = node.get("name").cloned().unwrap_or(Value::Null);
            let id = name.get("id").and_then(Value::as_str).unwrap_or("");
            if id.is_empty() || seen.iter().any(|s| s == id) {
                continue;
            }
            seen.push(id.to_string());
            let characters: Vec<String> = node
                .get("characters")
                .and_then(Value::as_array)
                .map(|rows| {
                    rows.iter()
                        .filter_map(|c| c.get("name").and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            /* Only a curated portrait counts: a wide still crops into a
               stranger's shoulder, so it is left for the year-matched search. */
            let primary = name.get("primaryImage").cloned().unwrap_or(Value::Null);
            let width = primary.get("width").and_then(Value::as_u64).unwrap_or(0);
            let height = primary.get("height").and_then(Value::as_u64).unwrap_or(0);
            let portrait = primary.get("url").and_then(Value::as_str).unwrap_or("").to_string();
            let use_portrait = !portrait.is_empty() && (width == 0 || height == 0 || height * 10 >= width * 9);
            list.push(json!({
                "imdb": id,
                "en": name.get("nameText").and_then(|t| t.get("text")).and_then(Value::as_str).unwrap_or(""),
                "character": characters.first().cloned().unwrap_or_default(),
                "characters": characters,
                "img": if use_portrait { portrait } else { String::new() }
            }));
            if list.len() >= ACTOR_LIMIT {
                break;
            }
        }
        if !list.is_empty() {
            self.remember("credits", tt, json!({ "at": now_ms(), "list": list.clone() }));
        }
        list
    }

    /* -------------------------------------------------------------- Wikidata */

    async fn names(&self, ids: &[String]) -> Value {
        let mut missing: Vec<String> = Vec::new();
        for id in ids {
            if id.is_empty() || missing.contains(id) {
                continue;
            }
            if let Some(entry) = self.cached("names", id) {
                if fresh(&entry) {
                    continue;
                }
            }
            missing.push(id.clone());
        }
        if !missing.is_empty() {
            let values = missing
                .iter()
                .take(120)
                .map(|id| gql_string(id))
                .collect::<Vec<_>>()
                .join(" ");
            let query = format!(
                "SELECT ?imdb ?ru ?en ?img WHERE {{ VALUES ?imdb {{ {values} }} \
                 ?p wdt:P345 ?imdb . \
                 OPTIONAL {{ ?p rdfs:label ?ru . FILTER(LANG(?ru) = \"ru\") }} \
                 OPTIONAL {{ ?p rdfs:label ?en . FILTER(LANG(?en) = \"en\") }} \
                 OPTIONAL {{ ?p wdt:P18 ?img }} }}"
            );
            let url = format!("{SPARQL}?format=json&query={}", encode_query(&query));
            let data = match self
                .client
                .get(&url)
                .header(reqwest::header::ACCEPT, "application/sparql-results+json")
                .send()
                .await
            {
                Ok(response) => response.text().await.ok(),
                Err(_) => None,
            };

            let mut found: HashMap<String, Value> = HashMap::new();
            if let Some(text) = data {
                let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                for row in parsed
                    .get("results")
                    .and_then(|r| r.get("bindings"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                {
                    let Some(id) = row.get("imdb").and_then(|i| i.get("value")).and_then(Value::as_str) else {
                        continue;
                    };
                    let entry = found.entry(id.to_string()).or_insert_with(|| {
                        json!({ "ru": "", "en": "", "img": "" })
                    });
                    for (field, key) in [("ru", "ru"), ("en", "en"), ("img", "img")] {
                        let value = row.get(field).and_then(|v| v.get("value")).and_then(Value::as_str);
                        let Some(value) = value else { continue };
                        if entry.get(key).and_then(Value::as_str).unwrap_or("").is_empty() {
                            let cleaned = if key == "img" {
                                value.replacen("http://", "https://", 1)
                            } else {
                                value.to_string()
                            };
                            entry[key] = Value::String(cleaned);
                        }
                    }
                }
            }

            for id in &missing {
                let entry = found
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| json!({ "ru": "", "en": "", "img": "" }));
                let empty = entry.get("ru").and_then(Value::as_str).unwrap_or("").is_empty()
                    && entry.get("en").and_then(Value::as_str).unwrap_or("").is_empty();
                let at = if empty {
                    now_ms().saturating_sub(TTL_MS - MISS_TTL_MS)
                } else {
                    now_ms()
                };
                let mut stored = entry;
                stored["at"] = json!(at);
                self.remember("names", id, stored);
            }
        }

        let mut out = serde_json::Map::new();
        for id in ids {
            if let Some(entry) = self.cached("names", id) {
                out.insert(id.clone(), entry);
            }
        }
        Value::Object(out)
    }

    /* -------------------------------------------------------------- plumbing */

    async fn gql(&self, query: &str, extra: Option<(&str, &str)>) -> Value {
        let body = json!({ "query": query });
        let mut request = self
            .client
            .post(GQL)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header("x-imdb-client-name", "imdb-web-next")
            .header("x-imdb-user-country", "US")
            .header("x-imdb-user-language", "en-US");
        if let Some((name, value)) = extra {
            request = request.header(name, value);
        }
        let Ok(response) = request.json(&body).send().await else {
            return Value::Null;
        };
        let Some(text) = futures_text(response).await else {
            return Value::Null;
        };
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        parsed.get("data").cloned().unwrap_or(Value::Null)
    }

    fn cached(&self, bucket: &str, key: &str) -> Option<Value> {
        let cache = self.cache.lock().ok()?;
        let map = match bucket {
            "series" => &cache.series,
            "episodes" => &cache.episodes,
            "credits" => &cache.credits,
            "names" => &cache.names,
            _ => return None,
        };
        let entry = map.get(key)?.clone();
        if fresh(&entry) {
            Some(entry)
        } else {
            None
        }
    }

    fn remember(&self, bucket: &str, key: &str, value: Value) {
        {
            let Ok(mut cache) = self.cache.lock() else {
                return;
            };
            let map = match bucket {
                "series" => &mut cache.series,
                "episodes" => &mut cache.episodes,
                "credits" => &mut cache.credits,
                "names" => &mut cache.names,
                _ => return,
            };
            map.insert(key.to_string(), value);
        }
        self.save();
    }

    fn save(&self) {
        let snapshot = {
            let Ok(cache) = self.cache.lock() else {
                return;
            };
            json!({
                "v": 1,
                "series": cache.series,
                "episodes": cache.episodes,
                "credits": cache.credits,
                "names": cache.names
            })
        };
        let file = self.dir.join("cast-cache.json");
        let _ = std::fs::write(file, serde_json::to_vec(&snapshot).unwrap_or_default());
    }
}

fn load_cache(dir: &std::path::Path) -> Cache {
    let mut cache = Cache::default();
    let Ok(text) = std::fs::read_to_string(dir.join("cast-cache.json")) else {
        return cache;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return cache;
    };
    for (bucket, target) in [
        ("series", &mut cache.series),
        ("episodes", &mut cache.episodes),
        ("credits", &mut cache.credits),
        ("names", &mut cache.names),
    ] {
        if let Some(map) = parsed.get(bucket).and_then(Value::as_object) {
            for (key, value) in map {
                if fresh(value) {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
    }
    cache
}

async fn futures_text(response: reqwest::Response) -> Option<String> {
    response.text().await.ok()
}

fn search_edges(data: &Value) -> Vec<Value> {
    data.get("mainSearch")
        .and_then(|s| s.get("edges"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn string_field(payload: &Value, key: &str) -> Option<String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn gql_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

/// Fold a name or title the way the renderer does before comparing: case,
/// ё/е, punctuation and spacing must not decide whether a person matches.
fn norm_name(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        match lower {
            'ё' => out.push('е'),
            'a'..='z' | 'а'..='я' | '0'..='9' => out.push(lower),
            _ => {
                if lower.is_alphanumeric() {
                    out.push(lower);
                }
            }
        }
    }
    out
}

fn encode_query(value: &str) -> String {
    let mut out = String::with_capacity(value.len() * 2);
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// Live check: the same episode the smoke test uses (The Mentalist S5E5).
    /// `cargo test resolves_mentalist -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn resolves_mentalist_episode() {
        /* Cold run: no cache file, so every hop pays the network. */
        let _ = std::fs::remove_file(data_dir().join("cast-cache.json"));
        let cast = Cast::new();
        let terms = vec!["The Mentalist".to_string(), "Менталист".to_string()];

        let started = Instant::now();
        let imdb = cast.title_id("454", &terms, 2008, true).await;
        println!("stage title   {} ms ({:?})", started.elapsed().as_millis(), imdb);

        let started = Instant::now();
        let list = cast.episode_list(imdb.as_deref().unwrap_or("")).await;
        let hit = cast.episode_id(imdb.as_deref().unwrap_or(""), 5, 5).await;
        println!(
            "stage episodes {} ms, {} rows, {:?}",
            started.elapsed().as_millis(),
            list.len(),
            hit
        );

        let started = Instant::now();
        let credits = if let Some((tt, _)) = hit.clone() {
            cast.credits(&tt).await
        } else {
            Vec::new()
        };
        println!("stage credits  {} ms, {} rows", started.elapsed().as_millis(), credits.len());

        let started = Instant::now();
        let ids: Vec<String> = credits
            .iter()
            .filter_map(|c| c.get("imdb").and_then(Value::as_str).map(str::to_string))
            .collect();
        let names = cast.names(&ids).await;
        println!(
            "stage names    {} ms, {} ids",
            started.elapsed().as_millis(),
            names.as_object().map(|m| m.len()).unwrap_or(0)
        );

        let started = Instant::now();
        let out = cast
            .resolve(json!({
                "id": "454",
                "title": "Менталист",
                "originName": "The Mentalist",
                "year": 2008,
                "isSeries": true,
                "season": 5,
                "episode": 5
            }))
            .await;
        println!("warm resolve   {} ms", started.elapsed().as_millis());

        let credits = out
            .get("credits")
            .and_then(Value::as_array)
            .map(|rows| rows.len())
            .unwrap_or(0);
        println!(
            "credits {}, episode {}",
            credits,
            out.get("episodeImdb").and_then(Value::as_str).unwrap_or("-")
        );

        assert!(credits >= 10, "credits {credits}");
        assert_eq!(
            out.get("episodeImdb").and_then(Value::as_str),
            hit.as_ref().map(|(tt, _)| tt.as_str())
        );
    }
}

