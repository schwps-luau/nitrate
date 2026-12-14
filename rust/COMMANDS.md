# Nitrate — IPC contract (Electron `window.nitrate` → Tauri commands)

Source of truth: `preload.js` (surface) + `main.js` (behaviour). The Rust side
must not invent a different shape: the UI calls these and never touches
`ipcRenderer` directly.

Naming: Tauri commands are `snake_case` functions; JS passes `camelCase`
arguments because Tauri converts them. To keep the bridge dumb, every command
takes **one struct argument** named `payload` (serde `Deserialize`), so the JS
shim can pass the preload-shaped object unchanged.

## State / store

| lift call | command | payload | returns |
| --- | --- | --- | --- |
| `store.get()` | `store_get` | – | `Value` (whole `state.json`) |
| `store.set(s)` | `store_set` | `s: Value` | `Value` |
| `store.patch(p)` | `store_patch` | `patch: Value` | `Value` (merged) |
| `store.setSync(s)` | `store_set` | same, fire-and-forget | – |

`setSync` was a synchronous IPC only because the renderer's `beforeunload`
had to flush before Electron tore the renderer down. In Tauri the OS window
close is owned by Rust: the app keeps the last state in memory and writes it in
`RunEvent::ExitRequested` / `WindowEvent::CloseRequested`. The shim maps
`setSync` to a normal `invoke` and **also** keeps a JS mirror, so nothing is
lost if the webview dies first.

Write path (parity): `state.json.tmp` → `rename` (atomic), `JSON.stringify(v, null, 2)`,
`mkdir -p` of the parent, silently ignore a read-only profile.
Legacy migration: if no `state.json`, copy from `%APPDATA%\Seans` then
`%APPDATA%\Lift`.

## Cast graph

| nitrate call | command | payload | returns |
| --- | --- | --- | --- |
| `castEpisode({id, title, originName, year, isSeries, season, episode})` | `cast_episode` | same | `{imdb, episodeImdb, year, credits[], names{}}` or `null` |

`cast_episode` owns the four networked hops the renderer used to run inline
(title search → episode list → billing block → Wikidata labels). Rules kept
from `src/app.js`:

- title search: `mainSearch(first:10, type:TITLE)`, score 40 + 35 exact name
  (or +12 partial, −25 miss) + 25 exact year (+10 for ±1, −30 otherwise) +
  `max(0, 10 - index)`; accept at `>= 60`, otherwise cache a miss.
- episodes: `first: 250` per page, up to 6 pages, matched on season+episode.
- credits: `first: 100`, categories actor/actress; a `primaryImage` counts only
  when `height >= width * 0.9`, so wide stills never become portraits.
- names: one SPARQL `VALUES` block (≤120 ids) for `ru`/`en` labels and `P18`.
- cache: `<userData>/cast-cache.json`, 30 days for a hit, 3 days for a miss.
  Warm resolves cost 0 ms; the renderer keeps its own localStorage cache for
  the Electron shell.

The renderer still does the catalogue matching: it holds `info.people.actors`,
and matching 19 credits against it is free.

## API

| lift call | command | payload | returns |
| --- | --- | --- | --- |
| `api(path, {method, body, base})` | `api_request` | `{path, method, body, base}` | `{status, ok, data, base, ms}` or `{ok:false,status:0,data:null,error,base}` |
| `base()` | `api_base` | – | string |
| `setBase(v)` | `api_set_base` | `{value}` | `{ok, base}` |
| `official(path, {method, body, token})` | `official_request` | `{path, method, body, token}` | `{status, ok, data}` / error object |
| `json(url, timeoutMs)` | `json_get` | `{url, timeoutMs}` | `{status, ok, data}` / error object |

Behaviour that must survive the port:

- `UA = "Nitrate/0.4.0 (Windows; desktop)"`; `Accept: application/json`;
  `Content-Type: application/json` only when a body is present.
- Response body → text → `JSON.parse`, keep text on failure. `ok = res.ok`.
- Base resolution: `KNOWN_BASES = [https://api.faphz.com, https://veve.ws]`,
  preferred from `state.settings.apiBase`, probe `GET /genre` (200 wins),
  cache 10 min, `force` re-probes, fallback `DEFAULT_BASE`.
- `normalizeBase`: trim, strip trailing `/`, prepend `https://` when no scheme,
  return `origin` (+ path when non-root).
- `api_request` retries **once** on `status >= 500` or on error, but only when
  the caller did not pin `base`.
- `official_request`: base `NITRATE_OFFICIAL_BASE` or `https://api.liftw.ws`,
  15 s timeout, `Authorization: Bearer <token>` when token non-empty.
- `json_get`: host allowlist `api.tvmaze.com`, `en.wikipedia.org`,
  `ru.wikipedia.org`; timeout clamp 1500–15000 ms, default 8000; reject non
  http(s) with `"bad url"` and other hosts with `"host not allowed"`.
- Error strings must stay `String(error)`-shaped: the UI shows them.

## Media

| lift call | command | payload | returns |
| --- | --- | --- | --- |
| `probeStreams(urls)` | `stream_probe` | `{urls}` | array of `{url, ok, status, ms, error?}` |
| `portrait(req)` | `cast_portrait` | `{name, en, imdbId, year}` | portrait object or null |

- `stream_probe`: keep at most 6 http(s) URLs, 4 s timeout each, `ok` is
  `res.ok || status === 206`, resolve with the first success (list is partial
  on early resolve), never reject.
- `cast_portrait`: truncate `name`/`en` to 160 chars, `imdbId` 32, empty name →
  null. Implementation is `portrait.js` — port it as its own unit (U6).

## Window shell

| lift call | command | payload | returns |
| --- | --- | --- | --- |
| `win.minimize()` | `window_control` | `{action:"minimize"}` | – |
| `win.toggleMaximize()` | `window_control` | `{action:"maximize"}` | – |
| `win.close()` | `window_control` | `{action:"close"}` | – |
| `win.onState(cb)` | event `window:state` | `{maximized, fullscreen}` | unlisten fn |

- `window:state` is emitted 80 ms after the event settles (Electron fires
  `enter-full-screen` before `isFullScreen()` flips), and on page load.
- F11 toggles fullscreen at the **native** level (works while the player has
  focus and the UI has no handler). In Tauri use a window-level shortcut or a
  `keydown` listener registered in Rust scope; must still fire when the webview
  swallows keys.
- Window state file `window-state.json`: `{x,y,width,height,maximized,fullscreen}`,
  written 400 ms debounced on move/resize/maximize/fullscreen/close, **never**
  while compact mode is active, from `getNormalBounds()`.
- `fitToDisplays`: min 1024×640, clamp to work area, keep x/y only when at
  least 80 px (40 px vertically) stays on screen.
- `setWindowOpenHandler`: `http(s)` → open external, deny in-app.

## Compact PiP

| lift call | command | payload | returns |
| --- | --- | --- | --- |
| `pip.enter({width,height})` | `pip_enter` | `{width, height}` | `{active, alwaysOnTop, opacity}` |
| `pip.exit()` | `pip_exit` | – | `{active, alwaysOnTop}` |
| `pip.top(on)` | `pip_top` | `{on}` | bool |
| `pip.opacity(v)` | `pip_opacity` | `{value}` | clamped f64 |
| `pip.state()` | `pip_state` | – | `{active, alwaysOnTop, opacity}` |

State machine (must be identical):

- Enter while already active → return current state, no re-entry.
- Park `getNormalBounds()`, `isMaximized()`, `isFullScreen()`,
  `isAlwaysOnTop()`.
- Clear the pending window-state save timer before mutating.
- Size: `max(320, width|480) × max(180, height|300)`.
- Remembered rect: `pipRect` then `pip-state.json.rect`, fitted to displays;
  a remembered rect `>=` the normal window in both axes is dropped (unmaximize
  race leftover).
- No position → bottom-right of the normal window's display, 24 px inset.
- Apply: leave fullscreen, unmaximize, `setMinimumSize(320,180)`,
  always-on-top per pref, `setOpacity(pref)`, `setBounds(rect)`, save prefs,
  show + focus.
- Reply **before** the rectangle has settled. Then re-assert the rect up to 8
  times, 80 ms apart, until it matches within 2 px; re-arm on `unmaximize` /
  `leave-full-screen`. Do not write the rect into prefs while settling.
- Track user drags into `pipRect` only when active and not settling, and only
  when `w >= 320 && h >= 180`.
- Maximize while active → immediately unmaximize.
- Exit: freeze the live rect (when settled), clear the mode, save prefs,
  opacity 1, restore the parked always-on-top, `setMinimumSize(1024,640)`,
  restore bounds, then fullscreen / maximize, focus, schedule a state save.
- `pip-state.json`: `{rect:{x,y,width,height}, alwaysOnTop:bool, opacity:0.3..1}`
  — compact rect only; `window-state.json` is never touched while active.
- Opacity clamp: 0.3–1.0, rounded to 2 decimals; applied only while active;
  pref is updated even when inactive.

## Misc

| lift call | command | payload | returns |
| --- | --- | --- | --- |
| `openExternal(url)` | `open_external` | `{url}` | bool |
| `info()` | `app_info` | – | `{name, version, platform, electron?}` |
| `screenshot(path)` | `dev_screenshot` | `{path}` | path |

`app_info.electron` is read by nobody important, but the UI may print the
version; return `{name:"Nitrate", version, platform:"windows", electron:null}`.
`screenshot` is dev-only and can be a no-op stub until the smoke harness needs
it.

## Not ported as commands (deliberate)

- The local DNS-racing CONNECT proxy (`startProxy` / `installProxy`) is *not* a
  renderer API. It exists to route Chromium's media traffic around dead A
  records. Options for Tauri are tracked in `MAP.md` (open question); the
  candidate is `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--proxy-server=...` with
  the same Rust proxy behind it. Must be decided before U1 closes.
- `session.defaultSession.webRequest.onHeadersReceived` (forced
  `Access-Control-Allow-Origin: *`). Re-check whether WebView2 needs it; if a
  media host really omits ACAO, the fallback is routing those requests through
  the Rust proxy instead of header rewriting.
