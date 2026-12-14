'use strict';

/* Main-process handle for the same `core.wasm` the renderer loads.
 *
 * The renderer instantiates the module from `src/core-wasm.js` (base64, no
 * `fetch`); the main process reads `src/core.wasm` straight off disk, which
 * works inside an asar archive too. Both speak the same JSON protocol:
 *
 *   { op: "<name>", payload: <anything> } -> { ok, data | error }
 *
 * Pixel work (portrait head detection) does not go through JSON: the caller
 * copies the bitmap into the wasm heap with `nitrate_alloc` and passes the
 * pointer, so a 320×400 BGRA frame costs one memcpy instead of half a million
 * JSON numbers.
 */

const fs = require('node:fs');
const path = require('node:path');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let wasmModule = null;
let memory = null;

function boot() {
  if (wasmModule) return wasmModule;
  const file = path.join(__dirname, 'core.wasm');
  const bytes = fs.readFileSync(file);
  wasmModule = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  memory = wasmModule.exports.memory;
  return wasmModule;
}

function call(op, payload) {
  const { exports } = boot();
  const request = encoder.encode(JSON.stringify({ op, payload: payload === undefined ? null : payload }));
  const inPtr = exports.nitrate_alloc(request.length);
  if (!inPtr) throw new Error(`core: out of memory in ${op}`);
  new Uint8Array(memory.buffer, inPtr, request.length).set(request);

  let packed;
  try {
    packed = BigInt(exports.nitrate_call(inPtr, request.length));
  } finally {
    exports.nitrate_free(inPtr, request.length);
  }

  const outPtr = Number(packed >> 32n);
  const outLen = Number(packed & 0xffffffffn);
  if (!outPtr || outLen === 0) throw new Error(`core: empty answer from ${op}`);

  let text;
  try {
    text = decoder.decode(new Uint8Array(memory.buffer, outPtr, outLen));
  } finally {
    exports.nitrate_free(outPtr, outLen);
  }

  const answer = JSON.parse(text);
  if (!answer || answer.ok !== true) {
    throw new Error(`core: ${op} failed: ${(answer && answer.error) || 'unknown error'}`);
  }
  return answer.data;
}

/* Copy a BGRA bitmap into the wasm heap, run `op`, release the copy. */
function callPixels(op, bitmap, width, height, extra) {
  const { exports } = boot();
  const length = width * height * 4;
  if (!length || bitmap.length < length) throw new Error(`core: short bitmap for ${op}`);
  const ptr = exports.nitrate_alloc(length);
  if (!ptr) throw new Error(`core: out of memory in ${op}`);
  try {
    new Uint8Array(memory.buffer, ptr, length).set(bitmap.subarray(0, length));
    return call(op, { ...extra, ptr, len: length, w: width, h: height });
  } finally {
    exports.nitrate_free(ptr, length);
  }
}

module.exports = {
  call,
  abi: () => boot().exports.nitrate_abi(),
  findHead: (bitmap, width, height, pico) => callPixels('find_head_raw', bitmap, width, height, { pico: pico || null }),
  skinDensity: (bitmap, width, height) => callPixels('skin_density_raw', bitmap, width, height, {}),
  cropRect: (analysis) => call('crop_rect', {
    width: analysis.W,
    height: analysis.H,
    head: analysis.head || null,
    density: analysis.density || 0
  }),
  yearFromCaption: (text) => call('year_from_caption', String(text || '')),
  captionYearFromText: (text) => call('caption_year_from_text', String(text || '')),
  yearOfSlug: (url) => call('year_of_slug', String(url || '')),
  fold: (text) => call('fold', String(text || '')),
  captionNamesPerson: (text, person) => call('caption_names_person', { text: String(text || ''), person: String(person || '') })
};
