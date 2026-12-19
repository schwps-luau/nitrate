'use strict';

const { app, BrowserWindow, ipcMain, net, session, shell, Menu, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const nodeNet = require('node:net');
const dns = require('node:dns');
const portraits = require('./portrait');
const { DiscordRpc } = require('./discord-rpc');
const zonaLib = require('./zona');

const DEFAULT_BASE = 'https://api.faphz.com';
const KNOWN_BASES = [
  'https://api.faphz.com',
  'https://veve.ws'
];
const UA = 'Nitrate/0.4.0 (Windows; desktop)';
/* Official Lift account + progress API, as used by the liftw.ws web player.
   NITRATE_OFFICIAL_BASE lets a local mock stand in for tests. */
const OFFICIAL_BASE = (process.env.NITRATE_OFFICIAL_BASE || 'https://api.liftw.ws').replace(/\/+$/, '');
/* Nitrate's Discord application (Rich Presence). Overridable so a fork or a
   test can point it elsewhere; NITRATE_DISCORD_RPC=0 disables it entirely. */
const DISCORD_CLIENT_ID = String(process.env.NITRATE_DISCORD_CLIENT_ID || '1583685278889934963').trim();
const DISCORD_DISABLED = /^(0|false|off|no)$/i.test(String(process.env.NITRATE_DISCORD_RPC || '').trim());
const DISCORD_PIPE = String(process.env.NITRATE_DISCORD_PIPE || '').trim();
let discordRpc = null;
const zona = zonaLib.createZona({ fetchJson });

function discord() {
  if (!discordRpc) {
    discordRpc = new DiscordRpc({
      clientId: DISCORD_CLIENT_ID,
      disabled: DISCORD_DISABLED,
      pipeNames: DISCORD_PIPE ? [DISCORD_PIPE] : undefined,
      log: (message) => { try { console.warn('[discord-rpc]', message); } catch {} }
    });
  }
  return discordRpc;
}

app.setName('Nitrate');
if (process.platform === 'win32') app.setAppUserModelId('io.nitrate.desktop');

/* Developer escape hatches: keep automated runs away from real user data. */
if (process.env.NITRATE_USER_DATA) app.setPath('userData', process.env.NITRATE_USER_DATA);
const HIDDEN_WINDOW = process.env.NITRATE_WINDOW === 'hidden';
const GHOST_WINDOW = process.env.NITRATE_WINDOW === 'ghost';

let baseUrl = null;
let baseCheckedAt = 0;
let win = null;

/* Compact "picture in picture" mode: the one window shrinks to a small,
   always-on-top player. The normal rectangle is parked here and restored on
   exit, and the saved window state is never overwritten with compact bounds. */
let pipState = null;
let pipRect = null;
let pipTopPref = true;
let pipOpacityPref = 1;
let pipApplying = false;

/* ------------------------------------------------------------------ state */

function stateFile() {
  return path.join(app.getPath('userData'), 'state.json');
}

/* Older builds stored everything under %APPDATA%\Lift and %APPDATA%\Seans. */
function migrateState() {
  const target = stateFile();
  if (fs.existsSync(target)) return;
  const candidates = ['Seans', 'Lift'].map((name) => path.join(app.getPath('appData'), name, 'state.json'));
  for (const legacy of candidates) {
    try {
      if (fs.existsSync(legacy)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(legacy, target);
        return;
      }
    } catch {
      /* try the next legacy location */
    }
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return {};
  }
}

function writeState(next) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

/* -------------------------------------------------------------------- api */

async function fetchJson(url, options = {}) {
  const res = await net.fetch(url, {
    method: options.method || 'GET',
    headers: {
      'User-Agent': UA,
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: options.signal
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, ok: res.ok, data };
}

function normalizeBase(value) {
  if (!value || typeof value !== 'string') return null;
  let v = value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  try {
    const u = new URL(v);
    if (!u.pathname || u.pathname === '/') return u.origin;
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/* Media hosts can stop answering without an error; probe them with a hard
   timeout so the player can pick a working mirror before loading. */
async function probeStream(url) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await net.fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: '*/*' },
      signal: controller.signal
    });
    try { if (res.body) await res.body.cancel(); } catch {}
    return { url, ok: res.ok || res.status === 206, status: res.status, ms: Date.now() - started };
  } catch (error) {
    return { url, ok: false, status: 0, error: String((error && error.message) || error), ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/* Stream hosts keep the headers Zona handed out for a stream (Referer,
   User-Agent and the like). Chromium forbids scripts from setting some of
   them, so the main process merges them into matching media requests. */
const zonaStreamHeaders = new Map();

function keepZonaHeaders(url, headers) {
  if (!url || !headers || typeof headers !== 'object') return;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
  if (!host) return;
  const current = zonaStreamHeaders.get(host) || {};
  zonaStreamHeaders.set(host, { ...current, ...headers });
  if (zonaStreamHeaders.size > 120) {
    const first = zonaStreamHeaders.keys().next().value;
    if (first) zonaStreamHeaders.delete(first);
  }
}

/* ------------------------------------------------------------- media proxy */
/* Some CDN hosts publish several A records and one of them can be dead.
   Chromium may then wait on the dead address for a long time, while a direct
   TCP race would already be using a working one. A tiny local CONNECT proxy
   resolves each host itself and opens the tunnel to whichever address answers
   first, so playback does not depend on Chromium's address choice. */

const DNS_TTL = 5 * 60 * 1000;
const dnsCache = new Map();

async function addressesFor(host) {
  const now = Date.now();
  const cached = dnsCache.get(host);
  if (cached && now - cached.at < DNS_TTL) return cached.ips;
  let ips = [];
  try {
    ips = await dns.promises.resolve4(host);
  } catch {
    try {
      const all = await dns.promises.lookup(host, { all: true });
      ips = all.map((entry) => entry.address);
    } catch {
      ips = [];
    }
  }
  /* Never cache an empty answer: a temporary DNS failure would otherwise
     disable the host for the whole TTL. */
  if (ips.length) dnsCache.set(host, { ips, at: now });
  return ips;
}

/* A rotated or dead address must not survive in the cache, otherwise the
   proxy keeps dialling it until the app restarts. */
function forgetHost(host) {
  dnsCache.delete(host);
}

function connectAny(ips, port) {
  return new Promise((resolve, reject) => {
    const list = ips.filter(Boolean);
    if (!list.length) return reject(new Error('no address'));
    let pending = list.length;
    let settled = false;
    list.forEach((ip) => {
      const socket = nodeNet.connect({ host: ip, port });
      let dead = false;
      const fail = () => {
        if (dead) return;
        dead = true;
        socket.destroy();
        pending -= 1;
        if (!settled && pending === 0) {
          settled = true;
          reject(new Error('all addresses failed'));
        }
      };
      /* Media CDNs and the API hosts can sit behind slow routes: a TCP
         handshake to Zona here currently takes 3-4 s. The old 1.5 s cap made
         the proxy answer 502 before the socket could connect, so every
         net.fetch (API included) failed with ERR_TUNNEL_CONNECTION_FAILED.
         A slow-but-working address must be allowed to finish; racing still
         picks whichever address connects first. */
      socket.setTimeout(10000, fail);
      socket.once('connect', () => {
        if (settled || dead) { socket.destroy(); return; }
        settled = true;
        dead = true;
        socket.setTimeout(0);
        resolve(socket);
      });
      socket.once('error', fail);
    });
  });
}

function startProxy() {
  const server = http.createServer((req, res) => {
    let target;
    try { target = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
    const port = Number(target.port) || 80;
    addressesFor(target.hostname)
      .then((ips) => connectAny(ips, port))
      .then((upstream) => {
        const headers = { ...req.headers, host: target.host };
        const head = req.method + ' ' + (target.pathname + target.search) + ' HTTP/1.1\r\n' +
          Object.entries(headers).map(([key, value]) => key + ': ' + value).join('\r\n') + '\r\n\r\n';
        upstream.write(head);
        req.pipe(upstream);
        upstream.pipe(res);
        upstream.on('error', () => res.destroy());
        req.on('error', () => upstream.destroy());
      })
      .catch(() => { forgetHost(target.hostname); res.writeHead(502); res.end(); });
  });

  server.on('connect', (req, client, head) => {
    const raw = String(req.url || '');
    let host = raw;
    let port = 443;
    const v6 = raw.match(/^\[([^\]]+)\]:(\d+)$/);
    if (v6) {
      host = v6[1];
      port = Number(v6[2]) || 443;
    } else {
      const at = raw.lastIndexOf(':');
      if (at > 0) {
        host = raw.slice(0, at);
        port = Number(raw.slice(at + 1)) || 443;
      }
    }
    if (!host) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    addressesFor(host)
      .then((ips) => connectAny(ips, port))
      .then((upstream) => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      })
      .catch(() => { forgetHost(host); client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function installProxy() {
  try {
    const port = await startProxy();
    await session.defaultSession.setProxy({
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:' + port + ';https=127.0.0.1:' + port
    });
  } catch {
    /* fall back to a direct connection */
  }
}

async function probeBase(base) {
  try {
    const r = await fetchJson(base + '/genre');
    if (r.status === 200 && Array.isArray(r.data)) return true;
    if (r.status === 200) return true;
  } catch {
    /* ignore */
  }
  return false;
}

async function resolveBase(force = false) {
  const state = readState();
  const preferred = normalizeBase(state.settings && state.settings.apiBase);
  const candidates = [];
  if (preferred) candidates.push(preferred);
  if (baseUrl && !force) candidates.unshift(baseUrl);
  for (const b of KNOWN_BASES) if (!candidates.includes(b)) candidates.push(b);

  if (!force && baseUrl && Date.now() - baseCheckedAt < 10 * 60 * 1000) return baseUrl;

  for (const candidate of candidates) {
    if (await probeBase(candidate)) {
      baseUrl = candidate;
      baseCheckedAt = Date.now();
      return baseUrl;
    }
  }
  baseUrl = preferred || DEFAULT_BASE;
  baseCheckedAt = Date.now();
  return baseUrl;
}

/* ------------------------------------------------------------------- app */

/* The window remembers where and how big it was. Without this every launch
   snapped back to the same default rectangle. */
function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function readWindowState() {
  try {
    const data = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    if (!data || !Number.isFinite(data.width) || !Number.isFinite(data.height)) return null;
    return data;
  } catch {
    return null;
  }
}

/* Keep the saved rectangle usable when a monitor was unplugged or the layout
   changed: clamp to the work area, and drop the position if it is off-screen. */
function fitToDisplays(state) {
  const width = Math.max(1024, Math.round(state.width));
  const height = Math.max(640, Math.round(state.height));
  const rect = { x: Math.round(state.x ?? 0), y: Math.round(state.y ?? 0), width, height };
  const area = screen.getDisplayMatching(rect).workArea;
  const visible = rect.x < area.x + area.width - 80 && rect.x + width > area.x + 80 &&
    rect.y < area.y + area.height - 80 && rect.y + height > area.y + 40;
  return {
    width: Math.min(width, area.width),
    height: Math.min(height, area.height),
    ...(visible ? { x: rect.x, y: rect.y } : {}),
    maximized: !!state.maximized,
    fullscreen: !!state.fullscreen
  };
}

/* Compact mode has its own memory: the small rectangle and the pin choice
   survive a restart instead of snapping back to 480x300 pinned every time. */
function pipStatePath() {
  return path.join(app.getPath('userData'), 'pip-state.json');
}

function readPipPrefs() {
  try {
    const data = JSON.parse(fs.readFileSync(pipStatePath(), 'utf8'));
    return {
      rect: data && data.rect ? data.rect : null,
      alwaysOnTop: !data || data.alwaysOnTop !== false,
      opacity: clampPipOpacity(data && data.opacity)
    };
  } catch {
    return { rect: null, alwaysOnTop: true, opacity: 1 };
  }
}

/* The compact window may fade, but never below the point where it is hard to
   grab again, and never above full opacity. */
function clampPipOpacity(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(1, Math.max(0.3, Math.round(number * 100) / 100));
}

/* A saved compact rectangle may belong to a monitor that is gone. Keep the
   size, drop the position when it would land off-screen. */
function fitPipRect(rect) {
  if (!rect) return null;
  const width = Math.max(320, Math.round(Number(rect.width) || 480));
  const height = Math.max(180, Math.round(Number(rect.height) || 300));
  const probe = {
    x: Number.isFinite(rect.x) ? Math.round(rect.x) : 0,
    y: Number.isFinite(rect.y) ? Math.round(rect.y) : 0,
    width,
    height
  };
  const area = screen.getDisplayMatching(probe).workArea;
  const visible = probe.x < area.x + area.width - 80 && probe.x + width > area.x + 80 &&
    probe.y < area.y + area.height - 80 && probe.y + height > area.y + 40;
  return { ...(visible ? { x: probe.x, y: probe.y } : {}), width, height };
}

function savePipPrefs() {
  if (!pipRect) return;
  try {
    fs.writeFileSync(pipStatePath(), JSON.stringify({
      rect: pipRect,
      alwaysOnTop: pipTopPref,
      opacity: pipOpacityPref
    }));
  } catch {
    /* read-only profile: the compact size is simply not remembered */
  }
}

/* Dragging the opacity slider fires dozens of input events; writing the small
   prefs file on every one of them blocks the main process. */
let pipPrefsTimer = null;
function schedulePipPrefsSave() {
  clearTimeout(pipPrefsTimer);
  pipPrefsTimer = setTimeout(savePipPrefs, 220);
}

/* Leaving the compact mode restores the parked rectangle. The fullscreen path
   opts out of re-applying a saved fullscreen, because F11 is switching the
   screen mode on right now and would otherwise undo its own keypress. */
function leavePipMode(restoreFullscreen = true) {
  if (!pipState) return { active: false, alwaysOnTop: false };
  const saved = pipState;
  if (!win || win.isDestroyed()) {
    pipState = null;
    pipApplying = false;
    return { active: false, alwaysOnTop: false };
  }
  /* Freeze the size and position the user actually left the mode with. */
  if (!pipApplying) {
    const live = win.getBounds();
    if (live.width >= 320 && live.height >= 180) pipRect = live;
  }
  pipState = null;
  pipApplying = false;
  savePipPrefs();
  win.setOpacity(1);
  if (saved.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver');
  else win.setAlwaysOnTop(false);
  win.setMinimumSize(1024, 640);
  win.setBounds(saved.bounds);
  if (restoreFullscreen && saved.fullscreen) win.setFullScreen(true);
  else if (saved.maximized) win.maximize();
  win.focus();
  scheduleWindowStateSave();
  return { active: false, alwaysOnTop: saved.alwaysOnTop };
}

/* Entering the compact mode. One window and one <video>, so there is no second
   stream to buffer, no drift and no extra network; the normal rectangle is
   parked while the compact mode is active. */
function enterPipMode(payload) {
  if (!win || win.isDestroyed()) return { active: false, alwaysOnTop: false, opacity: 1 };
  if (pipState) return { active: true, alwaysOnTop: win.isAlwaysOnTop(), opacity: pipOpacityPref };
  const prefs = readPipPrefs();
  pipTopPref = prefs.alwaysOnTop;
  pipOpacityPref = prefs.opacity;
  const normal = win.getNormalBounds();
  const wasMaximized = win.isMaximized();
  const wasFullscreen = win.isFullScreen();
  pipState = {
    bounds: normal,
    maximized: wasMaximized,
    fullscreen: wasFullscreen,
    alwaysOnTop: win.isAlwaysOnTop()
  };
  clearTimeout(windowStateTimer);
  const width = Math.max(320, Math.round(Number(payload && payload.width) || 480));
  const height = Math.max(180, Math.round(Number(payload && payload.height) || 300));
  const area = screen.getDisplayMatching(normal).workArea;
  let remembered = fitPipRect(pipRect) || fitPipRect(prefs.rect);
  /* A saved rectangle as big as the normal window is a leftover from the
     unmaximize race, not a compact size: ignore it instead of reopening the
     player at full size. */
  if (remembered && remembered.width >= normal.width && remembered.height >= normal.height) {
    remembered = null;
  }
  const base = remembered || { width, height };
  const rect = Number.isFinite(base.x)
    ? base
    : {
        x: Math.round(area.x + area.width - base.width - 24),
        y: Math.round(area.y + area.height - base.height - 24),
        width: base.width,
        height: base.height
      };
  pipApplying = true;
  if (wasFullscreen) win.setFullScreen(false);
  if (wasMaximized) win.unmaximize();
  win.setMinimumSize(320, 180);
  if (pipTopPref) win.setAlwaysOnTop(true, 'screen-saver');
  else win.setAlwaysOnTop(false);
  win.setOpacity(pipOpacityPref);
  win.setBounds(rect);
  pipRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  savePipPrefs();
  win.show();
  win.focus();

  /* Windows restores a maximized/fullscreen window asynchronously and that
     restore re-applies the old rectangle. The IPC reply is sent right away so
     the button and the layout flip instantly; the rectangle is re-asserted
     until the restore has landed instead of waiting for it up front. */
  let tries = 0;
  const settle = () => {
    if (!win || win.isDestroyed() || !pipState) return;
    const b = win.getBounds();
    const matches = Math.abs(b.width - rect.width) <= 2 && Math.abs(b.height - rect.height) <= 2 &&
      Math.abs(b.x - rect.x) <= 2 && Math.abs(b.y - rect.y) <= 2;
    if (!matches && tries < 8) {
      /* A restore of the parked window lands far away from the compact
         rectangle; a small difference means the user is already dragging the
         mini window, and fighting the pointer would snap it back. */
      const restored = b.width > rect.width + 200 || b.height > rect.height + 200;
      if (!restored) {
        pipRect = { x: b.x, y: b.y, width: b.width, height: b.height };
        pipApplying = false;
        savePipPrefs();
        return;
      }
      tries += 1;
      win.setBounds(rect);
      setTimeout(settle, 80);
      return;
    }
    pipRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    pipApplying = false;
  };
  settle();
  if (wasMaximized) win.once('unmaximize', () => { tries = 0; settle(); });
  if (wasFullscreen) win.once('leave-full-screen', () => { tries = 0; settle(); });

  return { active: true, alwaysOnTop: pipTopPref, opacity: pipOpacityPref };
}

/* Fullscreen and the compact window are alternatives. F11, the window controls
   and the recognition of a saved fullscreen all go through here, so the mode
   is always left before the screen mode changes — and leaving fullscreen never
   brings the compact window back on its own. */
function setWindowFullscreen(on) {
  if (!win || win.isDestroyed()) return;
  if (on && pipState) {
    const result = leavePipMode(false);
    win.webContents.send('pip:changed', result);
  }
  win.setFullScreen(!!on);
}

let windowStateTimer = null;

function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  if (GHOST_WINDOW || HIDDEN_WINDOW) return;
  /* The live rectangle is the small one while the compact mode is active, so
     the parked rectangle is what the next launch must reuse. */
  const compact = pipState;
  if (compact) savePipPrefs();
  const b = compact ? compact.bounds : win.getNormalBounds();
  const data = {
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    maximized: compact ? !!compact.maximized : win.isMaximized(),
    fullscreen: compact ? !!compact.fullscreen : win.isFullScreen()
  };
  try {
    fs.writeFileSync(windowStatePath(), JSON.stringify(data));
  } catch {
    /* a read-only profile just means the size is not remembered */
  }
}

function scheduleWindowStateSave() {
  clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(saveWindowState, 400);
}

function createWindow() {
  const savedState = readWindowState();
  const { maximized, fullscreen, ...size } = savedState ? fitToDisplays(savedState) : { width: 1440, height: 900 };
  win = new BrowserWindow({
    ...size,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0a0b0d',
    show: false,
    frame: false,
    autoHideMenuBar: true,
    title: 'Nitrate',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.once('ready-to-show', () => {
    if (HIDDEN_WINDOW) return;
    if (GHOST_WINDOW) {
      win.setSkipTaskbar(true);
      win.setOpacity(0);
      win.showInactive();
      return;
    }
    if (fullscreen) win.setFullScreen(true);
    else if (maximized) win.maximize();
    win.show();
  });

  win.on('resize', scheduleWindowStateSave);
  win.on('move', scheduleWindowStateSave);
  /* Track the compact rectangle from real user drags, but never during the
     moment the mode itself is still being applied (the maximized restore would
     otherwise leak the big rectangle into the saved compact size). */
  const syncPipRect = () => {
    if (!pipState || pipApplying) return;
    const b = win.getBounds();
    if (b.width >= 320 && b.height >= 180) pipRect = b;
  };
  win.on('resize', syncPipRect);
  win.on('move', syncPipRect);
  win.on('resized', syncPipRect);
  win.on('moved', syncPipRect);
  /* Double-clicking the drag strip must not blow the compact window up. */
  win.on('maximize', () => { if (pipState) win.unmaximize(); });
  win.on('maximize', scheduleWindowStateSave);
  win.on('unmaximize', scheduleWindowStateSave);
  win.on('enter-full-screen', scheduleWindowStateSave);
  win.on('leave-full-screen', scheduleWindowStateSave);
  win.on('close', saveWindowState);
  win.on('closed', () => { try { if (discordRpc) discordRpc.clearActivity(); } catch {} });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      setWindowFullscreen(!win.isFullScreen());
      event.preventDefault();
    }
  });

  /* Electron fires enter/leave-full-screen before isFullScreen() flips, so the
     payload has to be built once the transition settles. */
  let windowStateSendTimer = null;
  const sendWindowState = () => {
    if (!win || win.isDestroyed()) return;
    clearTimeout(windowStateSendTimer);
    windowStateSendTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      win.webContents.send('window:state', {
        maximized: win.isMaximized(),
        fullscreen: win.isFullScreen()
      });
    }, 80);
  };
  win.on('maximize', sendWindowState);
  win.on('unmaximize', sendWindowState);
  win.on('resize', sendWindowState);
  win.on('enter-full-screen', sendWindowState);
  win.on('leave-full-screen', sendWindowState);
  win.webContents.on('did-finish-load', sendWindowState);
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  migrateState();
  portraits.init(app.getPath('userData'));
  await installProxy();

  // Media CDNs answer with permissive CORS, but make sure nothing blocks playback.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = details.responseHeaders || {};
    const hasAcao = Object.keys(headers).some((k) => k.toLowerCase() === 'access-control-allow-origin');
    if (!hasAcao) headers['Access-Control-Allow-Origin'] = ['*'];
    callback({ responseHeaders: headers });
  });

  /* Zona hands out per-stream headers; some of them (User-Agent, Referer)
     cannot be set by renderer XHR, so apply them here by media hostname. */
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = details.requestHeaders || {};
    if (zonaStreamHeaders.size) {
      let host = '';
      try { host = new URL(details.url).hostname.toLowerCase(); } catch {}
      const extra = host ? zonaStreamHeaders.get(host) : null;
      if (extra) {
        for (const [key, value] of Object.entries(extra)) {
          if (!key) continue;
          if (/^(content-length|host|connection|accept-encoding)$/i.test(key)) continue;
          requestHeaders[key] = String(value);
        }
      }
    }
    callback({ requestHeaders });
  });

  ipcMain.handle('api:request', async (_event, payload) => {
    const { path: apiPath = '/', method = 'GET', body = null, base = null } = payload || {};
    const started = Date.now();
    let target = normalizeBase(base) || (await resolveBase());
    const url = target + (apiPath.startsWith('/') ? apiPath : '/' + apiPath);
    try {
      let result = await fetchJson(url, { method, body });
      if (result.status >= 500 && !base) {
        target = await resolveBase(true);
        result = await fetchJson(target + (apiPath.startsWith('/') ? apiPath : '/' + apiPath), { method, body });
      }
      return { ...result, base: target, ms: Date.now() - started };
    } catch (error) {
      if (!base) {
        try {
          target = await resolveBase(true);
          const result = await fetchJson(target + (apiPath.startsWith('/') ? apiPath : '/' + apiPath), { method, body });
          return { ...result, base: target, ms: Date.now() - started };
        } catch (error2) {
          return { ok: false, status: 0, data: null, error: String(error2), base: target };
        }
      }
      return { ok: false, status: 0, data: null, error: String(error), base: target };
    }
  });

  ipcMain.handle('api:base', async () => resolveBase());

  /* Official Lift account API (the same one the web player uses). Requests go
     through the main process so neither CORS nor the renderer CSP can block
     them, and the bearer token never leaves the app. */
  ipcMain.handle('official:request', async (_event, payload) => {
    const { path: apiPath = '/', method = 'GET', body = null, token = '' } = payload || {};
    const url = OFFICIAL_BASE + (apiPath.startsWith('/') ? apiPath : '/' + apiPath);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const headers = token ? { Authorization: 'Bearer ' + token } : {};
      const result = await fetchJson(url, { method, body, headers, signal: controller.signal });
      return result;
    } catch (error) {
      return { ok: false, status: 0, data: null, error: String((error && error.message) || error) };
    } finally {
      clearTimeout(timer);
    }
  });

  /* Zona source: login happens on the sync host, content and streams on the
     public API. The renderer persists its own session; main only performs
     the requests so the token never crosses CORS/CSP. */
  const zonaIpc = (handler) => async (_event, payload) => {
    try {
      const data = await handler(payload && typeof payload === 'object' ? payload : {});
      return { ok: true, data };
    } catch (error) {
      return {
        ok: false,
        status: error && error.status ? error.status : 0,
        error: String((error && error.message) || error || 'Zona недоступна'),
        data: error && error.data !== undefined ? error.data : null
      };
    }
  };
  const rememberStreamHeaders = (result) => {
    if (!result || !Array.isArray(result.streams)) return result;
    result.streams.forEach((stream) => {
      if (stream && stream.url && stream.headers) keepZonaHeaders(stream.url, stream.headers);
    });
    return result;
  };
  ipcMain.handle('zona:login', zonaIpc((payload) => zona.login(payload)));
  ipcMain.handle('zona:loadUser', zonaIpc((payload) => zona.loadUser(payload)));
  ipcMain.handle('zona:home', zonaIpc((payload) => zona.home(payload)));
  ipcMain.handle('zona:catalog', zonaIpc((payload) => zona.catalog(payload)));
  ipcMain.handle('zona:search', zonaIpc((payload) => zona.search(payload)));
  ipcMain.handle('zona:title', zonaIpc((payload) => zona.title(payload)));
  ipcMain.handle('zona:playlist', zonaIpc((payload) => zona.playlist(payload)));
  ipcMain.handle('zona:collection', zonaIpc((payload) => zona.collection(payload)));
  ipcMain.handle('zona:videoSources', zonaIpc((payload) => zona.videoSources(payload)));
  ipcMain.handle('zona:streams', zonaIpc(async (payload) => rememberStreamHeaders(await zona.streams(payload))));
  ipcMain.handle('zona:resolveStream', zonaIpc(async (payload) => rememberStreamHeaders(await zona.resolveStream(payload))));

  /* Cast portraits come from public APIs that do not all send CORS headers
     (TVmaze answers the renderer with a network error). Those lookups go
     through the main process, limited to the hosts the app actually uses. */
  const EXTERNAL_JSON_HOSTS = new Set(['api.tvmaze.com', 'en.wikipedia.org', 'ru.wikipedia.org']);
  ipcMain.handle('json:get', async (_event, payload) => {
    const { url = '', timeoutMs = 8000 } = payload || {};
    let host = '';
    try {
      const parsed = new URL(String(url));
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('protocol');
      host = parsed.hostname.toLowerCase();
    } catch {
      return { ok: false, status: 0, data: null, error: 'bad url' };
    }
    if (!EXTERNAL_JSON_HOSTS.has(host)) {
      return { ok: false, status: 0, data: null, error: 'host not allowed' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1500, Math.min(15000, Number(timeoutMs) || 8000)));
    try {
      return await fetchJson(String(url), { signal: controller.signal });
    } catch (error) {
      return { ok: false, status: 0, data: null, error: String((error && error.message) || error) };
    } finally {
      clearTimeout(timer);
    }
  });

  ipcMain.handle('cast:portrait', async (_event, payload) => {
    const request = payload && typeof payload === 'object' ? payload : {};
    const name = typeof request.name === 'string' ? request.name.slice(0, 160) : '';
    if (!name) return null;
    return portraits.portraitFor({
      name,
      en: typeof request.en === 'string' ? request.en.slice(0, 160) : '',
      imdbId: typeof request.imdbId === 'string' ? request.imdbId.slice(0, 32) : '',
      year: Number(request.year) || 0
    });
  });

  ipcMain.handle('stream:probe', async (_event, urls) => {
    const list = Array.isArray(urls)
      ? urls.filter((u) => typeof u === 'string' && /^https?:/i.test(u)).slice(0, 6)
      : [];
    if (!list.length) return [];
    /* Resolve with the first host that answers, so a dead mirror cannot delay
       playback until its own timeout expires. */
    return new Promise((resolve) => {
      const results = [];
      let pending = list.length;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      list.forEach((url, i) => {
        probeStream(url).then((r) => {
          results[i] = r;
          if (r.ok) finish(results.filter(Boolean));
        }).catch(() => {}).finally(() => {
          pending -= 1;
          if (pending === 0) finish(results.filter(Boolean));
        });
      });
    });
  });

  ipcMain.handle('api:setBase', async (_event, value) => {
    const normalized = normalizeBase(value);
    if (normalized) {
      baseUrl = normalized;
      baseCheckedAt = Date.now();
      const ok = await probeBase(normalized);
      return { ok, base: normalized };
    }
    baseUrl = null;
    baseCheckedAt = 0;
    return { ok: true, base: await resolveBase(true) };
  });

  ipcMain.handle('store:get', () => readState());

  ipcMain.handle('store:set', (_event, next) => writeState(next || {}));

  /* Synchronous write used by the renderer's beforeunload handler. */
  ipcMain.on('store:set-sync', (event, next) => {
    try {
      writeState(next || {});
      event.returnValue = true;
    } catch {
      event.returnValue = false;
    }
  });

  ipcMain.handle('store:patch', (_event, patch) => {
    const current = readState();
    const merged = { ...current, ...(patch || {}) };
    return writeState(merged);
  });

  ipcMain.handle('open:external', async (_event, url) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron
  }));

  ipcMain.handle('discord:setActivity', (_event, presence) => {
    const rpc = discord();
    const ok = rpc.setActivity(presence);
    return { ok, ...rpc.status() };
  });

  ipcMain.handle('discord:clear', () => {
    if (!discordRpc) {
      return { ok: true, enabled: !DISCORD_DISABLED, connected: false, connecting: false, hasActivity: false, clientId: DISCORD_CLIENT_ID };
    }
    const ok = discordRpc.clearActivity();
    return { ok, ...discordRpc.status() };
  });

  ipcMain.handle('pip:enter', (_event, payload) => enterPipMode(payload));

  ipcMain.handle('pip:exit', () => leavePipMode(true));

  ipcMain.handle('pip:top', (_event, value) => {
    if (!win || win.isDestroyed()) return false;
    if (value) win.setAlwaysOnTop(true, 'screen-saver');
    else win.setAlwaysOnTop(false);
    if (pipState) {
      pipTopPref = !!value;
      savePipPrefs();
    }
    return win.isAlwaysOnTop();
  });

  ipcMain.handle('pip:opacity', (_event, value) => {
    if (!win || win.isDestroyed()) return 1;
    pipOpacityPref = clampPipOpacity(value);
    if (pipState) {
      win.setOpacity(pipOpacityPref);
      schedulePipPrefsSave();
    }
    return pipOpacityPref;
  });

  ipcMain.handle('pip:state', () => ({
    active: !!pipState,
    alwaysOnTop: !!(win && !win.isDestroyed() && win.isAlwaysOnTop()),
    opacity: win && !win.isDestroyed() && typeof win.getOpacity === 'function'
      ? win.getOpacity()
      : pipOpacityPref
  }));

  ipcMain.on('window:control', (event, action) => {
    const target = BrowserWindow.fromWebContents(event.sender) || win;
    if (!target) return;
    if (action === 'minimize') target.minimize();
    else if (action === 'maximize') {
      if (target.isMaximized()) target.unmaximize();
      else target.maximize();
    } else if (action === 'fullscreen-on' || action === 'fullscreen-off') {
      if (target === win) setWindowFullscreen(action === 'fullscreen-on');
    } else if (action === 'close') target.close();
  });

  ipcMain.handle('dev:screenshot', async (_event, filePath) => {
    if (!win || typeof filePath !== 'string' || !filePath) return null;
    const image = await win.webContents.capturePage();
    fs.writeFileSync(filePath, image.toPNG());
    return filePath;
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  try { if (discordRpc) discordRpc.destroy(); } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
