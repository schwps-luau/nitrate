#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod cast;
mod state;
mod win32;
mod window;

use std::sync::Arc;

use serde_json::{json, Value};
use tauri::Manager;

use api::Api;
use cast::Cast;
use state::Store;

/// Shared state behind every command.
pub struct App {
    store: Arc<Store>,
    api: Arc<Api>,
    cast: Arc<Cast>,
}

#[tauri::command]
fn store_get(app: tauri::State<'_, App>) -> Value {
    app.store.get()
}

#[tauri::command]
fn store_set(app: tauri::State<'_, App>, payload: Value) -> Value {
    app.store.set(payload)
}

#[tauri::command]
fn store_patch(app: tauri::State<'_, App>, payload: Value) -> Value {
    app.store.patch(payload)
}

#[tauri::command]
async fn api_request(app: tauri::State<'_, App>, payload: Value) -> Result<Value, ()> {
    let (store, api) = (app.store.clone(), app.api.clone());
    Ok(api.request(&store, payload).await)
}

#[tauri::command]
async fn api_base(app: tauri::State<'_, App>) -> Result<String, ()> {
    let (store, api) = (app.store.clone(), app.api.clone());
    Ok(api.current_base(&store).await)
}

#[tauri::command]
async fn api_set_base(app: tauri::State<'_, App>, payload: Value) -> Result<Value, ()> {
    let (store, api) = (app.store.clone(), app.api.clone());
    Ok(api.set_base(&store, payload).await)
}

#[tauri::command]
async fn official_request(app: tauri::State<'_, App>, payload: Value) -> Result<Value, ()> {
    let api = app.api.clone();
    Ok(api.official(payload).await)
}

#[tauri::command]
async fn json_get(app: tauri::State<'_, App>, payload: Value) -> Result<Value, ()> {
    let api = app.api.clone();
    Ok(api.json_get(payload).await)
}

/// Per-episode billing block: title search, episode list, credits, names.
/// The renderer keeps the catalogue matching; this owns the slow chain.
#[tauri::command]
async fn cast_episode(app: tauri::State<'_, App>, payload: Value) -> Result<Value, ()> {
    let cast = app.cast.clone();
    Ok(cast.resolve(payload).await)
}

#[tauri::command]
async fn stream_probe(app: tauri::State<'_, App>, payload: Value) -> Result<Value, ()> {
    let api = app.api.clone();
    let urls = payload.get("urls").cloned().unwrap_or(Value::Array(Vec::new()));
    Ok(api.probe_streams(urls).await)
}

#[tauri::command]
fn open_external(payload: Value) -> bool {
    let Some(url) = payload.as_str().map(str::to_string).or_else(|| {
        payload
            .get("url")
            .and_then(Value::as_str)
            .map(str::to_string)
    }) else {
        return false;
    };
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return false;
    }
    open_url(&url)
}

fn open_url(url: &str) -> bool {
    #[cfg(windows)]
    {
        use std::process::Command;
        Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn()
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        false
    }
}

#[tauri::command]
fn app_info() -> Value {
    json!({
        "name": "Nitrate",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": "win32",
        "electron": Value::Null
    })
}

#[tauri::command]
fn window_control(shell: tauri::State<'_, window::Shell>, payload: Value) {
    let action = payload
        .get("action")
        .and_then(Value::as_str)
        .or_else(|| payload.as_str())
        .unwrap_or("");
    shell.control(action);
}

#[tauri::command]
fn window_toggle_fullscreen(shell: tauri::State<'_, window::Shell>) -> Value {
    shell.toggle_fullscreen()
}

#[tauri::command]
fn window_state(shell: tauri::State<'_, window::Shell>) -> Value {
    shell.state()
}

#[tauri::command]
fn pip_enter(shell: tauri::State<'_, window::Shell>, payload: Value) -> Value {
    shell.pip_enter(payload)
}

#[tauri::command]
fn pip_exit(shell: tauri::State<'_, window::Shell>) -> Value {
    shell.pip_exit()
}

#[tauri::command]
fn pip_top(shell: tauri::State<'_, window::Shell>, payload: Value) -> bool {
    let on = payload
        .get("on")
        .and_then(Value::as_bool)
        .or_else(|| payload.as_bool())
        .unwrap_or(false);
    shell.pip_top(on)
}

#[tauri::command]
fn pip_opacity(shell: tauri::State<'_, window::Shell>, payload: Value) -> f64 {
    let value = payload
        .get("value")
        .and_then(Value::as_f64)
        .or_else(|| payload.as_f64())
        .unwrap_or(1.0);
    shell.pip_opacity(value)
}

#[tauri::command]
fn pip_state(shell: tauri::State<'_, window::Shell>) -> Value {
    shell.pip_state()
}

/// Dev-only in Electron (`webContents.capturePage`). The smoke harness drives
/// WebView2 over CDP instead, so this stays a stub that never lies about a file.
#[tauri::command]
fn dev_screenshot(_payload: Value) -> Value {
    Value::Null
}

fn main() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .manage(App {
            store: Arc::new(Store::load()),
            api: Arc::new(Api::new()),
            cast: Arc::new(Cast::new()),
        })
        .setup(|app| {
            window::install(app.handle().clone())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            store_get,
            store_set,
            store_patch,
            api_request,
            api_base,
            api_set_base,
            official_request,
            json_get,
            cast_episode,
            stream_probe,
            open_external,
            app_info,
            window_control,
            window_toggle_fullscreen,
            window_state,
            pip_enter,
            pip_exit,
            pip_top,
            pip_opacity,
            pip_state,
            dev_screenshot,
        ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running Nitrate");
}
