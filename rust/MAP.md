# Nitrate — Rust (Tauri) port map

Goal: replace the Electron shell with a Rust/Tauri v2 app that runs the existing
web UI untouched, so startup is faster and RAM is lower. The Electron app stays
runnable and installable until the Tauri build reaches parity.

Where things live:

- `rust/MAP.md` — this file: plan, units, states, open questions.
- `rust/DECISIONS.md` — ADRs, one per decision.
- `rust/GLOSSARY.md` — domain terms and their Rust names.
- `rust/research/` — one file per researched topic, primary sources only.
- `rust/app/` - the Tauri application crate (entry point, commands, window, PiP).
- `rust/core/` - shared logic crate: `rlib` for Tauri, `core.wasm` for Electron.
- `src/core.js` - renderer handle for `core.wasm` (`window.nitrateCore`).
- `src/core-node.cjs` - main-process handle for the same wasm (pixel probes).
- `rust/COMMANDS.md` - the IPC contract every command must satisfy.
- `src/bridge.js` - frontend shim that defines `window.nitrate` on Tauri; inert in Electron.
- Electron shell - the shipping client: `main.js`, `preload.js`, `src/*.js`.

## Units

| # | Unit | Source | State | Notes |
| --- | --- | --- | --- | --- |
| U1 | Tauri scaffold | `rust/app` | open | window, config, frontend dist, single instance |
| U2 | Bridge shim | `src/bridge.js` | open | mirrors `preload.js` exactly |
| U3 | Store | `main.js` store:* | open | state.json read/write/patch, sync flush |
| U4 | API client | `main.js` api:*, official:* | open | reqwest, base resolution, proxy |
| U5 | Media probe | `main.js` stream:probe, json:get | open | range/HEAD probes |
| U6 | Portraits | `portrait.js` | open | regex + cache; research traps first |
| U7 | Window shell | `main.js` window:control/state | open | frameless, drag, min/max/close |
| U8 | Compact PiP | `main.js` pip:* | open | bounds, pin, opacity persistence |
| U9 | Packaging | `package.json` build | open | NSIS + portable, icon, version |
| U10 | Smoke | `tests/smoke.mjs` | open | drive WebView2 over CDP |
| U11 | Episode cast graph | `src/app.js` `episodeCastFor` | done | `cast_episode`: IMDb title → episode → credits → Wikidata, 30-day disk cache; cold ~3 s network, warm 0 ms |

## wasm core (`rust/core`)

The renderer calls Rust synchronously: `tools/build-core.mjs` compiles this
crate for `wasm32-unknown-unknown` into `src/core.wasm`, which `src/core.js`
instantiates once (base64 payload, `wasm-unsafe-eval` in the CSP) and exposes as
`window.nitrateCore`. The Tauri build links the same crate as an rlib, so every
ported rule has one implementation and two hosts.

ABI: `nitrate_alloc` → `nitrate_call(ptr, len) -> (out_ptr << 32) | out_len` →
`nitrate_free`. Request `{op, payload}`, answer `{ok, data|error}`. The u64
packing is wasm32-only; native tests call `handle(&[u8])` instead. Pixel probes
pass a pointer plus `w`/`h` (no JSON arrays).

| Module | Renderer source it replaced |
| --- | --- |
| `text.rs` | name normalisation, initials |
| `catalog.rs` | cast ranking, masterpiece shelf, episode cast |
| `format.rs` | views, durations, plurals, card/history subtitles |
| `state_rules.rs` | progress keys, watched marks, history/favourites |
| `cast.rs` | person portraits and episode billing |
| `portrait.rs` | portrait regexes, head/skin pixel probes |
| `color.rs` | hex↔HSL/HSV, palettes, theme tint |
| `account.rs` | Lift/progress payloads, error text, JWT expiry |
| `player_rules.rs` | speed/scale/eq/subtitle maths, domains |
| `panel.rs` | player drawer tabs and preset tables |
| `pages.rs` | cards, rows, dropdowns, home/library/person/settings pages |

`cargo test --manifest-path rust/core/Cargo.toml` (119 tests) and
`npm run build:core` gate every change; `npm test` runs the build first. The
line-count split with the wasm core in place is 52% Rust / 48% JS across
`src/app.js`, `src/player.js`, `src/bridge.js`, `main.js`, `preload.js`,
`portrait.js` and every non-`target` `*.rs`.

## Measured (Electron, cold, fresh profile)

| Screen | Time | Bound by |
| --- | --- | --- |
| Home first paint | 3.98 s | six `img.faphz.com` posters ≈ 1.8 s each |
| Title page | 0.78 s | IMDb GraphQL + posters |
| Cast tab S5E5 | 3.11 s | IMDb 3×, Wikidata 2× |
| Person page | 3.94 s | Wikidata + catalogue search + 23 posters |
| Store write (3.7 KB) | 33 ms | not a problem |
| Background FX frame | 8.3 ms | not a problem |

The slow parts are network-bound, not CPU-bound: a Rust port removes the
renderer from the wait and caches the graph, but cannot beat the round trips.
The remaining wins are architectural — paint the cast list before Wikidata
answers, and preload poster bytes.

## Open questions

1. **Media proxy.** Electron installs a local CONNECT proxy that resolves each
   host and dials every A record in parallel, so a dead CDN address cannot
   stall playback; Chromium is pointed at it with `session.setProxy`. Tauri has
   no webview proxy API. Candidates: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--proxy-server=127.0.0.1:<port>`
   with a Rust TCP proxy behind it (recommended, transparent to the UI), or
   drop it and accept Chromium's address choice. Decide before U1 closes.
2. **Forced CORS header.** Electron rewrites `Access-Control-Allow-Origin: *`
   on every response. WebView2 may not need it, but if a media host omits ACAO,
   the fix is the same Rust proxy rather than a header hook (Tauri has none).
3. **Devtools in release.** Enabled in dev by default; the smoke harness needs
   the CDP endpoint in a packaged build too.
4. **Cutover packaging.** NSIS + portable under the same name and icon,
   version 0.6.0; side-by-side install during the port.
