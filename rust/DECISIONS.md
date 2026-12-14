# ADRs — Nitrate Rust port

## ADR-001: Tauri v2 shell, web UI stays

Status: accepted (2026-12-13)

Context: 8.8k lines of HTML/CSS/JS drive the player, subtitles and panels. The
user wants the Electron dependency gone, not a different-looking app.

Decision: the entry point and all native work move to a Tauri v2 Rust crate in
`rust/app`; `src/` remains the frontend, loaded as a static `frontendDist`.
Electron APIs used by the UI are re-implemented as Tauri commands behind the
same `window.nitrate` object.

Consequences: UI code keeps working unchanged; `main.js`, `preload.js` and
`portrait.js` are ported to Rust; a small `src/bridge.js` is added and is inert
under Electron.

## ADR-002: Goal is size, startup and RAM

Status: accepted (2026-12-13)

Context: the user's stated goal: remove Electron, faster app, minimal RAM.

Decision: do not redesign the UI or the player in this port. Optimise for
removing Node/Chromium from the package (WebView2 is system-provided) and for
keeping the same feature set.

Consequences: no egui/native UI rewrite; heavy libs (hls.js, dash.js) stay in
the webview.

## ADR-003: Keep on-disk state formats

Status: proposed

Context: `%APPDATA%\Nitrate\state.json` holds accounts, watched marks, progress
and settings; `window-state.json` and `pip-state.json` hold window rectangles.

Decision: read and write the same files with the same schemas and the same
location, so the user keeps progress, watched marks and window layout.

Consequences: the Rust store must reproduce JSON key order where user-visible
and the same "sync write" behaviour used on player close.

## ADR-004: Incremental, Electron stays until parity

Status: proposed

Context: the app is used daily by the user.

Decision: build and test the Tauri app in `rust/app`; ship it as a separate
build until every check passes, then switch the installer and keep the Electron
tree as reference.

Consequences: two builds during the port; no data migration.
