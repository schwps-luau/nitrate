//! Window shell and compact "picture in picture" mode.
//!
//! Ported from `main.js` (`createWindow`, `window:*`, `pip:*`). Electron's
//! `getNormalBounds()` has no Tauri equivalent, so the normal rectangle is
//! tracked from move/resize events while the window is neither maximized,
//! fullscreen nor compact.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use crate::state::{data_dir, read_json, write_json, write_json_compact};

const SAVE_DEBOUNCE: Duration = Duration::from_millis(400);
const STATE_DEBOUNCE: Duration = Duration::from_millis(80);
const MIN_WIDTH: f64 = 1024.0;
const MIN_HEIGHT: f64 = 640.0;
const PIP_MIN_WIDTH: u32 = 320;
const PIP_MIN_HEIGHT: u32 = 180;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug)]
struct Parked {
    bounds: Rect,
    maximized: bool,
    fullscreen: bool,
    always_on_top: bool,
}

pub struct Shell {
    app: AppHandle,
    normal: Mutex<Rect>,
    parked: Mutex<Option<Parked>>,
    pip_rect: Mutex<Option<Rect>>,
    pip_top: Mutex<bool>,
    pip_opacity: Mutex<f64>,
    applying: AtomicBool,
    closing: AtomicBool,
    quiet: bool,
    save_tx: Sender<()>,
    state_tx: Sender<()>,
}

/* ---------------------------------------------------------------- install */

pub fn install(app: AppHandle) -> tauri::Result<()> {
    let hidden = std::env::var("NITRATE_WINDOW").as_deref() == Ok("hidden");
    let ghost = std::env::var("NITRATE_WINDOW").as_deref() == Ok("ghost");

    let saved = read_json(&data_dir().join("window-state.json"));
    let fitted = saved
        .as_ref()
        .map(|state| fit_window(&app, state))
        .unwrap_or(Fitted {
            rect: Rect {
                x: 0,
                y: 0,
                width: 1440,
                height: 900,
            },
            position: None,
            maximized: false,
            fullscreen: false,
        });

    let mut builder = WebviewWindowBuilder::new(&app, "main", WebviewUrl::App("index.html".into()))
        .title("Nitrate")
        .inner_size(fitted.rect.width as f64, fitted.rect.height as f64)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .decorations(false)
        .visible(false)
        .accept_first_mouse(true);

    if let Some((x, y)) = fitted.position {
        builder = builder.position(x as f64, y as f64);
    }

    /* Show / restore only once the frontend has painted, so the window never
       flashes a white frame; `on_page_load` belongs to the builder in Tauri 2. */
    let page_app = app.clone();
    let restore = fitted;
    builder = builder.on_page_load(move |window, payload| {
        if payload.event() != tauri::webview::PageLoadEvent::Finished {
            return;
        }
        if !hidden {
            if ghost {
                let _ = window.set_skip_taskbar(true);
                crate::win32::set_opacity(&window, 0.0);
                let _ = window.show();
            } else {
                if restore.fullscreen {
                    let _ = window.set_fullscreen(true);
                } else if restore.maximized {
                    let _ = window.maximize();
                }
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        if let Some(shell) = page_app.try_state::<Shell>() {
            shell.emit_state();
        }
    });

    let win = builder.build()?;

    let (save_tx, save_rx) = mpsc::channel::<()>();
    let (state_tx, state_rx) = mpsc::channel::<()>();

    let prefs = read_pip_prefs();

    app.manage(Shell {
        app: app.clone(),
        normal: Mutex::new(fitted.rect),
        parked: Mutex::new(None),
        pip_rect: Mutex::new(prefs.rect),
        pip_top: Mutex::new(prefs.always_on_top),
        pip_opacity: Mutex::new(prefs.opacity),
        applying: AtomicBool::new(false),
        closing: AtomicBool::new(false),
        quiet: hidden || ghost,
        save_tx,
        state_tx,
    });

    spawn_saver(app.clone(), save_rx);
    spawn_state_emitter(app.clone(), state_rx);

    let events = app.clone();
    win.on_window_event(move |event| {
        let Some(shell) = events.try_state::<Shell>() else {
            return;
        };
        match event {
            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                shell.track_bounds();
                shell.schedule_state();
            }
            WindowEvent::CloseRequested { api, .. } => {
                if shell.closing.load(Ordering::SeqCst) {
                    shell.save_now();
                } else {
                    /* Let the renderer flush its last state, then close. The
                       timeout is the safety net for a hung webview. */
                    api.prevent_close();
                    if let Some(win) = events.get_webview_window("main") {
                        let _ = win.emit("app:before-close", json!({}));
                    }
                    let handle = events.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(800)).await;
                        if let Some(shell) = handle.try_state::<Shell>() {
                            if !shell.closing.load(Ordering::SeqCst) {
                                shell.confirm_close();
                            }
                        }
                    });
                }
            }
            WindowEvent::ScaleFactorChanged { .. } => shell.schedule_state(),
            _ => {}
        }
    });

    Ok(())
}

fn spawn_saver(app: AppHandle, rx: mpsc::Receiver<()>) {
    thread::spawn(move || {
        while rx.recv().is_ok() {
            thread::sleep(SAVE_DEBOUNCE);
            while rx.try_recv().is_ok() {}
            if let Some(shell) = app.try_state::<Shell>() {
                shell.save_now();
            }
        }
    });
}

fn spawn_state_emitter(app: AppHandle, rx: mpsc::Receiver<()>) {
    thread::spawn(move || {
        while rx.recv().is_ok() {
            thread::sleep(STATE_DEBOUNCE);
            while rx.try_recv().is_ok() {}
            if let Some(shell) = app.try_state::<Shell>() {
                shell.emit_state();
            }
        }
    });
}

/* ------------------------------------------------------------------ shell */

impl Shell {
    fn window(&self) -> Option<WebviewWindow> {
        self.app.get_webview_window("main")
    }

    fn active(&self) -> bool {
        self.parked.lock().map(|value| value.is_some()).unwrap_or(false)
    }

    fn schedule_save(&self) {
        let _ = self.save_tx.send(());
    }

    fn schedule_state(&self) {
        let _ = self.state_tx.send(());
    }

    /// Keep the normal rectangle current from real user moves and resizes.
    fn track_bounds(&self) {
        let Some(win) = self.window() else {
            return;
        };
        if self.active() {
            if !self.applying.load(Ordering::SeqCst) {
                if let Some(rect) = logical_bounds(&win) {
                    if rect.width >= PIP_MIN_WIDTH && rect.height >= PIP_MIN_HEIGHT {
                        if let Ok(mut pip) = self.pip_rect.lock() {
                            *pip = Some(rect);
                        }
                    }
                }
            }
            return;
        }
        if win.is_maximized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
            return;
        }
        if let Some(rect) = logical_bounds(&win) {
            *self.normal.lock().unwrap() = rect;
        }
    }

    pub fn emit_state(&self) {        let Some(win) = self.window() else {
            return;
        };
        let payload = json!({
            "maximized": win.is_maximized().unwrap_or(false),
            "fullscreen": win.is_fullscreen().unwrap_or(false)
        });
        let _ = win.emit("window:state", payload);
    }

    pub fn save_now(&self) {
        if self.quiet {
            return;
        }
        if self.active() {
            self.save_pip_prefs();
            return;
        }
        let Some(win) = self.window() else {
            return;
        };
        let rect = self.normal.lock().map(|value| *value).unwrap_or(Rect {
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
        });
        let data = json!({
            "x": rect.x,
            "y": rect.y,
            "width": rect.width,
            "height": rect.height,
            "maximized": win.is_maximized().unwrap_or(false),
            "fullscreen": win.is_fullscreen().unwrap_or(false)
        });
        write_json_compact(&data_dir().join("window-state.json"), &data);
    }

    /// The renderer flushed what it had; let the close through for real.
    pub fn confirm_close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        self.save_now();
        if let Some(win) = self.window() {
            let _ = win.close();
        }
    }

    fn save_pip_prefs(&self) {
        let Some(rect) = self.pip_rect.lock().ok().and_then(|value| *value) else {
            return;
        };
        let data = json!({
            "rect": {
                "x": rect.x,
                "y": rect.y,
                "width": rect.width,
                "height": rect.height
            },
            "alwaysOnTop": self.pip_top.lock().map(|value| *value).unwrap_or(true),
            "opacity": self.pip_opacity.lock().map(|value| *value).unwrap_or(1.0)
        });
        write_json_compact(&data_dir().join("pip-state.json"), &data);
    }

    pub fn state(&self) -> Value {
        let Some(win) = self.window() else {
            return json!({ "maximized": false, "fullscreen": false });
        };
        json!({
            "maximized": win.is_maximized().unwrap_or(false),
            "fullscreen": win.is_fullscreen().unwrap_or(false)
        })
    }

    pub fn toggle_fullscreen(&self) -> Value {        let Some(win) = self.window() else {
            return json!({ "fullscreen": false });
        };
        let next = !win.is_fullscreen().unwrap_or(false);
        let _ = win.set_fullscreen(next);
        json!({ "fullscreen": next })
    }

    pub fn control(&self, action: &str) {
        let Some(win) = self.window() else {
            return;
        };
        match action {
            "minimize" => {
                let _ = win.minimize();
            }
            "maximize" => {
                if win.is_maximized().unwrap_or(false) {
                    let _ = win.unmaximize();
                } else {
                    let _ = win.maximize();
                }
            }
            "close" => {
                let _ = win.close();
            }
            _ => {}
        }
    }

    /* ------------------------------------------------------------- compact */

    pub fn pip_enter(&self, payload: Value) -> Value {
        let Some(win) = self.window() else {
            return json!({ "active": false, "alwaysOnTop": false, "opacity": 1.0 });
        };
        if self.active() {
            return json!({
                "active": true,
                "alwaysOnTop": win.is_always_on_top().unwrap_or(false),
                "opacity": self.pip_opacity.lock().map(|value| *value).unwrap_or(1.0)
            });
        }

        let normal = self.normal.lock().map(|value| *value).unwrap_or(Rect {
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
        });
        let was_maximized = win.is_maximized().unwrap_or(false);
        let was_fullscreen = win.is_fullscreen().unwrap_or(false);
        let was_top = win.is_always_on_top().unwrap_or(false);

        if let Ok(mut parked) = self.parked.lock() {
            *parked = Some(Parked {
                bounds: normal,
                maximized: was_maximized,
                fullscreen: was_fullscreen,
                always_on_top: was_top,
            });
        }
        self.applying.store(true, Ordering::SeqCst);

        let width = payload
            .get("width")
            .and_then(Value::as_f64)
            .unwrap_or(480.0)
            .max(PIP_MIN_WIDTH as f64) as u32;
        let height = payload
            .get("height")
            .and_then(Value::as_f64)
            .unwrap_or(300.0)
            .max(PIP_MIN_HEIGHT as f64) as u32;

        let area = work_area_for(&self.app, normal);
        let remembered = self
            .pip_rect
            .lock()
            .ok()
            .and_then(|value| *value)
            .and_then(|rect| fit_pip_rect(&self.app, rect))
            // A saved rectangle as big as the normal window is a leftover from
            // the unmaximize race, not a compact size.
            .filter(|rect| !(rect.width >= normal.width && rect.height >= normal.height));

        let rect = match remembered {
            Some(rect) => rect,
            None => Rect {
                x: area.x + area.width as i32 - width as i32 - 24,
                y: area.y + area.height as i32 - height as i32 - 24,
                width,
                height,
            },
        };

        if was_fullscreen {
            let _ = win.set_fullscreen(false);
        }
        if was_maximized {
            let _ = win.unmaximize();
        }
        let _ = win.set_min_size(Some(LogicalSize::new(
            PIP_MIN_WIDTH as f64,
            PIP_MIN_HEIGHT as f64,
        )));
        let top = self.pip_top.lock().map(|value| *value).unwrap_or(true);
        let _ = win.set_always_on_top(top);
        let opacity = self.pip_opacity.lock().map(|value| *value).unwrap_or(1.0);
        crate::win32::set_opacity(&win, opacity);
        apply_rect(&win, rect);
        if let Ok(mut pip) = self.pip_rect.lock() {
            *pip = Some(rect);
        }
        self.save_pip_prefs();
        let _ = win.show();
        let _ = win.set_focus();

        self.settle(rect);

        json!({ "active": true, "alwaysOnTop": top, "opacity": opacity })
    }

    /// Windows restores a maximized or fullscreen window asynchronously and
    /// that restore re-applies the old rectangle. Re-assert the compact
    /// rectangle until the restore has landed, without delaying the reply.
    fn settle(&self, rect: Rect) {
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let mut tries = 0;
            loop {
                let Some(shell) = app.try_state::<Shell>() else {
                    return;
                };
                if !shell.active() {
                    return;
                }
                let Some(win) = shell.window() else {
                    return;
                };
                let matches = logical_bounds(&win).map_or(false, |current| {
                    (current.width as i64 - rect.width as i64).abs() <= 2
                        && (current.height as i64 - rect.height as i64).abs() <= 2
                        && (current.x as i64 - rect.x as i64).abs() <= 2
                        && (current.y as i64 - rect.y as i64).abs() <= 2
                });
                if matches {
                    if let Ok(mut pip) = shell.pip_rect.lock() {
                        *pip = Some(rect);
                    }
                    shell.applying.store(false, Ordering::SeqCst);
                    return;
                }
                if tries >= 8 {
                    shell.applying.store(false, Ordering::SeqCst);
                    return;
                }
                tries += 1;
                apply_rect(&win, rect);
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
        });
    }

    pub fn pip_exit(&self) -> Value {
        let saved = self.parked.lock().ok().and_then(|mut value| value.take());
        let Some(saved) = saved else {
            return json!({ "active": false, "alwaysOnTop": false });
        };
        let Some(win) = self.window() else {
            return json!({ "active": false, "alwaysOnTop": saved.always_on_top });
        };

        if !self.applying.load(Ordering::SeqCst) {
            if let Some(rect) = logical_bounds(&win) {
                if rect.width >= PIP_MIN_WIDTH && rect.height >= PIP_MIN_HEIGHT {
                    if let Ok(mut pip) = self.pip_rect.lock() {
                        *pip = Some(rect);
                    }
                }
            }
        }
        self.save_pip_prefs();
        self.applying.store(false, Ordering::SeqCst);

        crate::win32::set_opacity(&win, 1.0);
        let _ = win.set_always_on_top(saved.always_on_top);
        let _ = win.set_min_size(Some(LogicalSize::new(MIN_WIDTH, MIN_HEIGHT)));
        apply_rect(&win, saved.bounds);
        if saved.fullscreen {
            let _ = win.set_fullscreen(true);
        } else if saved.maximized {
            let _ = win.maximize();
        }
        let _ = win.set_focus();
        self.schedule_save();

        json!({ "active": false, "alwaysOnTop": saved.always_on_top })
    }

    pub fn pip_top(&self, on: bool) -> bool {
        let Some(win) = self.window() else {
            return false;
        };
        let _ = win.set_always_on_top(on);
        if self.active() {
            if let Ok(mut pref) = self.pip_top.lock() {
                *pref = on;
            }
            self.save_pip_prefs();
        }
        win.is_always_on_top().unwrap_or(on)
    }

    pub fn pip_opacity(&self, value: f64) -> f64 {
        let clamped = clamp_opacity(value);
        if let Ok(mut pref) = self.pip_opacity.lock() {
            *pref = clamped;
        }
        if self.active() {
            if let Some(win) = self.window() {
                crate::win32::set_opacity(&win, clamped);
            }
            self.save_pip_prefs();
        }
        clamped
    }

    pub fn pip_state(&self) -> Value {
        let Some(win) = self.window() else {
            return json!({ "active": false, "alwaysOnTop": false, "opacity": 1.0 });
        };
        let active = self.active();
        let opacity = if active {
            self.pip_opacity.lock().map(|value| *value).unwrap_or(1.0)
        } else {
            1.0
        };
        json!({
            "active": active,
            "alwaysOnTop": win.is_always_on_top().unwrap_or(false),
            "opacity": opacity
        })
    }
}

/* ---------------------------------------------------------------- helpers */

fn apply_rect(win: &WebviewWindow, rect: Rect) {
    let _ = win.set_position(LogicalPosition::new(rect.x as f64, rect.y as f64));
    let _ = win.set_size(LogicalSize::new(rect.width as f64, rect.height as f64));
}

fn logical_bounds(win: &WebviewWindow) -> Option<Rect> {
    let position = win.outer_position().ok()?;
    let size = win.inner_size().ok()?;
    let scale = win.scale_factor().unwrap_or(1.0);
    Some(Rect {
        x: (position.x as f64 / scale).round() as i32,
        y: (position.y as f64 / scale).round() as i32,
        width: (size.width as f64 / scale).round() as u32,
        height: (size.height as f64 / scale).round() as u32,
    })
}

fn clamp_opacity(value: f64) -> f64 {
    if !value.is_finite() {
        return 1.0;
    }
    let clamped = value.clamp(0.3, 1.0);
    (clamped * 100.0).round() / 100.0
}

#[derive(Clone, Copy, Debug)]
struct Fitted {
    rect: Rect,
    position: Option<(i32, i32)>,
    maximized: bool,
    fullscreen: bool,
}

fn fit_window(app: &AppHandle, state: &Value) -> Fitted {
    let width = state.get("width").and_then(Value::as_f64).unwrap_or(1440.0);
    let height = state.get("height").and_then(Value::as_f64).unwrap_or(900.0);
    if !width.is_finite() || !height.is_finite() {
        return Fitted {
            rect: Rect {
                x: 0,
                y: 0,
                width: 1440,
                height: 900,
            },
            position: None,
            maximized: false,
            fullscreen: false,
        };
    }
    let width = (width.max(MIN_WIDTH)).round() as u32;
    let height = (height.max(MIN_HEIGHT)).round() as u32;
    let rect = Rect {
        x: state.get("x").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
        y: state.get("y").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
        width,
        height,
    };
    let area = work_area_for(app, rect);
    let visible = is_visible(rect, area);
    Fitted {
        rect: Rect {
            width: width.min(area.width),
            height: height.min(area.height),
            ..rect
        },
        position: visible.then_some((rect.x, rect.y)),
        maximized: state.get("maximized").and_then(Value::as_bool).unwrap_or(false),
        fullscreen: state.get("fullscreen").and_then(Value::as_bool).unwrap_or(false),
    }
}

/// A saved compact rectangle may belong to a monitor that is gone. Keep the
/// size, drop the position when it would land off-screen.
fn fit_pip_rect(app: &AppHandle, rect: Rect) -> Option<Rect> {
    if rect.width == 0 && rect.height == 0 {
        return None;
    }
    let width = rect.width.max(PIP_MIN_WIDTH);
    let height = rect.height.max(PIP_MIN_HEIGHT);
    let probe = Rect {
        width,
        height,
        ..rect
    };
    let area = work_area_for(app, probe);
    if is_visible(probe, area) {
        Some(Rect {
            x: rect.x,
            y: rect.y,
            width,
            height,
        })
    } else {
        None
    }
}

fn is_visible(rect: Rect, area: Rect) -> bool {
    let left = area.x as i64 + 80;
    let right = area.x as i64 + area.width as i64 - 80;
    let top = area.y as i64 + 40;
    let bottom = area.y as i64 + area.height as i64 - 80;
    (rect.x as i64) < right
        && (rect.x as i64 + rect.width as i64) > left
        && (rect.y as i64) < bottom
        && (rect.y as i64 + rect.height as i64) > top
}

/// Work area of the monitor that overlaps `rect` the most, in logical pixels.
fn work_area_for(app: &AppHandle, rect: Rect) -> Rect {
    let mut best: Option<(i64, Rect)> = None;
    if let Ok(monitors) = app.available_monitors() {
        for monitor in monitors {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            let logical = Rect {
                x: (area.position.x as f64 / scale).round() as i32,
                y: (area.position.y as f64 / scale).round() as i32,
                width: (area.size.width as f64 / scale).round() as u32,
                height: (area.size.height as f64 / scale).round() as u32,
            };
            let overlap = overlap_area(rect, logical);
            if best.map_or(true, |(score, _)| overlap > score) {
                best = Some((overlap, logical));
            }
        }
    }
    best.map(|(_, area)| area).unwrap_or(Rect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    })
}

fn overlap_area(a: Rect, b: Rect) -> i64 {
    let width = (a.x as i64 + a.width as i64).min(b.x as i64 + b.width as i64) - a.x.max(b.x) as i64;
    let height =
        (a.y as i64 + a.height as i64).min(b.y as i64 + b.height as i64) - a.y.max(b.y) as i64;
    (width.max(0)) * (height.max(0))
}

struct PipPrefs {
    rect: Option<Rect>,
    always_on_top: bool,
    opacity: f64,
}

fn read_pip_prefs() -> PipPrefs {
    let data = read_json(&data_dir().join("pip-state.json"));
    match data {
        Some(value) => {
            let rect = value.get("rect").and_then(|rect| {
                let width = rect.get("width")?.as_f64()?;
                let height = rect.get("height")?.as_f64()?;
                if !width.is_finite() || !height.is_finite() {
                    return None;
                }
                Some(Rect {
                    x: rect.get("x").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
                    y: rect.get("y").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
                    width: width.max(0.0).round() as u32,
                    height: height.max(0.0).round() as u32,
                })
            });
            PipPrefs {
                rect,
                always_on_top: value
                    .get("alwaysOnTop")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                opacity: clamp_opacity(
                    value.get("opacity").and_then(Value::as_f64).unwrap_or(1.0),
                ),
            }
        }
        None => PipPrefs {
            rect: None,
            always_on_top: true,
            opacity: 1.0,
        },
    }
}

/// Absolute path used by tests to keep a run away from real user data.
pub fn profile_dir() -> PathBuf {
    data_dir()
}

#[allow(dead_code)]
fn _write_json(path: &PathBuf, value: &Value) {
    write_json(path, value);
}
