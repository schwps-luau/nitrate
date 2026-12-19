'use strict';

/* Minimal Discord Rich Presence client speaking the local IPC protocol
   directly. No native module and no extra dependency: Discord listens on a
   named pipe (Windows) or a Unix socket and exchanges length-prefixed JSON
   frames. The connection is lazy, so an app that never plays anything never
   touches Discord. */

const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

const OP = {
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4
};

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 128;
const MAX_ASSET_KEY = 256;
const ACTIVITY_TYPES = new Set([0, 1, 2, 3, 4, 5]);

/* Discord requires details/state to be 2..128 characters. Counting bytes
   (UTF-8) is the stricter interpretation and keeps Cyrillic titles safe. */
function clipText(value, maxBytes = MAX_TEXT_BYTES) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const ellipsis = '…';
  const limit = maxBytes - Buffer.byteLength(ellipsis, 'utf8');
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > limit) break;
    out += ch;
    bytes += size;
  }
  return (out.trimEnd() + ellipsis).trim();
}

function clipAssetKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_ASSET_KEY);
}

/* Rich Presence assets: uploaded application names or external URLs. Text
   belongs to its image, so an orphaned hover string is dropped instead of
   being rejected by Discord as a malformed asset. */
function sanitizeAssets(input) {
  if (!input || typeof input !== 'object') return null;
  const assets = {};
  const largeImage = clipAssetKey(input.large_image);
  const smallImage = clipAssetKey(input.small_image);
  if (largeImage) {
    assets.large_image = largeImage;
    const largeText = clipText(input.large_text);
    if (largeText) assets.large_text = largeText;
  }
  if (smallImage) {
    assets.small_image = smallImage;
    const smallText = clipText(input.small_text);
    if (smallText) assets.small_text = smallText;
  }
  return Object.keys(assets).length ? assets : null;
}

function sanitizePresence(input) {
  if (!input || typeof input !== 'object') return null;
  const details = clipText(input.details);
  const state = clipText(input.state);
  const hasDetails = details.length >= 2;
  const hasState = state.length >= 2;
  if (!hasDetails && !hasState) return null;
  const at = Number(input.at);
  const position = Number(input.position);
  const duration = Number(input.duration);
  const rate = Number(input.rate);
  const rawType = Number(input.type);
  const type = Number.isInteger(rawType) && ACTIVITY_TYPES.has(rawType) ? rawType : 0;
  return {
    type,
    details: hasDetails ? details : '',
    state: hasState ? state : '',
    playing: input.playing === true,
    position: Number.isFinite(position) && position > 0 ? position : 0,
    duration: Number.isFinite(duration) && duration > 1 ? duration : 0,
    rate: Number.isFinite(rate) && rate > 0 && rate <= 16 ? rate : 1,
    at: Number.isFinite(at) && at > 0 ? at : Date.now(),
    assets: sanitizeAssets(input.assets)
  };
}

/* Turn the renderer's snapshot into the activity Discord expects. Timestamps
   are computed when the frame is actually sent: the renderer may have queued
   a seek or an episode change behind the rate limiter, and the timebar must
   still line up with the position at delivery. */
function buildActivity(presence, nowMs = Date.now()) {
  const p = sanitizePresence(presence);
  if (!p) return null;
  const activity = { type: p.type };
  if (p.details) activity.details = p.details;
  if (p.state) activity.state = p.state;
  if (p.assets) activity.assets = { ...p.assets };
  if (p.playing && p.duration > 1) {
    const elapsedSec = Math.max(0, (nowMs - p.at) / 1000) * p.rate;
    const position = Math.min(p.duration, Math.max(0, p.position + elapsedSec));
    const remaining = Math.max(0, (p.duration - position) / p.rate);
    if (remaining > 1) {
      activity.timestamps = {
        start: Math.floor(nowMs / 1000 - position / p.rate),
        end: Math.ceil(nowMs / 1000 + remaining)
      };
    }
  }
  activity.instance = false;
  return activity;
}

function defaultPipeNames() {
  const count = 10;
  if (process.platform === 'win32') {
    return Array.from({ length: count }, (_, i) => `\\\\.\\pipe\\discord-ipc-${i}`);
  }
  const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || '/tmp';
  return Array.from({ length: count }, (_, i) => path.join(base, `discord-ipc-${i}`));
}

function encodeFrame(opcode, payload) {
  const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  const head = Buffer.alloc(8);
  head.writeUInt32LE(opcode, 0);
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

class DiscordRpc {
  constructor(options = {}) {
    this.clientId = String(options.clientId || '').trim();
    this.disabled = options.disabled !== undefined ? !!options.disabled : !this.clientId;
    this.pipeNames = Array.isArray(options.pipeNames) && options.pipeNames.length
      ? options.pipeNames.slice()
      : defaultPipeNames();
    this.capacity = Math.max(1, Number(options.capacity) || 3);
    this.refillMs = Math.max(1, Number(options.refillMs) || 4000);
    this.retryMs = Math.max(1, Number(options.retryMs) || 15000);
    this.connectTimeoutMs = Math.max(1, Number(options.connectTimeoutMs) || 2500);
    this.log = typeof options.log === 'function' ? options.log : () => {};

    this.socket = null;
    this.ready = false;
    this.connecting = false;
    this.destroyed = false;
    this.fatal = false;
    this.generation = 0;

    this.desired = null;
    this.queued = false;
    this.buffer = Buffer.alloc(0);
    this.tokens = this.capacity;
    this.lastRefill = Date.now();
    this.sendTimer = null;
    this.retryTimer = null;
    this.connectSocket = null;
    this.connectTimer = null;
    this.blockedUntil = 0;
  }

  status() {
    return {
      enabled: !this.disabled && !!this.clientId,
      connected: !!(this.socket && this.ready && !this.socket.destroyed),
      connecting: !!this.connecting,
      hasActivity: !!this.desired,
      clientId: this.clientId
    };
  }

  setActivity(input) {
    if (this.disabled || this.destroyed) return false;
    const presence = sanitizePresence(input);
    if (!presence) {
      this.clearActivity();
      return false;
    }
    this.desired = presence;
    this.queued = true;
    if (this.fatal) return false;
    if (!this.socket && !this.connecting) {
      if (!this.retryTimer) this.connect();
      return true;
    }
    if (this.ready) this._scheduleSend();
    return true;
  }

  clearActivity() {
    if (this.disabled || this.destroyed) return false;
    this.desired = null;
    if (!this.socket || !this.ready) {
      /* No live READY session has seen an activity, so there is nothing to
         clear: stop pending connection attempts instead of reconnecting over
         and over after the player closed. */
      if (this.connecting) this._abortConnecting();
      this.queued = false;
      this._clearRetry();
      return true;
    }
    this.queued = true;
    this._scheduleSend();
    return true;
  }

  connect() {
    if (this.disabled || this.destroyed || this.fatal || this.socket || this.connecting) return;
    if (!this.clientId) {
      this.disabled = true;
      return;
    }
    this._clearRetry();
    this.connecting = true;
    this._tryPipe(0);
  }

  _tryPipe(index) {
    if (this.destroyed || this.fatal) {
      this.connecting = false;
      return;
    }
    if (index >= this.pipeNames.length) {
      this.connecting = false;
      this._scheduleRetry();
      return;
    }
    const pipe = this.pipeNames[index];
    const socket = net.connect(pipe);
    this.connectSocket = socket;
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      if (this.connectSocket === socket) this.connectSocket = null;
      socket.removeAllListeners();
      socket.destroy();
      this._tryPipe(index + 1);
    };
    this.connectTimer = setTimeout(fail, this.connectTimeoutMs);
    socket.once('error', fail);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      if (this.connectSocket === socket) this.connectSocket = null;
      socket.removeListener('error', fail);
      if (this.destroyed || this.fatal) {
        socket.destroy();
        this.connecting = false;
        return;
      }
      this._adoptSocket(socket);
    });
  }

  _abortConnecting() {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const socket = this.connectSocket;
    this.connectSocket = null;
    if (socket) {
      socket.removeAllListeners();
      try { socket.destroy(); } catch {}
    }
    this.connecting = false;
  }

  _adoptSocket(socket) {
    const gen = ++this.generation;
    this.socket = socket;
    this.connecting = false;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (gen !== this.generation) return;
      this._onData(chunk);
    });
    socket.on('error', () => {
      if (gen !== this.generation) return;
      this._loseSocket('ошибка соединения', this.retryMs);
    });
    socket.on('close', () => {
      if (gen !== this.generation) return;
      this._loseSocket('соединение закрыто', this.retryMs);
    });
    this._sendFrame(OP.HANDSHAKE, { v: 1, client_id: this.clientId });
  }

  _loseSocket(reason, delay, fatal = false) {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.connecting = false;
    this.blockedUntil = 0;
    this.generation += 1;
    clearTimeout(this.sendTimer);
    this.sendTimer = null;
    if (socket) {
      socket.removeAllListeners();
      try { socket.destroy(); } catch {}
    }
    if (fatal) {
      this.fatal = true;
      this._clearRetry();
      this.log(reason);
      return;
    }
    if (!this.destroyed && (this.desired || this.queued)) this._scheduleRetry(delay);
  }

  _scheduleRetry(delay) {
    if (this.destroyed || this.fatal || this.retryTimer) return;
    if (!this.desired && !this.queued) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.destroyed || this.fatal) return;
      if (!this.desired && !this.queued) return;
      this.connect();
    }, Math.max(1, delay || this.retryMs));
  }

  _clearRetry() {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const opcode = this.buffer.readUInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (length > MAX_FRAME_BYTES) {
        this._loseSocket('слишком большой кадр Discord', this.retryMs);
        return;
      }
      if (this.buffer.length < 8 + length) break;
      const body = this.buffer.subarray(8, 8 + length).toString('utf8');
      this.buffer = this.buffer.subarray(8 + length);
      this._onFrame(opcode, body);
      if (!this.socket) return;
    }
  }

  _onFrame(opcode, body) {
    let message = null;
    try { message = JSON.parse(body); } catch { return; }
    if (opcode === OP.PING) {
      this._sendFrame(OP.PONG, message);
      return;
    }
    if (opcode === OP.CLOSE) {
      const code = Number(message && message.code);
      const text = String((message && message.message) || 'Discord закрыл соединение');
      this._loseSocket(`Discord: ${code || '?'} ${text}`, code === 4000 ? this.retryMs : this.retryMs, code === 4000);
      return;
    }
    if (opcode !== OP.FRAME || !message) return;
    if (message.evt === 'READY') {
      this.ready = true;
      this.tokens = this.capacity;
      this.lastRefill = Date.now();
      this.blockedUntil = 0;
      if (this.desired || this.queued) {
        this.queued = true;
        this._scheduleSend();
      }
      return;
    }
    if (message.evt === 'ERROR') {
      const data = message.data || {};
      this.log(`Discord отклонил активность: ${data.code || '?'} ${data.message || ''}`.trim());
      /* Keep the latest snapshot and retry after a pause; a burst of seeks
         must not turn into a tight request loop. */
      this.queued = true;
      this.blockedUntil = Date.now() + 12000;
      if (this.ready) this._scheduleSend();
    }
  }

  _refill(now) {
    if (now <= this.lastRefill) return;
    const gained = (now - this.lastRefill) / this.refillMs;
    this.tokens = Math.min(this.capacity, this.tokens + gained);
    this.lastRefill = now;
  }

  _armSend(delay) {
    if (this.sendTimer) return;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      if (!this.ready || !this.socket || this.destroyed) return;
      this._scheduleSend();
    }, Math.max(1, delay));
  }

  _scheduleSend() {
    if (!this.ready || !this.socket || this.destroyed) return;
    if (!this.desired && !this.queued) return;
    if (this.sendTimer) return;
    const now = Date.now();
    if (now < this.blockedUntil) {
      this._armSend(this.blockedUntil - now);
      return;
    }
    this._refill(now);
    if (this.tokens >= 1) {
      this._flush(now);
      return;
    }
    this._armSend(Math.ceil((1 - this.tokens) * this.refillMs));
  }

  _flush(now) {
    const activity = this.desired ? buildActivity(this.desired, now) : null;
    const frame = {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity },
      nonce: crypto.randomUUID()
    };
    if (!this._sendFrame(OP.FRAME, frame)) return;
    this.tokens -= 1;
    this.queued = false;
    if (!this.desired) {
      /* The clear is on the wire; stay connected so the next title is instant. */
    }
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      this._loseSocket('не удалось записать кадр Discord', this.retryMs);
      return false;
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._clearRetry();
    this._abortConnecting();
    clearTimeout(this.sendTimer);
    this.sendTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.generation += 1;
    if (socket && !socket.destroyed) {
      socket.removeAllListeners();
      socket.on('error', () => {});
      try {
        const frame = {
          cmd: 'SET_ACTIVITY',
          args: { pid: process.pid, activity: null },
          nonce: crypto.randomUUID()
        };
        socket.write(encodeFrame(OP.FRAME, frame));
      } catch {}
      try { socket.end(); } catch {}
      /* Give the clear frame a moment to flush; the fallback timer must not
         keep the process alive on quit. */
      const drop = setTimeout(() => { try { socket.destroy(); } catch {} }, 200);
      if (drop.unref) drop.unref();
    }
  }
}

module.exports = {
  DiscordRpc,
  buildActivity,
  sanitizePresence,
  sanitizeAssets,
  clipText,
  encodeFrame,
  OP,
  MAX_TEXT_BYTES,
  MAX_ASSET_KEY
};
