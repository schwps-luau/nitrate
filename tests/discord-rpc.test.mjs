/* Protocol-level checks for the Discord Rich Presence client.
   Uses a throwaway local IPC pipe instead of the real Discord client:
   handshake, SET_ACTIVITY payloads, timestamp maths, rate limiting,
   reconnect and the clear frame. Run: node tests/discord-rpc.test.mjs */

import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { DiscordRpc, buildActivity, sanitizePresence, clipText, encodeFrame, OP, MAX_TEXT_BYTES } = require(path.join(ROOT, 'discord-rpc.js'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error('timeout waiting for condition');
}

function parseFrames(socket, onFrame) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const opcode = buffer.readUInt32LE(0);
      const length = buffer.readUInt32LE(4);
      if (buffer.length < 8 + length) break;
      const body = buffer.subarray(8, 8 + length).toString('utf8');
      buffer = buffer.subarray(8 + length);
      let message = null;
      try { message = JSON.parse(body); } catch {}
      onFrame({ opcode, message });
    }
  });
}

await check('timestamps follow position, playback rate and pause state', async () => {
  const now = 1_800_000_000_000;
  const elapsed = 10_000;
  const playing = buildActivity({
    details: 'Менталист',
    state: 'Сезон 5 · Серия 3 · Red Dawn',
    playing: true,
    position: 120,
    duration: 600,
    rate: 1.5,
    at: now - elapsed
  }, now);
  assert.equal(playing.details, 'Менталист');
  assert.equal(playing.state, 'Сезон 5 · Серия 3 · Red Dawn');
  assert.equal(playing.instance, false);
  assert.ok(playing.timestamps, 'playing needs timestamps');
  const mediaPosition = 120 + (elapsed / 1000) * 1.5;
  const mediaRemaining = 600 - mediaPosition;
  const startSec = now / 1000 - mediaPosition / 1.5;
  const endSec = now / 1000 + mediaRemaining / 1.5;
  assert.ok(Math.abs(playing.timestamps.start - startSec) <= 1, 'start matches seek position');
  assert.ok(Math.abs(playing.timestamps.end - endSec) <= 1, 'end matches remaining time');
  assert.ok(Math.abs((playing.timestamps.end - playing.timestamps.start) - 600 / 1.5) <= 2, 'bar duration follows rate');

  const paused = buildActivity({
    details: 'Менталист',
    state: 'Сезон 5 · Серия 3',
    playing: false,
    position: 120,
    duration: 600,
    rate: 1,
    at: now
  }, now);
  assert.equal(paused.timestamps, undefined, 'paused activity has no running bar');
});

await check('activity type and cover assets survive sanitization', async () => {
  const now = 1_800_000_000_000;
  const presence = sanitizePresence({
    type: 3,
    details: 'Dexter: Resurrection',
    state: 'Season 2 · Episode 2 · Fallen',
    playing: true,
    position: 100,
    duration: 3000,
    rate: 1,
    at: now,
    assets: {
      large_image: 'dexter_resurrection',
      large_text: 'Dexter: Resurrection',
      small_image: 'nitrate',
      small_text: 'Nitrate'
    }
  });
  assert.equal(presence.type, 3);
  assert.equal(presence.assets.large_image, 'dexter_resurrection');
  assert.equal(presence.assets.small_image, 'nitrate');

  const activity = buildActivity({
    type: 3,
    details: 'Dexter: Resurrection',
    state: 'Season 2 · Episode 2 · Fallen',
    playing: false,
    at: now,
    assets: {
      large_image: 'dexter_resurrection',
      large_text: 'Dexter: Resurrection',
      small_image: 'nitrate',
      small_text: 'Nitrate'
    }
  }, now);
  assert.equal(activity.type, 3);
  assert.equal(activity.details, 'Dexter: Resurrection');
  assert.equal(activity.assets.large_image, 'dexter_resurrection');
  assert.equal(activity.assets.small_text, 'Nitrate');
  assert.equal(activity.timestamps, undefined, 'paused activity has no timestamps');

  /* Unknown activity types fall back to Playing, orphaned hover text and
     empty asset images are dropped, and overlong text is clipped. */
  const sanitized = sanitizePresence({
    type: 99,
    details: 'A title',
    assets: {
      large_text: 'no image',
      small_image: 'nitrate',
      small_text: 'Очень длинное описание '.repeat(20)
    }
  });
  assert.equal(sanitized.type, 0);
  assert.equal(sanitized.assets.large_image, undefined);
  assert.equal(sanitized.assets.large_text, undefined);
  assert.equal(sanitized.assets.small_image, 'nitrate');
  assert.ok(Buffer.byteLength(sanitized.assets.small_text, 'utf8') <= MAX_TEXT_BYTES);
  assert.equal(sanitizePresence({ details: '', type: 3 }), null);
});

await check('long Cyrillic text is clipped by UTF-8 bytes', async () => {
  const long = 'Очень длинное название '.repeat(12);
  const clipped = clipText(long);
  assert.ok(Buffer.byteLength(clipped, 'utf8') <= MAX_TEXT_BYTES, 'clipped within Discord limit');
  assert.ok(clipped.endsWith('…'), 'ellipsis marks the cut');
  assert.equal(clipText('  a   b  '), 'a b');
});

await check('ipc handshake, activity updates, throttling, reconnect and clear', async () => {
  const pipe = `\\\\.\\pipe\\nitrate-rpc-test-${process.pid}-${Date.now()}`;
  const frames = [];
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    parseFrames(socket, ({ opcode, message }) => {
      frames.push({ opcode, message });
      if (opcode === OP.HANDSHAKE) {
        socket.write(encodeFrame(OP.FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 }, nonce: null }));
      } else if (opcode === OP.FRAME && message && message.cmd === 'SET_ACTIVITY') {
        socket.write(encodeFrame(OP.FRAME, { cmd: 'SET_ACTIVITY', evt: null, data: message.args && message.args.activity, nonce: message.nonce }));
      } else if (opcode === OP.PING) {
        socket.write(encodeFrame(OP.PONG, message));
      }
    });
  });
  await new Promise((resolve) => server.listen(pipe, resolve));

  const sets = () => frames.filter((f) => f.opcode === OP.FRAME && f.message && f.message.cmd === 'SET_ACTIVITY');
  const rpc = new DiscordRpc({
    clientId: '1583685278889934963',
    pipeNames: [pipe],
    capacity: 2,
    refillMs: 120,
    retryMs: 80,
    connectTimeoutMs: 500
  });

  try {
    rpc.setActivity({ details: 'Менталист', state: 'Сезон 5 · Серия 1', playing: true, position: 10, duration: 100, rate: 1, at: Date.now() });
    await waitFor(() => sets().length >= 1);
    const handshake = frames.find((f) => f.opcode === OP.HANDSHAKE);
    assert.equal(handshake.message.client_id, '1583685278889934963');
    assert.equal(handshake.message.v, 1);
    const first = sets()[0].message.args.activity;
    assert.equal(first.details, 'Менталист');
    assert.equal(first.state, 'Сезон 5 · Серия 1');
    assert.ok(first.timestamps, 'first activity carries timestamps');

    /* A burst of seeks must not turn into one IPC frame per event; the last
       snapshot wins once the bucket refills. */
    for (let i = 0; i < 10; i += 1) {
      rpc.setActivity({ details: 'Менталист', state: 'Сезон 5 · Серия ' + (i + 2), playing: true, position: 20 + i, duration: 100, rate: 1, at: Date.now() });
    }
    await waitFor(() => {
      const last = sets().at(-1);
      return last && last.message.args.activity && last.message.args.activity.state === 'Сезон 5 · Серия 11';
    }, 3000);
    assert.ok(sets().length <= 7, `burst was coalesced (sent ${sets().length} updates)`);

    rpc.clearActivity();
    await waitFor(() => {
      const last = sets().at(-1);
      return last && last.message.args.activity === null;
    });

    /* Losing Discord (crash, restart, update) must reconnect while playing. */
    rpc.setActivity({ details: 'Менталист', state: 'Сезон 5 · Серия 2', playing: false, position: 30, duration: 100, rate: 1, at: Date.now() });
    await waitFor(() => rpc.status().connected);
    for (const socket of sockets) socket.destroy();
    await waitFor(() => connections >= 2 && rpc.status().connected, 3000);
    rpc.clearActivity();
    await waitFor(() => {
      const last = sets().at(-1);
      return last && last.message.args.activity === null;
    });
  } finally {
    rpc.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

await check('closing the player during a pending connect stops reconnecting', async () => {
  const pipe = `\\\\.\\pipe\\nitrate-rpc-missing-${process.pid}-${Date.now()}`;
  const rpc = new DiscordRpc({
    clientId: '1583685278889934963',
    pipeNames: [pipe],
    retryMs: 40,
    connectTimeoutMs: 200
  });
  try {
    rpc.setActivity({ details: 'Тест', state: 'Проверка', playing: true, position: 1, duration: 100, rate: 1, at: Date.now() });
    rpc.clearActivity();
    await sleep(180);
    assert.equal(rpc.status().connected, false);
    assert.equal(rpc.status().hasActivity, false);
    assert.equal(rpc.connecting, false);
    assert.equal(rpc.retryTimer, null, 'no retry after clear before READY');
    assert.equal(rpc.connectSocket, null, 'pending connecting socket was aborted');
  } finally {
    rpc.destroy();
  }
});

await check('destroy during connect leaves no live client', async () => {
  const pipe = `\\\\.\\pipe\\nitrate-rpc-destroy-${process.pid}-${Date.now()}`;
  const rpc = new DiscordRpc({
    clientId: '1583685278889934963',
    pipeNames: [pipe],
    retryMs: 40,
    connectTimeoutMs: 200
  });
  rpc.setActivity({ details: 'Тест', state: 'Проверка', playing: true, position: 1, duration: 100, rate: 1, at: Date.now() });
  rpc.destroy();
  await sleep(120);
  assert.equal(rpc.status().connected, false);
  assert.equal(rpc.connecting, false);
  assert.equal(rpc.retryTimer, null);
  assert.equal(rpc.connectSocket, null);
  assert.equal(rpc.setActivity({ details: 'Тест', state: 'Ещё раз', playing: false }), false);
});

await check('an invalid application id stops reconnecting instead of looping', async () => {
  const pipe = `\\\\.\\pipe\\nitrate-rpc-bad-${process.pid}-${Date.now()}`;
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    parseFrames(socket, ({ opcode }) => {
      if (opcode === OP.HANDSHAKE) socket.write(encodeFrame(OP.CLOSE, { code: 4000, message: 'Invalid Client ID' }));
    });
  });
  await new Promise((resolve) => server.listen(pipe, resolve));
  const rpc = new DiscordRpc({ clientId: '1', pipeNames: [pipe], retryMs: 50, connectTimeoutMs: 300 });
  try {
    rpc.setActivity({ details: 'Тест', state: 'Проверка', playing: false });
    await waitFor(() => rpc.fatal === true);
    await sleep(150);
    assert.equal(rpc.fatal, true, 'fatal error is sticky');
    assert.equal(rpc.setActivity({ details: 'Тест', state: 'Ещё раз', playing: false }), false);
  } finally {
    rpc.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

console.log(`\nDiscord RPC: ${passed}/${passed} passed`);
process.exit(0);
