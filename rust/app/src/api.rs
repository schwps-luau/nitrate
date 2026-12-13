//! Network side of the app: catalog API, official account API, allowlisted
//! JSON lookups and media probes. Ported from `main.js`; the response shapes
//! are part of the IPC contract, so they stay identical.

use std::env;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use url::Url;

use crate::state::Store;

pub const DEFAULT_BASE: &str = "https://api.faphz.com";
const KNOWN_BASES: [&str; 2] = ["https://api.faphz.com", "https://veve.ws"];
const UA: &str = "Nitrate/0.4.0 (Windows; desktop)";
const BASE_TTL: Duration = Duration::from_secs(600);
const JSON_HOSTS: [&str; 3] = ["api.tvmaze.com", "en.wikipedia.org", "ru.wikipedia.org"];

pub struct Api {
    client: reqwest::Client,
    official_base: String,
    /// Resolved catalog base and when it was verified.
    base: std::sync::Mutex<Option<(String, Instant)>>,
}

struct Fetch {
    status: u16,
    ok: bool,
    data: Value,
}

impl Api {
    pub fn new() -> Api {
        let client = reqwest::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("http client");
        let official_base = env::var("NITRATE_OFFICIAL_BASE")
            .ok()
            .map(|value| value.trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "https://api.liftw.ws".to_string());
        Api {
            client,
            official_base,
            base: std::sync::Mutex::new(None),
        }
    }

    /* ------------------------------------------------------------- catalog */

    pub async fn request(&self, store: &Store, payload: Value) -> Value {
        let path = string_field(&payload, "path").unwrap_or_else(|| "/".to_string());
        let method = string_field(&payload, "method").unwrap_or_else(|| "GET".to_string());
        let body = payload.get("body").cloned().filter(|value| !value.is_null());
        let pinned = payload
            .get("base")
            .and_then(Value::as_str)
            .and_then(normalize_base);
        let started = Instant::now();

        let mut target = match pinned.clone() {
            Some(base) => base,
            None => self.resolve(store, false).await,
        };

        match self
            .fetch_json(&join(&target, &path), &method, body.as_ref(), &[], None)
            .await
        {
            Ok(result) if result.status >= 500 && pinned.is_none() => {
                target = self.resolve(store, true).await;
                match self
                    .fetch_json(&join(&target, &path), &method, body.as_ref(), &[], None)
                    .await
                {
                    Ok(result) => success_body(result, &target, started),
                    Err(error) => error_body(&error, &target),
                }
            }
            Ok(result) => success_body(result, &target, started),
            Err(error) => {
                if pinned.is_some() {
                    return error_body(&error, &target);
                }
                target = self.resolve(store, true).await;
                match self
                    .fetch_json(&join(&target, &path), &method, body.as_ref(), &[], None)
                    .await
                {
                    Ok(result) => success_body(result, &target, started),
                    Err(error) => error_body(&error, &target),
                }
            }
        }
    }

    pub async fn current_base(&self, store: &Store) -> String {
        self.resolve(store, false).await
    }

    pub async fn set_base(&self, store: &Store, value: Value) -> Value {
        let normalized = value.as_str().and_then(normalize_base);
        if let Some(base) = normalized {
            self.remember(&base);
            let ok = self.probe_base(&base).await;
            return json!({ "ok": ok, "base": base });
        }
        *self.lock_base() = None;
        let base = self.resolve(store, true).await;
        json!({ "ok": true, "base": base })
    }

    async fn resolve(&self, store: &Store, force: bool) -> String {
        let preferred = store
            .nested_string("settings", "apiBase")
            .and_then(|value| normalize_base(&value));

        let cached = self.lock_base().clone();
        if !force {
            if let Some((base, at)) = cached.as_ref() {
                if at.elapsed() < BASE_TTL {
                    return base.clone();
                }
            }
        }

        let mut candidates: Vec<String> = Vec::with_capacity(4);
        if let Some(base) = cached.as_ref().map(|(base, _)| base.clone()) {
            candidates.push(base);
        }
        if let Some(base) = preferred.clone() {
            if !candidates.contains(&base) {
                candidates.push(base);
            }
        }
        for base in KNOWN_BASES {
            let base = base.to_string();
            if !candidates.contains(&base) {
                candidates.push(base);
            }
        }

        for candidate in candidates {
            if self.probe_base(&candidate).await {
                self.remember(&candidate);
                return candidate;
            }
        }

        let fallback = preferred.unwrap_or_else(|| DEFAULT_BASE.to_string());
        self.remember(&fallback);
        fallback
    }

    async fn probe_base(&self, base: &str) -> bool {
        let url = join(base, "/genre");
        matches!(
            self.fetch_json(&url, "GET", None, &[], Some(Duration::from_secs(15)))
                .await,
            Ok(result) if result.status == 200
        )
    }

    fn remember(&self, base: &str) {
        *self.lock_base() = Some((base.to_string(), Instant::now()));
    }

    fn lock_base(&self) -> std::sync::MutexGuard<'_, Option<(String, Instant)>> {
        self.base
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /* ------------------------------------------------------------ official */

    pub async fn official(&self, payload: Value) -> Value {
        let path = string_field(&payload, "path").unwrap_or_else(|| "/".to_string());
        let method = string_field(&payload, "method").unwrap_or_else(|| "GET".to_string());
        let body = payload.get("body").cloned().filter(|value| !value.is_null());
        let token = string_field(&payload, "token").unwrap_or_default();
        let mut headers = Vec::new();
        if !token.is_empty() {
            headers.push(("Authorization".to_string(), format!("Bearer {token}")));
        }
        let url = join(&self.official_base, &path);
        match self
            .fetch_json(&url, &method, body.as_ref(), &headers, Some(Duration::from_secs(15)))
            .await
        {
            Ok(result) => json!({ "status": result.status, "ok": result.ok, "data": result.data }),
            Err(error) => json!({ "ok": false, "status": 0, "data": null, "error": error }),
        }
    }

    /* ---------------------------------------------------------- json:get */

    pub async fn json_get(&self, payload: Value) -> Value {
        let raw = string_field(&payload, "url").unwrap_or_default();
        let timeout_ms = payload
            .get("timeoutMs")
            .and_then(Value::as_f64)
            .unwrap_or(8000.0);
        let timeout = Duration::from_millis(timeout_ms.clamp(1500.0, 15000.0) as u64);
        let Ok(parsed) = Url::parse(&raw) else {
            return json!({ "ok": false, "status": 0, "data": null, "error": "bad url" });
        };
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return json!({ "ok": false, "status": 0, "data": null, "error": "bad url" });
        }
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        if !JSON_HOSTS.contains(&host.as_str()) {
            return json!({ "ok": false, "status": 0, "data": null, "error": "host not allowed" });
        }
        match self
            .fetch_json(&raw, "GET", None, &[], Some(timeout))
            .await
        {
            Ok(result) => json!({ "status": result.status, "ok": result.ok, "data": result.data }),
            Err(error) => json!({ "ok": false, "status": 0, "data": null, "error": error }),
        }
    }

    /* ------------------------------------------------------------- probes */

    /// Resolves with the first mirror that answers, so one dead host cannot
    /// delay playback until its own timeout expires.
    pub async fn probe_streams(&self, urls: Value) -> Value {
        let list: Vec<String> = urls
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|url| is_http(url))
                    .take(6)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if list.is_empty() {
            return Value::Array(Vec::new());
        }

        let mut tasks = tokio::task::JoinSet::new();
        for (index, url) in list.into_iter().enumerate() {
            tasks.spawn(async move { (index, probe_one(url).await) });
        }

        let mut results: Vec<Option<Value>> = vec![None; tasks.len()];
        while let Some(joined) = tasks.join_next().await {
            let Ok((index, (entry, ok))) = joined else {
                continue;
            };
            if let Some(slot) = results.get_mut(index) {
                *slot = Some(entry);
            }
            if ok {
                break;
            }
        }
        tasks.abort_all();
        Value::Array(results.into_iter().flatten().collect())
    }

    /* -------------------------------------------------------------- plumbing */

    async fn fetch_json(
        &self,
        url: &str,
        method: &str,
        body: Option<&Value>,
        headers: &[(String, String)],
        timeout: Option<Duration>,
    ) -> Result<Fetch, String> {
        let method = reqwest::Method::from_bytes(method.to_ascii_uppercase().as_bytes())
            .unwrap_or(reqwest::Method::GET);
        let mut request = self
            .client
            .request(method, url)
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(body) = body {
            let bytes = serde_json::to_vec(body).map_err(|error| error.to_string())?;
            request = request
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(bytes);
        }
        for (name, value) in headers {
            request = request.header(name.as_str(), value.as_str());
        }
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }

        let response = request.send().await.map_err(|error| error.to_string())?;
        let status = response.status();
        let text = response.text().await.map_err(|error| error.to_string())?;
        let data = serde_json::from_str(&text).unwrap_or(Value::String(text));
        Ok(Fetch {
            status: status.as_u16(),
            ok: status.is_success(),
            data,
        })
    }
}

async fn probe_one(url: String) -> (Value, bool) {
    let started = Instant::now();
    let client = match reqwest::Client::builder()
        .user_agent(UA)
        .connect_timeout(Duration::from_secs(4))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return (
                json!({ "url": url, "ok": false, "status": 0, "error": error.to_string(), "ms": 0 }),
                false,
            )
        }
    };
    match client
        .get(&url)
        .header(reqwest::header::ACCEPT, "*/*")
        .timeout(Duration::from_secs(4))
        .send()
        .await
    {
        Ok(response) => {
            let status = response.status().as_u16();
            let ok = response.status().is_success() || status == 206;
            (
                json!({ "url": url, "ok": ok, "status": status, "ms": started.elapsed().as_millis() as u64 }),
                ok,
            )
        }
        Err(error) => (
            json!({
                "url": url,
                "ok": false,
                "status": 0,
                "error": error.to_string(),
                "ms": started.elapsed().as_millis() as u64
            }),
            false,
        ),
    }
}

fn success_body(result: Fetch, base: &str, started: Instant) -> Value {
    json!({
        "status": result.status,
        "ok": result.ok,
        "data": result.data,
        "base": base,
        "ms": started.elapsed().as_millis() as u64
    })
}

fn error_body(error: &str, base: &str) -> Value {
    json!({ "ok": false, "status": 0, "data": null, "error": error, "base": base })
}

fn string_field(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn is_http(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn join(base: &str, path: &str) -> String {
    if path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}

/// Trim, drop trailing slashes, default to https, keep origin + non-root path.
pub fn normalize_base(value: &str) -> Option<String> {
    let trimmed = value.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let with_scheme = if trimmed.to_ascii_lowercase().starts_with("http://")
        || trimmed.to_ascii_lowercase().starts_with("https://")
    {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).ok()?;
    let host = parsed.host_str()?;
    let origin = match parsed.port() {
        Some(port) => format!("{}://{}:{}", parsed.scheme(), host, port),
        None => format!("{}://{}", parsed.scheme(), host),
    };
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        Some(origin)
    } else {
        Some(format!("{origin}{path}"))
    }
}
