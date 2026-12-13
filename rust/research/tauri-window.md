# Tauri v2 window capabilities on Windows — primary-source research

Scope: Tauri **2.13.1** (latest stable 2.x at time of writing; docs.rs reports `tauri-2.13.1` — https://docs.rs/tauri/latest/tauri/), plugins from the `v2` branch of `plugins-workspace`, Win32 via `windows` crate **0.62** (the version `tauri` itself pins — https://github.com/tauri-apps/tauri/blob/tauri-v2.13.1/crates/tauri/Cargo.toml).

Note: `3.0.0-alpha.*` exists on crates.io, so pin `"2"`/`"2.13"` explicitly.

---

## 1. Frameless window + custom titlebar drag

### How Tauri v2 implements a drag region

`decorations: false` in `tauri.conf.json` (`app.windows[].decorations`, https://v2.tauri.app/reference/config/), then:

* **Declarative:** `data-tauri-drag-region` attribute.
* **Imperative:** `window.startDragging()` from JS, or `WebviewWindow::start_dragging()` from Rust (https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html#method.start_dragging).

The attribute is **not** the only way. The official guide documents all three (attribute, manual `startDragging` listener, and CSS `app-region: drag`) — https://v2.tauri.app/learn/window-customization/.

### What the attribute actually does (this is the important part)

Tauri injects a **document-level, delegated** `mousedown` listener as the window plugin's JS init script (`#[default_template("./scripts/drag.js")]` in `crates/tauri/src/window/plugin.rs::init`, https://github.com/tauri-apps/tauri/blob/tauri-v2.13.1/crates/tauri/src/window/plugin.rs). The script:

* registers **one** listener on `document` (not per element) — https://github.com/tauri-apps/tauri/blob/tauri-v2.13.1/crates/tauri/src/window/scripts/drag.js
* on each `mousedown` walks `e.composedPath()` **upward** and reads `data-tauri-drag-region` per event
* supported values: bare/`"true"` → only direct hits on that element; `"deep"` → anywhere in the subtree; `"false"` → explicitly blocked
* blocks drag if it hits a clickable element (`A`, `BUTTON`, `INPUT`, `SELECT`, `TEXTAREA`, `LABEL`, `SUMMARY`, `contenteditable`, `tabindex != -1`, or role `button/link/menuitem/tab/checkbox/radio/switch/option`) that does **not** itself carry the attribute
* single click → invoke `plugin:window|start_dragging`; double click → `plugin:window|internal_toggle_maximize` (macOS defers to `mouseup`)
* `preventDefault()` + `stopImmediatePropagation()` before invoking

### Can the attribute be moved/added at runtime, on an always-present element?

**Yes.** Because the listener is delegated and the attribute is read **per mousedown**, you can:

* add/remove `data-tauri-drag-region` on `#titlebar` or on the compact-mode player strip at any time (CSS-class toggle, `setAttribute`/`removeAttribute`);
* attach it to elements created later (no re-init needed);
* move it between elements.

The attribute only applies to the element it sits on (docs: "will only work on the element to which it is directly applied"), *unless* you use the newer `"deep"` value which the script also accepts (same file, both present in tag `tauri-v2.13.1`). Interactive children inside a `"deep"` region must be excluded by the clickable-element rules, or carry the attribute themselves.

Electron→Tauri mapping: Electron's "CSS on `#titlebar`" becomes either `data-tauri-drag-region="deep"` on the strip, or CSS `app-region: drag` (below).

### Does WebView2 support CSS `-webkit-app-region: drag`?

**Yes, via the standard property `app-region`; `-webkit-app-region` is a Chromium alias for the same property.**

* Tauri docs explicitly say, for Windows: "if you just want a title bar that doesn't need custom interactions, you can use `*[data-tauri-drag-region] { app-region: drag; }` **to make the title bar work with touch and pen inputs**" — https://v2.tauri.app/learn/window-customization/. That is a Tauri-primary statement that WebView2 honours `app-region: drag`.
* Chromium's property list defines `app-region` with keywords `drag | no-drag | none`, and `-webkit-app-region` as `alias_for: "app-region"` — https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/css/css_properties.json5.
* Electron's current docs also describe this as the `app-region` CSS property — https://www.electronjs.org/docs/latest/tutorial/custom-window-interactions.

Practical differences:

| approach | who drags | double-click maximize | touch/pen |
|---|---|---|---|
| `data-tauri-drag-region` | Tauri script → `plugin:window\|start_dragging` (Rust) | yes, `internal_toggle_maximize` (only if `is_resizable()` — https://github.com/tauri-apps/tauri/blob/tauri-v2.13.1/crates/tauri/src/window/plugin.rs) | not per docs; use `app-region` for that |
| `app-region: drag` | WebView2/Chromium native hit-test (HTCAPTION) | handled by Chromium | yes (docs above) |
| `startDragging()` call | you | you implement it | n/a |

`app-region: drag` applies to the element **and its subtree** (it is a hit-test region, not a listener), so buttons inside need `app-region: no-drag`.

Permissions (JS side only): `core:window:allow-start-dragging`, `core:window:allow-internal-toggle-maximize` (included in `core:window:default`) — https://v2.tauri.app/learn/window-customization/.

### Config + snippet

```json
// tauri.conf.json
{ "app": { "windows": [ { "label": "main", "decorations": false, "transparent": true, "shadow": true } ] } }
```

```ts
import { getCurrentWindow } from '@tauri-apps/api/window'
const w = getCurrentWindow()
// compact mode: reuse the same strip element
strip.dataset.tauriDragRegion = 'deep'          // turn on
// delete strip.dataset.tauriDragRegion         // turn off
strip.addEventListener('mousedown', (e) => {    // or manual, any time
  if (e.buttons === 1 && e.detail === 1) w.startDragging()
})
```

---

## 2. Always-on-top on Windows

### Signature

```rust
// tauri::WebviewWindow / tauri::Window (desktop only)
pub fn set_always_on_top(&self, always_on_top: bool) -> tauri::Result<()>
pub fn is_always_on_top(&self) -> tauri::Result<bool>
```

* https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html#method.set_always_on_top
* https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html#method.is_always_on_top

### Which Win32 call

Tauri dispatches to `tao`, which sets the `ALWAYS_ON_TOP` window flag; applying the flag calls:

```rust
SetWindowPos(hwnd,
  Some(if new.contains(ALWAYS_ON_TOP) { HWND_TOPMOST } else { HWND_NOTOPMOST }),
  0, 0, 0, 0, SWP_ASYNCWINDOWPOS | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
```

plus `WS_EX_TOPMOST` in the extended style — https://github.com/tauri-apps/tao/blob/dev/src/platform_impl/windows/window_state.rs.

### Is there a level above HWND_TOPMOST (Electron `'screen-saver'`)?

**No.** Win32's `SetWindowPos` `hWndInsertAfter` offers only `HWND_BOTTOM`, `HWND_NOTOPMOST`, `HWND_TOP`, `HWND_TOPMOST` — https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowpos. There is a single "topmost" band; every topmost window shares it ("All topmost windows appear in the z-order before any non-topmost windows" — https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features).

Consequences:

* Electron's `'screen-saver'` (an NSWindow-level concept on macOS) has **no Windows equivalent**; you get topmost and nothing higher. Exclusive-fullscreen apps/games/other topmost windows can still cover you.
* Within the topmost band you can only *re-order*: call `SetWindowPos(hwnd, Some(other_topmost_hwnd), …)` to insert above a specific topmost window, or re-assert `HWND_TOPMOST` to move to the top of the band (documented: "or by setting a window's position in the Z order so that it is above any existing topmost windows").
* Higher bands exist only via the undocumented `CreateWindowInBand`/`SetWindowBand` (uxtheme, ZBID_*); not documented by Microsoft, not usable from a normal app. Do **not** plan around it.
* Also: Tauri's `alwaysOnTop` is a *window* flag; a transient topmost re-assert timer (`SetWindowPos(HWND_TOPMOST)` every N seconds) is the usual Windows "aggressive" workaround, and it steals nothing (use `SWP_NOACTIVATE`).

### Getting the HWND and calling raw Win32

```rust
// windows only, desktop only
#[cfg(windows)]
pub fn hwnd(&self) -> tauri::Result<windows::Win32::Foundation::HWND>
```

* https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html#method.hwnd (`x86_64-pc-windows-msvc` target)
* https://docs.rs/tauri/2.13.1/tauri/window/struct.Window.html#method.hwnd

The returned `HWND` is from the **`windows` 0.62** crate (Tauri dependency, see Cargo.toml above). Your `windows` dependency must resolve to the same 0.62.x, otherwise the types are incompatible.

`Cargo.toml`:

```toml
[dependencies]
tauri = { version = "2.13", features = ["devtools"] }

[target.'cfg(windows)'.dependencies]
windows = { version = "0.62", features = [
  "Win32_Foundation",
  "Win32_UI",
  "Win32_UI_WindowsAndMessaging",
  "Win32_Graphics_Gdi",
] }
```

Safe-ness notes:

* `hwnd()` is safe; the raw calls are `unsafe`.
* Threading: prefer `WebviewWindow::run_on_main_thread` (https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html#method.run_on_main_thread) for anything that must run on the window's UI thread (e.g. `ReleaseCapture`, input state, `SetWindowLongPtr` combined with `SetWindowPos(... SWP_FRAMECHANGED)`). `SetWindowPos(..., SWP_ASYNCWINDOWPOS)` is explicitly cross-thread safe per MS docs.
* Validate the HWND (`IsWindow`) and never cache it across window destruction/recreation.

---

## 3. Whole-window opacity on Windows

### Tauri v2 API: **none**

* No `set_opacity` / `opacity` method on `WebviewWindow` or `Window` — method list: https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html (setters end at `set_zoom`).
* No `opacity` key anywhere in the window config reference (0 occurrences) — https://v2.tauri.app/reference/config/.
* What does exist: `transparent: true` (window is transparent, i.e. alpha comes from the web content) and `set_background_color`, whose docs state for **Windows**: "alpha channel is ignored for the window layer" — https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindowBuilder.html#method.background_color.

So: opacity is a Win32/CSS problem, not a Tauri API.

### Win32 options

**(a) `WS_EX_LAYERED` + `SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA)`** — uniform alpha for the whole window.

* Layered windows are created by `WS_EX_LAYERED` (CreateWindowEx or `SetWindowLong`), and "the layered window will not become visible until the `SetLayeredWindowAttributes` or `UpdateLayeredWindow` function has been called" — https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features
* `bAlpha` 0 = fully transparent, 255 = opaque; `LWA_ALPHA` = use `bAlpha`; `LWA_COLORKEY` = color-key transparency — https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setlayeredwindowattributes
* Child windows: "Beginning with Windows 8, `WS_EX_LAYERED` can be used with child windows and top-level windows" — same URL.

Snippet (sketch — verify the `windows` 0.62 flag types at compile time):

```rust
#[cfg(windows)]
fn set_window_opacity(win: &tauri::WebviewWindow, alpha: u8) -> tauri::Result<()> {
  use windows::Win32::Foundation::{COLORREF, HWND};
  use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, SetLayeredWindowAttributes,
    GWL_EXSTYLE, LWA_ALPHA, WS_EX_LAYERED,
  };

  let hwnd: HWND = win.hwnd()?;
  unsafe {
    let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED.0 as isize);
    // also: SetWindowPos(hwnd, None, 0,0,0,0, SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER|SWP_FRAMECHANGED)
    SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA)?;
  }
  Ok(())
}
```

**(b) `DwmSetWindowAttribute`** — **not** a global opacity knob. The `DWMWINDOWATTRIBUTE` enum has no alpha/opacity attribute; the closest is `DWMWA_REDIRECTIONBITMAP_ALPHA` ("Enables or disables the use of the alpha channel in the window's redirection bitmap") — that only makes per-pixel alpha in the window surface respected, it does not scale opacity — https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/ne-dwmapi-dwmwindowattribute.

**(c) `UpdateLayeredWindow`** — per-pixel alpha, requires you to supply the whole window bitmap. Not viable with WebView2 (you would have to composite the webview yourself).

### Pitfalls (WebView2 + Tauri specifics)

1. **Tauri's own transparency already uses DWM, not layering.** With `transparent: true`, tao calls `DwmEnableBlurBehindWindow` with an empty region (and optionally `WS_EX_NOREDIRECTIONBITMAP` via `noRedirectionBitmap`) — https://github.com/tauri-apps/tao/blob/dev/src/platform_impl/windows/window.rs. Adding `WS_EX_LAYERED` on top of that combination is not a supported path; `LWA_ALPHA` composites the *redirection surface*, while WebView2 renders out-of-process via DirectComposition, so expect the web content either to stay opaque or to disappear. **Verify empirically on your WebView2 runtime before relying on it.**
2. **`SetLayeredWindowAttributes` vs `UpdateLayeredWindow` are mutually exclusive** once one has been used ("subsequent `UpdateLayeredWindow` calls will fail until the layering style bit is cleared and set again") — https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setlayeredwindowattributes.
3. **Click-through.** With `LWA_ALPHA` the hit-test rect stays the full window (mouse still hits it); with per-pixel alpha, "areas of the window that are color-keyed or whose alpha value is zero will let the mouse messages through", and `WS_EX_TRANSPARENT` makes the whole window ignore hit-testing — https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features. Tauri exposes exactly that as `set_ignore_cursor_events(bool)`, implemented as `WS_EX_TRANSPARENT | WS_EX_LAYERED` — https://github.com/tauri-apps/tao/blob/dev/src/platform_impl/windows/window_state.rs.
4. **Cheap, reliable alternative:** keep `transparent: true` and animate CSS `opacity` on `html`/root. The webview is the only content, so it visually equals window opacity, works with per-pixel edges, and does not fight DWM/WebView2. Cost: clicks still land on the window (add `set_ignore_cursor_events(true)` if you truly need pass-through).
5. `AnimateWindow(AW_BLEND)` exists but is a show/hide transition only — https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features.

---

## 4. Window bounds / state / events

### Method signatures (v2, `tauri::WebviewWindow`)

```rust
pub fn set_position<Pos: Into<Position>>(&self, position: Pos) -> tauri::Result<()>
pub fn set_size<S: Into<Size>>(&self, size: S) -> tauri::Result<()>
pub fn set_min_size<S: Into<Size>>(&self, size: Option<S>) -> tauri::Result<()>   // None = clear
pub fn set_max_size<S: Into<Size>>(&self, size: Option<S>) -> tauri::Result<()>
pub fn set_size_constraints(&self, c: tauri_runtime::window::WindowSizeConstraints) -> tauri::Result<()>
pub fn outer_position(&self) -> tauri::Result<PhysicalPosition<i32>>
pub fn inner_position(&self) -> tauri::Result<PhysicalPosition<i32>>
pub fn outer_size(&self) -> tauri::Result<PhysicalSize<u32>>
pub fn inner_size(&self) -> tauri::Result<PhysicalSize<u32>>
pub fn maximize(&self) -> tauri::Result<()>
pub fn unmaximize(&self) -> tauri::Result<()>
pub fn is_maximized(&self) -> tauri::Result<bool>
pub fn set_fullscreen(&self, fullscreen: bool) -> tauri::Result<()>
pub fn is_fullscreen(&self) -> tauri::Result<bool>
pub fn set_resizable(&self, resizable: bool) -> tauri::Result<()>
```

All: https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html (sections "Window getters" / "Desktop window setters and actions"). `WindowSizeConstraints` fields: `min_width, min_height, max_width, max_height: Option<PixelUnit>` — https://github.com/tauri-apps/tauri/blob/tauri-v2.13.1/crates/tauri-runtime/src/window.rs.

### `set_bounds` / `get_bounds`: **do not exist for windows**

There is no `Window::set_bounds`, no `Window::get_bounds` in Tauri 2.13.1 (absent from the docs.rs method index above; verified against `crates/tauri/src/window/mod.rs`). Get/set a rectangle by composing:

```rust
let p = win.outer_position()?;                 // PhysicalPosition<i32>
let s = win.outer_size()?;                     // PhysicalSize<u32> (includes decorations)
win.set_position(tauri::PhysicalPosition::new(p.x, p.y))?;
win.set_size(tauri::PhysicalSize::new(480u32, 270u32))?;
```

`set_bounds` exists on the **`Webview`** (the child webview inside a window), taking `tauri_runtime::dpi::Rect` — https://docs.rs/tauri/2.13.1/tauri/webview/struct.Webview.html#method.set_bounds. Different thing.

### Events — Rust (`tauri::WindowEvent`, `on_window_event`)

https://docs.rs/tauri/2.13.1/tauri/enum.WindowEvent.html

```rust
pub enum WindowEvent {
  Resized(PhysicalSize<u32>),                                   // client-area size
  Moved(PhysicalPosition<i32>),                                 // window (outer) position
  CloseRequested { signal_tx: Sender<bool> },                   // send true to prevent close
  Destroyed,
  Focused(bool),
  ScaleFactorChanged { scale_factor: f64, new_inner_size: PhysicalSize<u32> },
  DragDrop(DragDropEvent),
  ThemeChanged(Theme),
  // Suspended / Resumed are mobile-only
}
```

Source of truth: `crates/tauri-runtime/src/window.rs` (`pub enum WindowEvent`).

### Events — JS (`@tauri-apps/api`)

Names come from `TauriEvent` in `packages/api/src/event.ts` — https://github.com/tauri-apps/tauri/blob/tauri-v2.13.1/packages/api/src/event.ts

| event name | payload |
|---|---|
| `tauri://resize` | `PhysicalSize` (inner size) |
| `tauri://move` | `PhysicalPosition` |
| `tauri://close-requested` | none (`CloseRequestedEvent`, `preventDefault()` maps to `signal_tx`) |
| `tauri://destroyed` | none |
| `tauri://focus` / `tauri://blur` | none |
| `tauri://scale-change` | `{ scaleFactor: number, newInnerSize: PhysicalSize }` |
| `tauri://theme-changed` | `Theme` (`'light' \| 'dark'`) |
| `tauri://window-created` | window label |
| `tauri://drag-enter` / `tauri://drag-over` / `tauri://drag-drop` / `tauri://drag-leave` | `{ paths, position }` |
| `tauri://suspended` / `tauri://resumed` | mobile only |

Helpers: `onResized`, `onMoved`, `onCloseRequested`, `onFocusChanged`, `onScaleChanged`, `onThemeChanged`, `onDragDropEvent`.

### Maximize/unmaximize events: **none**

There is **no** `Maximized`/`Unmaximized` variant in `WindowEvent` and no `tauri://maximize` event in `TauriEvent`. Detect maximize by:

* `WindowEvent::Resized(size)` → call `is_maximized()?` (resize fires on maximize/restore), or
* poll/compare `outer_position`/`outer_size` against `current_monitor()` work area (`Monitor::work_area`, https://docs.rs/tauri/2.13.1/tauri/window/struct.Monitor.html), or
* track your own `maximize()`/`unmaximize()` call sites plus a `Resized` fallback for the native titlebar/Aero-snap path.

`Moved`/`Resized` during interactive drag/resize are emitted continuously by tao; do not assume one event per gesture.

---

## 5. Single instance (`tauri-plugin-single-instance`, v2)

```toml
[dependencies]
tauri-plugin-single-instance = "2"
```

```rust
use tauri::Manager;

pub fn run() {
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        // MUST be the first plugin registered
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
            // `args` = argv of the second instance, `cwd` = its working dir
            let _ = (args, cwd);
        }));
    }
    builder.run(tauri::generate_context!()).expect("error while running tauri application");
}
```

Docs: https://v2.tauri.app/plugin/single-instance/ ("must be the first one to be registered"), API: https://docs.rs/tauri-plugin-single-instance.

### What it does on Windows

From `plugins/single-instance/src/platform_impl/windows.rs` — https://github.com/tauri-apps/plugins-workspace/blob/v2/plugins/single-instance/src/platform_impl/windows.rs:

1. Builds names from `app.config().identifier` (optionally `identifier_version` with the `semver` feature): mutex `<id>-sim`, window class `<id>-sic`, window title `<id>-siw`.
2. `CreateMutexW(.., true, "<id>-sim")`; if `GetLastError() == ERROR_ALREADY_EXISTS` you are the **second** instance.
3. Second instance `FindWindowW("<id>-sic", "<id>-siw")` (retries ~40×25 ms because the first instance may still be starting), calls `AllowSetForegroundWindow(pid)` so the first instance may focus itself, then sends cwd + argv as a `WM_COPYDATA` payload (`dwData = 1543`, cwd and args separated by NUL) with `SendMessageTimeoutW(..., SMTO_NORMAL, 10_000 ms)`, and exits.
4. First instance owns a hidden window with a `WM_COPYDATA` wndproc that runs your callback on the Tauri side.

Notes:

* Nothing to configure in capabilities: "this Plugin currently does not have JavaScript APIs so you do not have to configure capabilities" (docs above).
* The callback runs on the main thread; `set_focus()` works because of the `AllowSetForegroundWindow` handshake. Windows can still refuse foreground changes if the user switched apps.
* Default behaviour without a callback: second instance exits, first instance does nothing ("By default … no action is taken").

---

## 6. DevTools and external CDP automation

### DevTools in dev vs release

* Config key `app.windows[].devtools` (bool | null): "Enable web inspector which is usually called browser devtools. **Enabled by default. This API works in debug builds, but requires `devtools` feature flag to enable it in release builds.**" — https://v2.tauri.app/reference/config/
* Cargo feature: `tauri = { version = "2.13", features = ["devtools"] }` — feature exists and forwards to `tauri-runtime/devtools` + `tauri-runtime-wry/devtools` — https://docs.rs/crate/tauri/latest/features
* Runtime API: `WebviewWindow::open_devtools()`, `close_devtools()`, `is_devtools_open()`, gated `#[cfg(any(debug_assertions, feature = "devtools"))]` — https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindow.html#method.open_devtools
* Builder: `WebviewWindowBuilder::devtools(bool)` — https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindowBuilder.html#method.devtools

```rust
// release build with F12-style inspector, only if the feature is on
#[cfg(any(debug_assertions, feature = "devtools"))]
app.get_webview_window("main").unwrap().open_devtools();
```

### Letting an external CDP client attach (Playwright / puppeteer / chrome-remote-interface)

Two supported mechanisms:

**(a) Environment variable (affects every WebView2 in that process tree)**

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
npm run tauri dev      # or launch the built exe from the same shell
# verify:
curl http://127.0.0.1:9222/json/version
```

Microsoft documents this env var as the way to pass `--remote-debugging-port=9222` to WebView2, and notes the app must be started *after* the variable is set and must inherit it — https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/debug-visual-studio-code (section "Using an environment variable"). General flag semantics + registry alternative: https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/webview-features-flags.

Registry equivalent (per-exe, survives shell weirdness):
`HKCU\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments` → string value named `<your.exe>` = `--remote-debugging-port=9222` (same MS page).

**(b) Per-webview Rust arg (Windows only)**

```rust
tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
    .additional_browser_args("--remote-debugging-port=9222")
    .build()?;
```

Docs: https://docs.rs/tauri/2.13.1/tauri/webview/struct.WebviewWindowBuilder.html#method.additional_browser_args

Caveats (all from that doc block / MS page):

* Platform-specific: **Windows only** (macOS/Linux/mobile: unsupported).
* **This replaces wry's default args.** wry normally passes `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`; if you set your own args you must re-add the disable-features yourself.
* "Webview instances with different browser arguments must also have different data directories" (`data_directory`).
* **One CDP port is shared by all WebView2 controls in the app**, so you can only attach to one webview at a time — https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/debug-visual-studio-code ("Cannot debug two WebView2 controls at the same time").
* The port is local-only (127.0.0.1). Do not ship a release build with `--remote-debugging-port` (it is a remote-code-execution surface for anything running as the user).
* Newer Chromium may also require `--remote-allow-origins=*` for WebSocket CDP clients that send an `Origin` header; if `curl /json/version` works but the WS connect fails, add it.
* `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` is process-wide: in `tauri dev`, the variable must be in the environment of the spawned app process (set it in the terminal before `npm run tauri dev`).
* Attaching over CDP does **not** need the `devtools` Cargo feature; that feature only controls WebView2's built-in inspector panel.

---

## 7. Window state persistence (`tauri-plugin-window-state`)

```toml
[dependencies]
tauri-plugin-window-state = "2"
```

```rust
tauri::Builder::default()
    .plugin(
        tauri_plugin_window_state::Builder::new()
            .with_denylist(&["pip"])            // do not track the compact PiP window
            // .skip_initial_state("pip")       // alternative: track+save, but never auto-restore
            .build(),
    )
```

Docs: https://v2.tauri.app/plugin/window-state/

### File path and format

* Path: `app.path().app_config_dir()?.join(filename)` — `crates/.../window-state/src/lib.rs` (`AppHandleExt::save_window_state`, `load_saved_window_states`) — https://github.com/tauri-apps/plugins-workspace/blob/v2/plugins/window-state/src/lib.rs
* `app_config_dir()` on Windows is `%APPDATA%\<bundle identifier>` — https://docs.rs/tauri/latest/tauri/path/struct.PathResolver.html#method.app_config_dir
* Default filename: `pub const DEFAULT_FILENAME: &str = ".window-state.json";` (override with `Builder::with_filename`)
* Format: pretty-printed JSON, **object keyed by window label**, written with `serde_json::to_vec_pretty`:

```json
{
  "main": {
    "width": 1280, "height": 800,
    "x": 120, "y": 80,
    "prev_x": 120, "prev_y": 80,
    "maximized": false,
    "visible": true,
    "decorated": false,
    "fullscreen": false
  }
}
```

(`struct WindowState { width: u32, height: u32, x: i32, y: i32, prev_x: i32, prev_y: i32, maximized: bool, visible: bool, decorated: bool, fullscreen: bool }` — same source file.)

### Lifecycle

* On plugin setup: load the JSON into an in-memory `HashMap<label, WindowState>` cache.
* On each window ready: restore (unless denylisted / filtered / `skip_initial_state`), insert a default entry, then subscribe to `CloseRequested` (snapshot), `Moved` (update x/y when not minimized and not restoring), `Resized` (update w/h when not minimized/maximized).
* On `RunEvent::Exit`: `app.save_window_state(state_flags)` writes the file.
* Restore happens *after* window creation — set `visible: false` at creation to avoid a flash (docs above).

### Can you keep the compact PiP rectangle out of it?

Yes — three levers, with different semantics:

| lever | effect |
|---|---|
| `Builder::with_denylist(&["pip"])` | window is **never** restored, tracked, or saved (early `return` in `on_window_ready`, so no cache entry exists → `save_window_state` skips it, since it iterates *cache* entries) |
| `Builder::with_filter(|label| label != "pip")` | same effect, label-based predicate |
| `Builder::skip_initial_state("pip")` | **only** skips the automatic restore; the window is still tracked and saved |
| `Builder::with_state_flags(...)` | global: omit `POSITION`/`SIZE` etc. for *all* windows (`SIZE`, `POSITION`, `MAXIMIZED`, `VISIBLE`, `DECORATIONS`, `FULLSCREEN`) |
| `Builder::with_filename(...)` | different file, e.g. two profiles |

**Recommendation for a compact PiP mode:**

* If PiP is a **separate window** (label `pip`): `with_denylist(&["pip"])` and persist its rectangle yourself (config file / store plugin), or don't persist it at all. This is the only way to guarantee the compact rect never overwrites the normal-mode rect.
* If PiP is the **same window resized in place** (Electron-style compact mode on the main window): the plugin will record every `Moved`/`Resized` in compact mode into `main`. Options: (a) `skip_initial_state("main")` and restore bounds yourself before showing; (b) stop using the plugin for that label and own the persistence; (c) call `app.save_window_state(flags)` manually at the moment you leave full mode and before entering compact mode, and restore manually — the plugin has no "pause tracking for label" API in the v2 branch.

---

## Quick dependency block

```toml
[dependencies]
tauri = { version = "2.13", features = ["devtools"] }
tauri-plugin-single-instance = "2"
tauri-plugin-window-state = "2"

[target.'cfg(windows)'.dependencies]
windows = { version = "0.62", features = [
  "Win32_Foundation",
  "Win32_UI",
  "Win32_UI_WindowsAndMessaging",
  "Win32_Graphics_Gdi",
] }
```

```json
// tauri.conf.json (app.windows[0])
{
  "label": "main",
  "decorations": false,
  "transparent": true,
  "shadow": true,
  "alwaysOnTop": false,
  "skipTaskbar": false,
  "visible": false,
  "devtools": true,
  "minWidth": 320,
  "minHeight": 180
}
```

---

## Things that do **not** exist (do not code against them)

| Asked / assumed | Reality |
|---|---|
| `Window::set_bounds` / `get_bounds` | absent; use `outer_position` + `outer_size` + `set_position`/`set_size`. `Webview::set_bounds(Rect)` exists for the child webview only |
| window opacity API / `opacity` config key | absent; use `WS_EX_LAYERED` + `SetLayeredWindowAttributes`, or CSS opacity on a transparent window |
| always-on-top level above `HWND_TOPMOST` | none in documented Win32; Electron's `'screen-saver'` has no Windows equivalent |
| maximize/unmaximize event | no `WindowEvent` variant, no `tauri://maximize`; infer from `Resized` + `is_maximized()` |
| per-label "pause window-state tracking" | not in the v2 plugin; use `with_denylist`/`with_filter` or own the persistence |
