//! On-disk state, kept byte-compatible with the Electron build.
//!
//! Location: `%APPDATA%\Nitrate` (`NITRATE_USER_DATA` overrides it for tests).
//! Files: `state.json`, plus later `window-state.json` / `pip-state.json`.
//! Writes are atomic (`*.tmp` + rename) and pretty-printed with two spaces,
//! exactly like `JSON.stringify(value, null, 2)` in `main.js`.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde_json::{Map, Value};

pub struct Store {
    dir: PathBuf,
    state: Mutex<Value>,
}

impl Store {
    pub fn load() -> Store {
        let dir = data_dir();
        migrate(&dir);
        let state = read_json(&dir.join("state.json")).unwrap_or_else(empty_object);
        Store {
            dir,
            state: Mutex::new(state),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn get(&self) -> Value {
        self.lock().clone()
    }

    pub fn set(&self, next: Value) -> Value {
        let mut guard = self.lock();
        *guard = next;
        write_json(&self.dir.join("state.json"), &guard);
        guard.clone()
    }

    /// Shallow merge of top-level keys, same as spreading `patch` over the
    /// current object in `store:patch`.
    pub fn patch(&self, patch: Value) -> Value {
        let mut guard = self.lock();
        if let (Some(current), Some(patch)) = (guard.as_object_mut(), patch.as_object()) {
            for (key, value) in patch {
                current.insert(key.clone(), value.clone());
            }
        }
        write_json(&self.dir.join("state.json"), &guard);
        guard.clone()
    }

    /// String at `key.key`, if the stored state has one.
    pub fn nested_string(&self, first: &str, second: &str) -> Option<String> {
        self.lock()
            .get(first)?
            .get(second)?
            .as_str()
            .map(str::to_string)
    }

    fn lock(&self) -> MutexGuard<'_, Value> {
        self.state.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}

pub fn data_dir() -> PathBuf {
    if let Some(dir) = env::var_os("NITRATE_USER_DATA") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    let appdata = env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    appdata.join("Nitrate")
}

/// Older builds stored everything under `%APPDATA%\Lift` and `%APPDATA%\Seans`.
fn migrate(dir: &Path) {
    let target = dir.join("state.json");
    if target.exists() {
        return;
    }
    let Some(appdata) = target.parent().and_then(Path::parent) else {
        return;
    };
    for legacy in ["Seans", "Lift"] {
        let source = appdata.join(legacy).join("state.json");
        if source.exists() {
            if fs::create_dir_all(dir).is_ok() && fs::copy(&source, &target).is_ok() {
                return;
            }
        }
    }
}

pub fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_json(path: &Path, value: &Value) {
    write_with(path, value, serde_json::to_vec_pretty(value))
}

/// `JSON.stringify(value)` without indentation, used by `window-state.json`
/// and `pip-state.json` in the Electron build.
pub fn write_json_compact(path: &Path, value: &Value) {
    write_with(path, value, serde_json::to_vec(value))
}

fn write_with(path: &Path, _value: &Value, bytes: Result<Vec<u8>, serde_json::Error>) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    let Ok(bytes) = bytes else {
        return;
    };
    if fs::write(&tmp, bytes).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

fn empty_object() -> Value {
    Value::Object(Map::new())
}
