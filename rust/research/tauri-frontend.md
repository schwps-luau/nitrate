# Tauri v2 — frontend integration, HTTP from Rust, WebView2 media

Status: research note, 2026-12-13. Primary sources only (tauri.app, docs.rs,
tauri GitHub, MDN, W3C, Microsoft Learn, Chromium). Feeds ADR-001..004 in
`DECISIONS.md` and units U1–U10 in `MAP.md`.

Versions inspected: `tauri` 2.13.1 (docs.rs latest), `wry` `dev`, `reqwest`
0.13.5, WebView2 Evergreen Runtime (Evergreen on Win10 1803+ / Win11).

Confidence legend: **[V]** verified in a cited primary source · **[U]**
inferred from cited material, not directly stated · **[?]** unverified, treat
as open question.

---

## Contents

1. [Static `frontendDist` and relative asset resolution](#1-static-frontenddist-and-relative-asset-resolution)
2. [`withGlobalTauri` and invoking commands](#2-withglobaltauri-and-invoking-commands)
3. [Rust → JS events](#3-rust--js-events)
4. [CSP defaults and media implications](#4-csp-defaults-and-media-implications)
5. [`reqwest` client on Windows](#5-reqwest-client-on-windows)
6. [WebView2 media: codecs, MSE, PiP](#6-webview2-media-codecs-mse-pip)
7. [Electron → Tauri migration traps](#7-electron--tauri-migration-traps)
8. [Custom user-data dir + remote debugging port](#8-custom-user-data-dir--remote-debugging-port)

Then: [What does not exist](#what-does-not-exist), [Open questions in MAP.md
answered](#open-questions-in-mapmd-answered), [Sources](#sources).

---

## 1. Static `frontendDist` and relative asset resolution

### Configuration that satisfies ADR-001

```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "Nitrate",
  "version": "0.6.0",
  "identifier": "dev.nitrate.desktop",
  "build": {
    "frontendDist": "../src"
  },
  "app": {
    "withGlobalTauri": true
  },
  "bundle": {
    "targets": ["nsis"]
  }
}
```

- `build.frontendDist` "When a path relative to the configuration file is
  provided, it is read recursively and all files are embedded in the
  application binary. Tauri then looks for an `index.html` and serves it as the
  default entry point". **[V]** ([config reference](https://tauri.app/reference/config/),
  `BuildConfig.frontendDist`)
- The array form "allows granular control over what files are added" but "all
  files are added to the root and you must reference it that way in your HTML
  files" — i.e. `["../src/index.html", "../src/styles.css"]` flattens the tree,
  which would break `./assets/...`. Use the directory form. **[V]** (same field)
- **No `devUrl` is correct for this project.** "If you don't have a dev server
  or don't want to use one, ignore this option and use `frontendDist` and point
  to a web assets directory, and **Tauri CLI will run its built-in dev server
  and provide a simple hot-reload experience**." **[V]**
  ([config reference](https://tauri.app/reference/config/), `BuildConfig.devUrl`)
- `beforeDevCommand` / `beforeBuildCommand` are optional; with no bundler they
  stay unset. **[V]** (same struct)

### What the webview actually loads

- On Windows the frontend is served from a custom protocol:
  "`http://<scheme>.localhost`" by default, and "`https://<scheme>.localhost`"
  only when `useHttpsScheme` is `true`; changing it "will change the IndexedDB,
  cookies and localstorage location and your app will not be able to access the
  old data". **[V]** (`WindowConfig.useHttpsScheme`, [config
  reference](https://tauri.app/reference/config/))
- With the scheme `tauri` this is **`http://tauri.localhost/`** — confirmed by
  the response headers Tauri emits for its own assets:
  `access-control-allow-origin: http://tauri.localhost` in the
  `HeaderConfig` worked example (**[V]** [config
  reference](https://tauri.app/reference/config/)) and by the protocol handler
  source, which sets `Access-Control-Allow-Origin` to the window origin on
  every asset response (**[V]**
  [`crates/tauri/src/protocol/tauri.rs`](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/src/protocol/tauri.rs)).
- Consequences for a plain `src/` tree: `index.html` is served at `/index.html`
  (and `/`), embedded files keep their relative paths under `/`, so
  `./styles.css`, `./player.js`, `./assets/x.png` and `/styles.css` all resolve
  exactly as they do today. `<base href>` and absolute `file://` paths do not.
  **[U]** (follows from the two bullets above)
- Anything referenced from outside the `frontendDist` directory (e.g.
  `../node_modules/...`, `../assets/...`) is **not** embedded and 404s at
  runtime. Values already computed in `src/index.html` are fine; relative
  escapes are not. **[U]**
- The old `main.js` line `win.loadFile(src/index.html)` disappears: there is no
  `file://` mode for bundled assets in v2. `frontendDist` may also be a URL
  ("the application won't have bundled assets and the application will load
  that URL by default"), which is the escape hatch for debugging. **[V]**

### User files (local media, screenshots, exported data)

`file://` is not used. Files on disk are exposed through the asset protocol:
`convertFileSrc(filePath, protocol = 'asset')` returns "the URL that can be used
as source on the webview"; on Windows that is `http://asset.localhost/...`, and
the protocol must be enabled and scoped. **[V]**
([JS API `convertFileSrc`](https://tauri.app/reference/javascript/api/namespacecore/),
[asset protocol](https://tauri.app/security/asset-protocol/),
[`packages/api/src/core.ts`](https://github.com/tauri-apps/tauri/blob/dev/packages/api/src/core.ts))

```json
{
  "app": {
    "security": {
      "assetProtocol": {
        "enable": true,
        "scope": ["$APPDATA/**", "$DOWNLOAD/**", "$TEMP/**"]
      },
      "csp": "default-src 'self'; img-src 'self' asset: http://asset.localhost; media-src 'self' asset: http://asset.localhost blob:"
    }
  }
}
```

Note the CSP requirement in the same doc example ("img-src 'self' asset:
http://asset.localhost") — enabling the protocol without the CSP entry yields
a silent block. **[V]** (`AssetProtocolConfig`, `core.ts` doc comment)

---

## 2. `withGlobalTauri` and invoking commands

### Keeping `window.__TAURI__` available without a bundler

`app.withGlobalTauri` — "Whether we should inject the Tauri API on
`window.__TAURI__` or not", default `false`. **[V]** ([config
reference](https://tauri.app/reference/config/))

Set it to `true`. The API is the same code as the npm packages, "also
accessible with `window.__TAURI__.core` when `app.withGlobalTauri` in
`tauri.conf.json` is set to true". **[V]** ([JS API
reference](https://tauri.app/reference/javascript/api/namespacecore/))

Initialization scripts (including the `__TAURI__` bundle and the IPC bootstrap)
are injected into every webview before page scripts run, so `src/bridge.js` can
assume `window.__TAURI__` exists at parse time. **[V]**
([`manager/webview.rs`](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/src/manager/webview.rs)
— `initialization_script`, `main_frame_script`)

Surface used by `preload.js` maps as:

| Electron / preload | Tauri v2 |
| --- | --- |
| `ipcRenderer.invoke('store:get', k)` | `window.__TAURI__.core.invoke('store_get', { key: k })` |
| `ipcRenderer.on('evt', cb)` | `await window.__TAURI__.event.listen('evt', cb)` |
| `ipcRenderer.sendSync` | none — commands are async only |
| `contextBridge.exposeInMainWorld` | not needed: `invoke` is already global |
| `webFrame`/`process` | `window.__TAURI__.app`, `window.__TAURI__.path` (plugin/core) |

### Command definition rules

```rust
// src-tauri/src/lib.rs
#[tauri::command]
async fn store_get(key: String, state: tauri::State<'_, Store>) -> Result<serde_json::Value, String> {
    state.get(&key).map_err(|e| e.to_string())
}

#[tauri::command]
fn win_control(window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    match action.as_str() {
        "min" => window.minimize().map_err(|e| e.to_string()),
        "max" => window.maximize().map_err(|e| e.to_string()),
        "close" => window.close().map_err(|e| e.to_string()),
        _ => Err(format!("unknown action {action}")),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Store::default())
        .invoke_handler(tauri::generate_handler![store_get, win_control])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

Established details **[V]** ([Calling Rust from the
Frontend](https://tauri.app/develop/calling-rust/)):

- Arguments are camelCase by default on the JS side; add
  `#[tauri::command(rename_all = "snake_case")]` to opt out.
- Return `Result<T, E>` to reject the JS promise; the `E` value is the rejection
  payload (must be `Serialize`).
- Async commands run off the main thread — required for anything blocking
  (network, disk, `WebviewWindowBuilder::new`, see §7).
- Injectables without extra plumbing: `AppHandle`, `State<'_, T>`,
  `WebviewWindow`, `Window`, `Channel<T>`.
- Binary payloads: return `tauri::ipc::Response` instead of `Vec<u8>` to avoid
  the JSON array encoding.
- Commands registered from `lib.rs` must not be `pub` (the generated handler
  references them by path).
- Custom app commands need **no** capability/ACL entry; only core and plugin
  commands are gated. `core:*` commands require permissions such as
  `core:window:allow-start-dragging`. **[V]**
  ([capabilities](https://tauri.app/security/capabilities/),
  [window customization](https://tauri.app/learn/window-customization/))

---

## 3. Rust → JS events

```rust
use tauri::{Emitter, Manager};

#[tauri::command]
async fn probe_streams(app: tauri::AppHandle, url: String) -> Result<(), String> {
    app.emit("lift:probe", serde_json::json!({ "url": url, "stage": "start" }))
        .map_err(|e| e.to_string())?;
    // ...
    app.emit_to("main", "lift:probe", serde_json::json!({ "url": url, "stage": "done" }))
        .map_err(|e| e.to_string())
}
```

- `Emitter` provides `emit`, `emit_to`, `emit_filter`; payload must be
  `Serialize + Clone`. **[V]** ([Calling the Frontend from
  Rust](https://tauri.app/develop/calling-frontend/))
- JS side: `listen` returns a Promise resolving to an unlisten function — "you
  must await the returned promise" (an un-awaited unlisten leaks). **[V]**
  (same page)
- Listeners are removed on page reload ("automatically cleaned up when the
  window is reloaded / navigated away") but **not** on SPA route changes inside
  one document — the bridge must unlisten explicitly if the UI re-binds
  handlers. **[V]** (same page)
- No capability gates events. **[V]** (same page)
- High-frequency streams (probe logs, download progress) should use
  `tauri::ipc::Channel<T>` instead of events: "A Channel is the JavaScript
  counterpart of `tauri::ipc::Channel`… the Rust command can declare a
  `tauri::ipc::Channel<T>` parameter with the same name; every value sent from
  Rust is then delivered to `Channel.onmessage`", ordered delivery, raw bytes
  delivered as binary. **[V]** ([JS API
  reference](https://tauri.app/reference/javascript/api/namespacecore/))
- Rust-side listening exists (`Listener::listen`, `listen_any`) for
  JS→Rust→JS hops. **[V]** ([Calling the Frontend from
  Rust](https://tauri.app/develop/calling-frontend/))

---

## 4. CSP defaults and media implications

### Default

- "CSP protection is only enabled if set on the Tauri configuration file." No
  `app.security.csp` → **no CSP header is injected by Tauri**. **[V]**
  ([CSP guide](https://tauri.app/security/csp/)) The schema type is an optional
  `Csp`; `null` means none. **[V]** ([config
  reference](https://tauri.app/reference/config/))
- This project ships its own CSP in `src/index.html`
  (`default-src 'self'; script-src 'self'; media-src 'self' https: blob:; connect-src 'self' https:` via
  `<meta http-equiv>`). That meta tag **still applies** under Tauri.

### What Tauri adds at build time

- "At compile time, Tauri parses all the frontend assets and changes the
  Content-Security-Policy to only allow loading of your own scripts and styles
  by injecting nonce and hash sources." **[V]** (`SecurityConfig.dangerousDisableAssetCspModification`)
  Implementation: `inject_script_hashes` in
  [`crates/tauri-codegen/src/context.rs`](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri-codegen/src/context.rs).
- The worked example in the config reference shows the resulting header for the
  helloworld app: `default-src 'self'; connect-src ipc: http://ipc.localhost;
  script-src 'self' 'sha256-…'`. **[V]** (`HeaderConfig` description)

### Multiple policies intersect

CSP3: inline scripts "will be blocked unless **every** policy allows inline
script"; and "Multiple policies can be applied to a single resource." **[V]**
([CSP3](https://www.w3.org/TR/CSP3/)) So the meta tag and the Tauri-injected
policy are enforced together — the union of restrictions. Do not keep two
sources of truth: move the policy into `tauri.conf.json` and delete the meta
tag, or keep the meta tag and leave `app.security.csp` unset.

### Does IPC survive a CSP?

Tauri's IPC bootstrap prefers a custom-protocol round trip:

```js
fetch(window.__TAURI_INTERNALS__.convertFileSrc(cmd, 'ipc'), { ... })
// on failure:
// 'IPC custom protocol failed, Tauri will now use the postMessage interface instead'
// window.ipc.postMessage(...)
```

**[V]** ([`crates/tauri/scripts/ipc-protocol.js`](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/scripts/ipc-protocol.js))

The `fetch` goes to `http://ipc.localhost/<cmd>`, so a `connect-src` that omits
it makes that path fail and silently fall back to `postMessage` (which CSP does
not gate). Works, but with a warning and different error semantics — put
`connect-src ipc: http://ipc.localhost` in the policy. **[V]** for the URL and
fallback, **[U]** for the exact failure mode.

### Policy that matches this app

```json
"csp": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: asset: http://asset.localhost; media-src 'self' blob: https: asset: http://asset.localhost; connect-src 'self' ipc: http://ipc.localhost https:; worker-src 'self' blob:; frame-src 'none'; object-src 'none'"
```

Why each addition:

- `connect-src ipc: http://ipc.localhost` — §2/§4 above. **[V]**
- `worker-src 'self' blob:` — hls.js's UMD build starts its demuxer in a
  Worker created from a Blob URL:
  `const blob = new self.Blob([...]); const objectURL = self.URL.createObjectURL(blob); const worker = new self.Worker(objectURL);`
  with `enableWorker: true` by default. Without `blob:` in `worker-src` (or
  `child-src`/`default-src`) the worker cannot start. **[V]**
  ([`src/demux/inject-worker.ts`](https://github.com/video-dev/hls.js/blob/master/src/demux/inject-worker.ts),
  [`src/config.ts`](https://github.com/video-dev/hls.js/blob/master/src/config.ts))
  The current meta policy (`default-src 'self'`, no `worker-src`) therefore
  **already forbids the hls.js worker in the Electron build** — check the
  console for the hls worker warning before assuming parity. **[U]**
- `media-src … blob: https:` — MSE `blob:` URL plus direct HTTPS playback.
- `style-src 'unsafe-inline'` — only if the UI sets inline styles at runtime;
  Tauri's hash/nonce injection covers `<style>`/`<script>` elements, not
  `element.style`.
- `asset: http://asset.localhost` — only when the asset protocol is enabled.

### Response headers

`app.security.headers` accepts a **fixed allowlist** of names only:
`Access-Control-Allow-Credentials`, `Access-Control-Allow-Headers`,
`Access-Control-Allow-Methods`, `Access-Control-Max-Age`,
`Access-Control-Expose-Headers`, `Cross-Origin-Embedder-Policy`,
`Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`,
`Permissions-Policy`, `Service-Worker-Allowed`, `Timing-Allow-Origin`,
`X-Content-Type-Options`, `Tauri-Custom-Header`; `additionalProperties: false`,
and "The Content-Security-Policy header is defined separately". **[V]**
(`HeaderConfig` in the [config reference](https://tauri.app/reference/config/),
[CSP guide](https://tauri.app/security/csp/))

**`Access-Control-Allow-Origin` is not in that allowlist and cannot be
configured.** It is hard-coded to the window origin for Tauri's own responses:

```rust
let mut builder = HttpResponse::builder()
    .add_configured_headers(manager.config.app.security.headers.as_ref())
    .header("Access-Control-Allow-Origin", window_origin);
```

**[V]** ([`crates/tauri/src/protocol/tauri.rs`](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/src/protocol/tauri.rs))

That is a behavioural change from `main.js`, which forces
`Access-Control-Allow-Origin: *` on *every* response in the Electron session
(`session.defaultSession.webRequest.onHeadersReceived`). In Tauri only the
app's own documents get an ACAO header, always equal to `http://tauri.localhost`
— which is *not* a wildcard for third-party media hosts. See §7.

---

## 5. `reqwest` client on Windows

### 0.13 defaults (they changed from 0.12)

From the crate docs and feature list **[V]**
([reqwest 0.13.5](https://docs.rs/reqwest/latest/reqwest/)):

| Flag | Default | Note |
| --- | --- | --- |
| `default-tls` | on → **rustls** + `rustls-platform-verifier` | not native-tls; OS certificate store is used via the platform verifier |
| `http2` | on | ALPN-negotiated |
| `system-proxy` | **on** | "Use Windows and macOS system proxy settings automatically" |
| `charset` | on | |
| `socks` | **off** | must be enabled for `socks5://` |
| `stream` | off | required for `Response::bytes_stream` |
| `gzip`/`brotli`/`zstd`/`deflate` | off | |
| `json`/`multipart`/`cookies`/`hickory-dns`/`blocking` | off | |

`rustls-platform-verifier`: "A Rust library to verify the validity of TLS
certificates based on the operating system's certificate facilities… the OSes
CA constraints will be taken into account." **[V]**
([docs.rs](https://docs.rs/rustls-platform-verifier/latest/rustls_platform_verifier/))
→ corporate MITM roots installed in the Windows store keep working, as they do
under Electron.

Defaults for the knobs Nitrate cares about **[V]**
([`ClientBuilder`](https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html)):

| Method | Default |
| --- | --- |
| `timeout` | **no timeout** ("applied from when the request starts connecting until the response body has finished") |
| `read_timeout` | no timeout ("resets after a successful read") |
| `connect_timeout` | `None` |
| `redirect` | follow up to **10** |
| `pool_idle_timeout` | 90 s |
| `pool_max_idle_per_host` | `usize::MAX` |
| `user_agent` | none set by reqwest |
| `proxy` | system proxy if the `system-proxy` feature is on; **adding one disables the system proxy** |

### Client for the port

```rust
use std::time::Duration;
use reqwest::{redirect, Client, Proxy};

pub fn http_client(proxy: Option<&str>, ua: &str) -> reqwest::Result<Client> {
    let mut b = Client::builder()
        .user_agent(ua)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))   // stall detector, not a deadline
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(redirect::Policy::limited(10))
        .tcp_nodelay(true);
    if let Some(p) = proxy {
        b = b.proxy(Proxy::all(p)?);            // "socks5://…" needs the `socks` feature
    } else {
        b = b.no_proxy();                        // explicit: do not inherit the system proxy
    }
    b.build()
}
```

- `Proxy::all/http/https/custom`, `basic_auth`, `custom_http_auth`,
  `no_proxy`; "Adding a proxy will disable the automatic usage of the 'system'
  proxy"; SOCKS is behind the `socks` feature and uses the same `Proxy::all`
  API with a `socks5://` URL. **[V]**
  ([`Proxy`](https://docs.rs/reqwest/latest/reqwest/struct.Proxy.html))
- Do **not** set a total `timeout()` on the shared client: it is a deadline that
  also covers body streaming, so a long media probe/segment download dies at
  the deadline. Use `connect_timeout` + `read_timeout` and per-request
  `timeout()` only where a hard cap is wanted. **[V]** (semantics above)
- Note the semver change: on 0.12 the default TLS was native-tls/Schannel; on
  0.13 it is rustls. Choosing `native-tls` (Schannel) is still possible with
  `features = ["native-tls"]` + `tls_backend_native()`. **[V]**
  (`ClientBuilder::tls_backend_native`, `use_native_tls` deprecated)

### Streaming (range requests, HLS segments, probes)

```rust
use futures_util::StreamExt;

let res = client.get(url)
    .header(reqwest::header::RANGE, format!("bytes={}-{}", start, end))
    .send().await?.error_for_status()?;

let mut stream = res.bytes_stream();   // requires features = ["stream"]
while let Some(chunk) = stream.next().await {
    let bytes = chunk?;
    // push to the frontend
}
```

`bytes_stream()` — "Convert the response into a Stream of Bytes from the body.
Available on crate feature `stream` only." **[V]**
([`Response`](https://docs.rs/reqwest/latest/reqwest/struct.Response.html))
For JS delivery, wrap the stream in a `tauri::ipc::Channel<&[u8]>` or
`tauri::ipc::Response` rather than emitting JSON arrays. **[V]** §3.

### Windows TLS / HTTP2 caveats

- With rustls the protocol floor is fixed by rustls (TLS 1.2/1.3); TLS 1.0/1.1
  is not offered. That is stricter than Chromium and *can* differ from what a
  legacy IPTV host accepts. **[U]**
- With native-tls → Schannel, the OS governs: "TLS 1.3 is supported starting in
  Windows 11", and "Starting with Windows 11 Insider Preview releases in 2024,
  TLS versions 1.0 and 1.1 will be disabled by default" (client and server,
  in-market OS unaffected). **[V]** ([Schannel protocols in
  TLS/SSL](https://learn.microsoft.com/en-us/windows/win32/secauthn/protocols-in-tls-ssl--schannel-ssp-))
- HTTP/2 is on by default; if a CDN misbehaves behind a middlebox, fall back
  per-client with `http1_only()`, or tune `http2_keep_alive_interval`,
  `http2_adaptive_window`, `http2_initial_stream_window_size`. **[V]**
  (`ClientBuilder` methods)
- DNS: the default resolver is "default threadpool using getaddrinfo";
  `hickory-dns` swaps in an async resolver. `resolve(host, addr)` and
  `resolve_to_addrs(host, &[addr])` pin a host to a fixed address set. **[V]**
  (feature list + `ClientBuilder`)
  This is the lever for the "dead CDN A-record stalls playback" problem in
  `MAP.md` open question 1: pinning to a *reachable* address is possible per
  host, but reqwest/hyper has no built-in parallel-dial race across all A
  records — the Electron CONNECT proxy still has no drop-in equivalent. **[U]**
- `tcp_keepalive`, `tcp_user_timeout`, `local_address`, `interface` exist for
  multi-homed machines. **[V]** (`ClientBuilder`)

---

## 6. WebView2 media: codecs, MSE, PiP

WebView2 renders with the Edge/Chromium engine of the installed Evergreen
Runtime; codecs are therefore Edge's codec set plus whatever Windows supplies.
**[V]** ([Introduction to WebView2](https://learn.microsoft.com/en-us/microsoft-edge/webview2/))

### Codec support (Microsoft's own table)

| Codec | Support in Edge/WebView2 | Note |
| --- | --- | --- |
| H.264 (AVC) | Supported | default path is Media Foundation H264 decoder (DXVA), then D3D11 VDA, then FFmpeg SW |
| H.265 (HEVC) | **Conditionally supported** | "Requires a valid HEVC Video Extension and a working HEVC decoder path" |
| VP8 / VP9 | Supported | |
| AV1 | Supported | hardware decode depends on device/GPU |
| XAVC / XAVC HS | **Not supported** | by the built-in Windows playback stack |

**[V]** ([Fix Edge video playback problems](https://learn.microsoft.com/en-us/troubleshoot/microsoft-edge/development/video-playback-issues))
Diagnostics: `edge://media-internals` (codec/decoder per track) and `edge://gpu`
(Video Acceleration Information). **[V]** (same page)

Practical consequence for this player: open the same streams as today, but gate
with `MediaSource.isTypeSupported()` / `video.canPlayType()` and surface HEVC
failures, since HEVC needs the store extension that Electron's bundled Chromium
also lacked — behaviour should match, but the *set* of hardware-decoded codecs
depends on the GPU, and AV1 may be software-only. **[U]**

### MSE (hls.js / dash.js)

Both players are plain MSE clients (`Hls.isSupported()`, `window.MediaSource` in
`src/player.js`); MSE is standard Chromium and is not listed among the WebView2
differences, so no change is expected. **[V]** +
**[V]** ([Differences between Microsoft Edge and
WebView2](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/browser-features)
— MSE/EME are not in the "features that differ" table)

### Picture-in-Picture

- `HTMLVideoElement.requestPictureInPicture()` and
  `disablePictureInPicture` are Chromium features; the WebView2 differences page
  does **not** list PiP among modified/disabled browser features, so
  document-level PiP behaves as in Edge. **[V]** (same page)
- **Document Picture-in-Picture** (`window.documentPictureInPicture`,
  `requestWindow()`) requires a secure context and is enabled from Chrome 116
  (Edge is a Chromium mirror → 116+). **[V]**
  ([MDN DocumentPictureInPicture](https://developer.mozilla.org/en-US/docs/Web/API/DocumentPictureInPicture),
  MDN browser-compat-data)
- Secure context is satisfied: `http://tauri.localhost` is potentially
  trustworthy because the host "ends with '.localhost'". **[V]** ([Secure
  Contexts §3.1](https://w3c.github.io/webappsec-secure-contexts/))
  This also unlocks `navigator.clipboard`, `crypto.subtle`, `MediaRecorder` etc.
  that Electron had over `file://` (file: is also potentially trustworthy, so
  parity holds). **[V]** (same spec)
- Which means U8 (compact PiP) can stay a *webview* feature. If it must be a
  separate native window (always-on-top, custom chrome, per-window opacity —
  which Document PiP does not offer), it has to be a second Tauri window instead.
  `WindowConfig` still has `alwaysOnTop`, `transparent`, `decorations`,
  `skipTaskbar`, `visibleOnAllWorkspaces`. **[V]** ([config
  reference](https://tauri.app/reference/config/))
- `documentPictureInPicture.requestWindow()` opens its own top-level window
  owned by the browser process; the WebView2 "opened in new window" path is
  intercepted by wry's `on_new_window`/`new-window` handling. Verify on the
  target runtime before committing U8 to it. **[?]**

### Autoplay

- Tauri has **no** `autoplay` config key (not present anywhere in the v2
  schema). wry's `WebViewAttributes` has `autoplay: bool` ("Whether all media
  can be played without user interaction"), and its Windows backend appends
  `--autoplay-policy=no-user-gesture-required` when it is set — but Tauri does
  not expose that attribute. **[V]** ([wry
  `webview2/mod.rs`](https://github.com/tauri-apps/wry/blob/dev/src/webview2/mod.rs),
  [wry `lib.rs`](https://github.com/tauri-apps/wry/blob/dev/src/lib.rs))
- So the only route is `additionalBrowserArgs` (Windows) and it **replaces**
  wry's default argument string:

```json
"additionalBrowserArgs": "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows"
```

**[V]** for the replacement behaviour and the default string
(`additional_browser_args.unwrap_or_else(|| …)` in wry), **[V]** for
`additionalBrowserArgs` being Windows-only and requiring a distinct
`dataDirectory`.

### Background throttling

`WebviewWindowBuilder::background_throttling` is "Linux / Windows / Android:
Unsupported", i.e. Windows keeps Chromium's suspend policy — timers are
throttled and the view may be unloaded after ~5 minutes minimized. For a player
that must keep progress/state timers alive while minimized, add the three
`--disable-*background*` flags above. **[V]**
([`WebviewWindowBuilder`](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html))

### Drag & drop

`disable_drag_drop_handler()` — "This is required to use HTML5 drag and drop
APIs on the frontend on Windows since we replace the drag drop handler of
WebView2." Required if the UI accepts dropped media files. **[V]** (same page)

---

## 7. Electron → Tauri migration traps

| Electron (`main.js`/`preload.js`) | Tauri v2 | Trap |
| --- | --- | --- |
| `win.loadFile('src/index.html')` | `build.frontendDist` | origin changes `file://` → `http://tauri.localhost` |
| `localStorage`/IndexedDB in Electron `userData` | WebView2 user-data dir, origin `http://tauri.localhost` | **existing localStorage does not carry over**; state that matters must live in `state.json` (ADR-003) |
| `webPreferences.sandbox: true`, `preload.js` | none — no preload, no Node in the page | anything Node-specific in `preload.js` must become Rust |
| `ipcRenderer.invoke` / `.on` | `invoke` / `listen` | no sync IPC; `sendSync` must be redesigned |
| `session.defaultSession.webRequest.onHeadersReceived` forcing `ACAO: *` | **no equivalent** | see below |
| `session.setProxy({ proxyRules })` | `WindowConfig.proxyUrl` / `proxy_url()` / `additionalBrowserArgs --proxy-server=` | one proxy for the whole webview, no per-host rules |
| `app.setPath('userData', …)` | `WebviewWindowBuilder::data_directory` | config path is relative to `localDataDir()` + label |
| `frame: false` | `decorations: false` | |
| `-webkit-app-region: drag` | `data-tauri-drag-region` + `core:window:allow-start-dragging` | see below |
| `shell.openExternal` | `tauri-plugin-opener` | plugin + ACL entry |
| `desktopCapturer` / `capturePage` | **no built-in API** | `with_webview` → `ICoreWebView2::CapturePreview` |
| `app.requestSingleInstanceLock` | `tauri-plugin-single-instance` | |
| `autoUpdater` | `tauri-plugin-updater` | out of scope for parity |
| tray/menu/custom protocol | core APIs / `register_uri_scheme_protocol` | |

### The CORS rewrite is the hard one

`main.js` installs
`session.defaultSession.webRequest.onHeadersReceived` forcing
`Access-Control-Allow-Origin: *` on every response. Tauri has no such hook:

- `app.security.headers` only affects Tauri's **own** protocol responses and
  cannot set `Access-Control-Allow-Origin` at all (§4). **[V]**
- `WebviewWindowBuilder::on_web_resource_request` — "Currently only implemented
  for the tauri URI protocol. NOTE: Currently this is not executed when using
  external URLs such as a development server". **[V]**
  ([`WebviewWindowBuilder`](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html))

So a remote HLS manifest or segment fetched by hls.js with `fetch`/XHR will be
subject to the *host's* real CORS policy. Two viable answers, both already
implied by `MAP.md`:

1. Move the request to Rust (`reqwest`) — CORS does not apply there — and hand
   the bytes to JS (blob URL, `Channel`, or a local proxy).
2. Run a loopback HTTP proxy in Rust and point the webview at it
   (`proxyUrl` or `--proxy-server`), which also restores parallel-A-record
   dialing and header rewriting.

Option 2 reproduces today's behaviour wholesale; option 1 is smaller and fits
U4/U5. Recommended: option 1 for API/probe calls, option 2 only if a media host
without ACAO actually blocks playback in the parity tests.

### `-webkit-app-region`

Blink still implements it: `app-region` with keywords
`drag`/`no-drag`/`none`, and `-webkit-app-region` is declared as `alias_for:
"app-region"`. **[V]**
([`css_properties.json5`](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/css/css_properties.json5))
Chromium's draggable-region plumbing is applied by the browser UI layer, which
WebView2 does not host, so **do not rely on it** — the documented path is the
`data-tauri-drag-region` attribute plus capability permissions. **[U]** for the
"does not work" half, **[V]** for the Tauri path:

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "main-capability",
  "windows": ["main"],
  "permissions": [
    "core:window:default",
    "core:window:allow-close",
    "core:window:allow-minimize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-start-dragging"
  ]
}
```

**[V]** ([Window Customization](https://tauri.app/learn/window-customization/))
Keeping `-webkit-app-region` in `src/styles.css` is harmless; add
`data-tauri-drag-region` to the same elements in the Tauri build.

### Storage origin, not storage code

Under Electron, `localStorage` for a `file://` document is keyed to the
`userData` partition. Under Tauri it is keyed to `http://tauri.localhost` inside
the WebView2 user-data folder. Anything the UI persists in `localStorage`
(theme, volume, last tab) starts empty in the new build unless it is in
`state.json`. Flipping `useHttpsScheme` later moves it again (documented
warning, §1). Decide once, before shipping. **[V]** (schema warning) **[U]**
(consequence for this app)

### Threading

`WebviewWindowBuilder::new` from a sync command or event handler deadlocked on
Windows when the app and the window live on different threads (wry #583, now
closed). Keep window creation in `async` commands or on a dedicated thread.
**[V]** ([wry#583](https://github.com/tauri-apps/wry/issues/583))

---

## 8. Custom user-data dir + remote debugging port

### User-data directory

- Config: `WindowConfig.dataDirectory` — "Set a custom path for the webview's
  data directory (localStorage, cache, etc.), **relative to the local data
  directory (`localDataDir()`), followed by the window label**. To set absolute
  paths, use `WebviewWindowBuilder::data_directory`." **[V]** ([config
  reference](https://tauri.app/reference/config/))
- Windows rule: "WebViews with different values for settings like
  `additionalBrowserArgs`, `browserExtensionsEnabled` or `scrollBarStyle` must
  have different data directories." **[V]** (same field, and
  `additionalBrowserArgs`)
- WebView2 itself: default UDF is `<exe>.WebView2` next to the executable;
  a custom location is recommended for installed apps; one browser process
  session per UDF. **[V]** ([User data folder](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/user-data-folder))
- For the `SEANS_USER_DATA`-style test isolation, absolute paths are needed:

```rust
let mut builder = tauri::WebviewWindowBuilder::new(
    app, "main", tauri::WebviewUrl::App("index.html".into()),
);
if let Ok(dir) = std::env::var("NITRATE_USER_DATA") {
    builder = builder.data_directory(std::path::PathBuf::from(dir));
}
builder.build()?;
```

`WebviewWindowBuilder::data_directory(PathBuf)` — "Data directory for the
webview." **[V]**
([`WebviewWindowBuilder`](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html))
`setup` is the place to read the env var, since the config file cannot
interpolate absolute paths. **[U]**

### Remote debugging port (the CDP harness)

Microsoft documents `--remote-debugging-port=<port>` as the way to attach
Edge WebDriver / CDP to a WebView2 instance: "you need to provide this extra
command-line parameter when you're instantiating your WebView2 control… using
one of the recommended approaches in Globals", and the
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` registry value / environment variable
"lets you add to the command-line arguments that will be passed to the WebView2
Runtime browser process". **[V]** ([Automating and testing WebView2 with
Microsoft Edge WebDriver](https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/webdriver))

In Tauri that means:

```rust
// setup(), before building the window
let debug_args = std::env::var("LIFT_REMOTE_DEBUG_PORT")
    .map(|p| format!(" --remote-debugging-port={p}"))
    .unwrap_or_default();

let mut args = String::from(
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
     --autoplay-policy=no-user-gesture-required",
);
args.push_str(&debug_args);

let win = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
    .additional_browser_args(&args)
    .data_directory(user_data_dir())   // mandatory when args are customised
    .build()?;
```

Then the existing `tests/smoke.mjs` shape works unchanged in principle:
`GET http://127.0.0.1:<port>/json` → find the page target →
`webSocketDebuggerUrl` → CDP. **[V]** for the port/endpoint semantics
(same MS page + Chromium DevTools protocol), **[U]** for the exact `/json`
payload identical to Electron's (same Chromium DevTools HTTP handler; verify
once on the packaged build).

Caveats:

- Chrome ≥ 136 refuses `--remote-debugging-port` unless a **non-default**
  `--user-data-dir` is also given. WebView2's UDF is already a per-app
  non-default directory, so this should be satisfied — verify, and never point
  it at a real profile. **[V]** ([Chrome remote debugging port
  hardening](https://developer.chrome.com/blog/remote-debugging-port))
- The DevTools port has **no authentication**. Only enable it from an opt-in
  env var, bind loopback, and never in a shipped build. **[U]**
- `additionalBrowserArgs` replaces wry's defaults, so the
  `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection` prefix must
  be kept or the WebView2 mini-menu/smartscreen UI comes back. **[V]** (wry
  source, §6)
- `devtools` in `WindowConfig` "works in debug builds, but requires `devtools`
  feature flag to enable it in release builds" — that flag gates the *interactive
  inspector*, not CDP. **[V]** ([config
  reference](https://tauri.app/reference/config/))
- If the port must be discovered dynamically, `--remote-debugging-port=0` writes
  `DevToolsActivePort` inside the browser user-data dir (`…\EBWebView\` for
  WebView2) — Chromium behaviour, not documented for WebView2. **[?]**
- Tauri's official alternative is `tauri-driver` + Edge WebDriver
  (`msedgedriver`), which also drives WebView2 over CDP and gives a real
  WebDriver session instead of a hand-rolled one. **[V]**
  ([Tauri WebDriver testing](https://tauri.app/develop/tests/webdriver/))

---

## What does not exist

Stated explicitly because the Electron code assumes otherwise:

1. **No request/response header hook for remote traffic.** `onHeadersReceived`,
   `webRequest`, `will-filter-response` — nothing. `on_web_resource_request` is
   tauri-protocol-only; `security.headers` is an allowlist without
   `Access-Control-Allow-Origin`. (§4, §7)
2. **No per-session / per-host proxy rules.** One proxy URL per webview
   (`proxyUrl`, `--proxy-server`), plus reqwest's own client config for Rust
   traffic. (§5, §7)
3. **No `file://` frontend.** Bundled assets are served from
   `http://tauri.localhost`; arbitrary files need the asset protocol or Rust.
   (§1)
4. **No screenshot/capture API** on `Webview` or `WebviewWindow` (method lists
   checked on docs.rs). Use `with_webview` and the platform API
   (`ICoreWebView2::CapturePreview` on Windows). **[V]**
   ([`Webview`](https://docs.rs/tauri/latest/tauri/webview/struct.Webview.html))
5. **No `autoplay` knob** and no `background_throttling` on Windows — both are
   `additionalBrowserArgs` territory. (§6)
6. **No synchronous IPC.** `sendSync` patterns must be re-shaped. (§2, §3)

---

## Open questions in MAP.md answered

1. **Media proxy.** `WindowConfig.proxyUrl` / `WebviewWindowBuilder::proxy_url`
   **does exist on Windows** (wry turns it into `--proxy-server=`), so the
   "Tauri has no webview proxy API" premise is wrong. But `proxyUrl` and
   `additional_browser_args` are mutually exclusive in wry's implementation: if
   you pass custom args you must add `--proxy-server=` yourself. Per-host rules
   and parallel-A-record dialing still require the Rust proxy; reqwest alone
   cannot race A records. (§5, §7)
2. **Forced CORS header.** Confirmed unavailable (§4, §7). Prefer moving
   manifest/segment fetches into Rust; keep a loopback proxy as the fallback.
3. **Devtools in release.** `--remote-debugging-port` via
   `additionalBrowserArgs` (opt-in env var) is the supported route; the
   `devtools` feature only unlocks the interactive inspector. (§8)
4. **Cutover packaging.** Not researched here (bundle/NSIS is U9).

---

## Sources

Tauri:

- <https://tauri.app/reference/config/> — `frontendDist`, `devUrl`,
  `withGlobalTauri`, `csp`, `headers`, `assetProtocol`, `dataDirectory`,
  `additionalBrowserArgs`, `useHttpsScheme`, `devtools`
- <https://tauri.app/develop/calling-rust/>
- <https://tauri.app/develop/calling-frontend/>
- <https://tauri.app/security/csp/>
- <https://tauri.app/security/http-headers/>
- <https://tauri.app/security/asset-protocol/>
- <https://tauri.app/security/capabilities/>
- <https://tauri.app/learn/window-customization/>
- <https://tauri.app/reference/javascript/api/namespacecore/>
- <https://tauri.app/develop/tests/webdriver/>
- <https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html>
- <https://docs.rs/tauri/latest/tauri/webview/struct.Webview.html>
- <https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/src/protocol/tauri.rs>
- <https://github.com/tauri-apps/tauri/blob/dev/crates/tauri/scripts/ipc-protocol.js>
- <https://github.com/tauri-apps/tauri/blob/dev/crates/tauri-codegen/src/context.rs>
- <https://github.com/tauri-apps/tauri/blob/dev/packages/api/src/core.ts>
- <https://github.com/tauri-apps/wry/blob/dev/src/webview2/mod.rs>
- <https://github.com/tauri-apps/wry/blob/dev/src/lib.rs>
- <https://github.com/tauri-apps/wry/issues/583>

HTTP from Rust:

- <https://docs.rs/reqwest/latest/reqwest/> — defaults, features, TLS
- <https://docs.rs/reqwest/latest/reqwest/struct.ClientBuilder.html>
- <https://docs.rs/reqwest/latest/reqwest/struct.Response.html> — `bytes_stream`
- <https://docs.rs/reqwest/latest/reqwest/struct.Proxy.html>
- <https://docs.rs/rustls-platform-verifier/latest/rustls_platform_verifier/>

Win32 / WebView2:

- <https://learn.microsoft.com/en-us/windows/win32/secauthn/protocols-in-tls-ssl--schannel-ssp->
- <https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/user-data-folder>
- <https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/working-with-local-content>
- <https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/browser-features>
- <https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/webdriver>
- <https://learn.microsoft.com/en-us/troubleshoot/microsoft-edge/development/video-playback-issues>
- <https://developer.chrome.com/blog/remote-debugging-port>
- <https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/css/css_properties.json5>

Web platform / media:

- <https://developer.mozilla.org/en-US/docs/Web/API/DocumentPictureInPicture>
- <https://w3c.github.io/webappsec-secure-contexts/>
- <https://www.w3.org/TR/CSP3/>
- <https://github.com/video-dev/hls.js/blob/master/src/demux/inject-worker.ts>
- <https://github.com/video-dev/hls.js/blob/master/src/config.ts>
