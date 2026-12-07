'use strict';

/* Episode-credit portraits.

   The cast tab wants one thing per actor: a face that looks like the person
   *in the year the episode or film came out*. Getty event photos carry the
   shoot date inside their own IPTC/EXIF caption, so a candidate is only
   accepted after that date and the person's own surname have been read back
   from the downloaded file — a stock photo of two strangers is rejected even
   when its caption names the right year. IMDb's own gallery is the last
   resort, because its images are already attached to the person's id.

   Everything runs in the main process:
     - Bing Images finds Getty candidates (Getty's own site blocks scrapers),
     - the signed media.gettyimages.com JPEG is downloaded and its caption read,
     - the head is located and the photo is cropped to a 96 px square,
     - the result is cached as a data URL, so later opens are instant. */

const { nativeImage, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
/* A failed search is remembered for a few days so flipping through episodes
   does not repeat the same slow miss. */
const MISS_TTL = 3 * 24 * 60 * 60 * 1000;
const CACHE_MAX = 600;
const CANDIDATE_LIMIT = 12;
const IMAGE_LIMIT = 6 * 1024 * 1024;

let cacheFile = '';
let cache = Object.create(null);
let saveTimer = null;

/* --------------------------------------------------------------- helpers */

function now() {
  return Date.now();
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function ascii(buffer, from = 0, to = buffer.length) {
  let out = '';
  const end = Math.min(to, buffer.length);
  for (let i = from; i < end; i += 8192) {
    out += String.fromCharCode.apply(null, buffer.subarray(i, Math.min(end, i + 8192)));
  }
  return out;
}

function fetchBuffer(url, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return net
    .fetch(url, {
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'en-US,en;q=0.9',
        Accept: 'image/avif,image/webp,image/jpeg,image/png,*/*;q=0.8'
      },
      signal: controller.signal
    })
    .then(async (response) => {
      if (!response.ok) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      return buffer.length && buffer.length <= IMAGE_LIMIT ? buffer : null;
    })
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

function fetchText(url, timeout = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return net
    .fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
      signal: controller.signal
    })
    .then((response) => (response.ok ? response.text() : ''))
    .catch(() => '')
    .finally(() => clearTimeout(timer));
}

/* --------------------------------------------------------------- headline */

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';

/* Getty writes "LOS ANGELES, CA - OCTOBER 25: ... on October 25, 2009 in Los
   Angeles". The month/day/year form is the shoot date; the copyright year is
   only a fallback because stock photos can be ingested years later. */
function captionText(buffer) {
  return ascii(buffer, 0, Math.min(buffer.length, 320 * 1024));
}

function yearFromCaption(text) {
  let match = text.match(new RegExp('(?:' + MONTHS + ')\\s+\\d{1,2},\\s*((?:19|20)\\d{2})', 'i'));
  if (match) return Number(match[1]);
  match = text.match(new RegExp('(?:' + MONTHS + ')\\s+\\d{1,2}\\s+((?:19|20)\\d{2})', 'i'));
  if (match) return Number(match[1]);
  match = text.match(/\(((?:19|20)\d{2})\)/) || text.match(/\bin\s+((?:19|20)\d{2})\b/i);
  return match ? Number(match[1]) : 0;
}

/* The year alone is not enough: a Getty search for «Halbert Hernandez 2014»
   can return a photo of two unrelated people shot that same year, and the
   surname alone also matches a different Hernandez. IPTC captions name the
   sitter in full, so every distinctive word of the person's name must appear
   there before the frame is accepted. */
function fold(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function captionNamesPerson(text, person) {
  const words = fold(person).split(/[^\p{L}]+/u).filter((word) => word.length > 1);
  if (!words.length) return false;
  const wanted = words.filter((word) => word.length >= 3);
  const check = wanted.length ? wanted : words;
  const haystack = fold(text);
  return check.every((word) => haystack.includes(word));
}

/* ------------------------------------------------------------- head crop */

/* Skin heuristics alone confuse a beige dress or a hair lock with a face, so
   every photo goes through pico's face cascade first (a 240 KB model bundled
   in assets/pico). It is a frontal-face detector, which is exactly what a
   portrait needs; the skin/edge path below stays as the fallback for very
   large close-ups the cascade skips. */
let picoModel = null;
let picoLoaded = false;

function loadPico() {
  if (picoLoaded) return picoModel;
  picoLoaded = true;
  try {
    const vm = require('node:vm');
    const source = fs.readFileSync(path.join(__dirname, 'assets', 'pico', 'pico.js'), 'utf8');
    const sandbox = { pico: {} };
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'pico.js' });
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'assets', 'pico', 'facefinder')));
    picoModel = { pico: sandbox.pico, cascade: sandbox.pico.unpack_cascade(bytes) };
  } catch {
    picoModel = null;
  }
  return picoModel;
}

function picoFace(gray, W, H) {
  const model = loadPico();
  if (!model) return null;
  const image = { pixels: gray, nrows: H, ncols: W, ldim: W };
  const detections = model.pico.run_cascade(image, model.cascade, {
    shiftfactor: 0.1,
    minsize: Math.max(20, Math.min(W, H) * 0.05),
    maxsize: Math.min(W, H),
    scalefactor: 1.15
  });
  const clusters = model.pico.cluster_detections(detections, 0.2)
    .filter((face) => {
      const [row, , scale, quality] = face;
      return quality >= 4 && scale >= Math.min(W, H) * 0.04 && row < H * 0.7;
    })
    .sort((a, b) => b[3] - a[3]);
  const best = clusters[0];
  if (!best) return null;
  const [row, col, scale] = best;
  return { x: Math.round(col - scale / 2), y: Math.round(row - scale / 2), w: Math.round(scale), h: Math.round(scale) };
}

function skin(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (r < 70 || g < 30 || b < 15) return false;
  if (max - min < 12) return false;
  if (!(r > g && r > b)) return false;
  if (r - g < 10) return false;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return cb >= 72 && cb <= 133 && cr >= 128 && cr <= 180;
}

/* Find the most face-like skin/edge cluster in the upper half. The edge
   weight keeps a skin-toned wall from swallowing the face. */
function findHead(image) {
  const small = image.resize({ width: 320, quality: 'good' });
  const size = small.getSize();
  const W = size.width;
  const H = size.height;
  const bitmap = small.toBitmap();
  const gray = new Float32Array(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    gray[i] = 0.299 * bitmap[p + 2] + 0.587 * bitmap[p + 1] + 0.114 * bitmap[p];
  }
  const detected = picoFace(gray, W, H);
  if (detected) {
    return {
      small,
      W,
      H,
      face: detected,
      head: detected,
      density: skinDensity(bitmap, W, H),
      engine: 'pico'
    };
  }
  const edges = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx =
        -gray[i - W - 1] - 2 * gray[i - 1] - gray[i + W - 1] +
        gray[i - W + 1] + 2 * gray[i + 1] + gray[i + W + 1];
      const gy =
        -gray[i - W - 1] - 2 * gray[i - W] - gray[i - W + 1] +
        gray[i + W - 1] + 2 * gray[i + W] + gray[i + W + 1];
      edges[i] = Math.abs(gx) + Math.abs(gy);
    }
  }
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < Math.floor(H * 0.58); y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const p = i * 4;
      if (edges[i] < 22) continue;
      if (!skin(bitmap[p + 2], bitmap[p + 1], bitmap[p])) continue;
      mask[i] = 1;
    }
  }
  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  const comps = [];
  for (let sy = 0; sy < H; sy++) {
    for (let sx = 0; sx < W; sx++) {
      const start = sy * W + sx;
      if (!mask[start] || seen[start]) continue;
      let top = 0;
      stack[top++] = start;
      seen[start] = 1;
      let minX = sx;
      let maxX = sx;
      let minY = sy;
      let maxY = sy;
      let score = 0;
      while (top) {
        const p = stack[--top];
        const px = p % W;
        const py = (p / W) | 0;
        score += Math.min(80, edges[p]);
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
        for (const q of [p - 1, p + 1, p - W, p + W]) {
          if (q < 0 || q >= W * H) continue;
          if (Math.abs((q % W) - px) > 1) continue;
          if (!mask[q] || seen[q]) continue;
          seen[q] = 1;
          stack[top++] = q;
        }
      }
      comps.push({
        x: minX,
        y: minY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        score
      });
    }
  }
  comps.sort((a, b) => b.score - a.score);
  const comp = comps.find((c) => {
    const ratio = c.w / c.h;
    /* A tiny box glued to the top edge is hair or a forehead sliver, not a
       face. Without this guard a close-up gets cropped to "half a head". */
    if (c.y < H * 0.05 && c.h < H * 0.16) return false;
    return c.w >= W * 0.05 && c.w <= W * 0.65 && c.h >= H * 0.04 &&
      ratio > 0.35 && ratio < 2.2 && c.y < H * 0.45;
  });
  /* The skin cluster is not always just a face: a beige dress or a bare arm
     can merge with it and turn the box into the whole torso. The head is the
     narrow band at the very top of that cluster, so measure its width there. */
  let head = null;
  if (comp) {
    /* A box that is not much taller than it is wide is already just the
       head; a tall box has merged with the chest and needs the top band. */
    if (comp.h <= comp.w * 1.6) {
      head = { x: comp.x, y: comp.y, w: comp.w, h: comp.h };
    } else {
      const bandH = Math.max(5, Math.round(comp.h * 0.22));
      let minX = W;
      let maxX = -1;
      let touches = 0;
      for (let y = comp.y; y < Math.min(H, comp.y + bandH); y++) {
        for (let x = comp.x; x < comp.x + comp.w; x++) {
          if (!mask[y * W + x]) continue;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          touches++;
        }
      }
      if (touches) {
        const width = clamp(maxX - minX + 1, W * 0.04, comp.w);
        head = {
          x: Math.round((minX + maxX) / 2 - width / 2),
          y: comp.y,
          w: width,
          h: Math.min(comp.h, width * 1.45)
        };
      }
    }
  }
  let skinTop = 0;
  let totalTop = 0;
  for (let y = 0; y < H * 0.3; y++) {
    for (let x = 0; x < W; x++, totalTop++) {
      const p = (y * W + x) * 4;
      if (skin(bitmap[p + 2], bitmap[p + 1], bitmap[p])) skinTop++;
    }
  }
  return {
    small,
    W,
    H,
    face: comp || null,
    head,
    density: totalTop ? skinTop / totalTop : 0,
    engine: comp ? 'skin' : 'none'
  };
}

function skinDensity(bitmap, W, H) {
  let skinTop = 0;
  let totalTop = 0;
  for (let y = 0; y < H * 0.3; y++) {
    for (let x = 0; x < W; x++, totalTop++) {
      const p = (y * W + x) * 4;
      if (skin(bitmap[p + 2], bitmap[p + 1], bitmap[p])) skinTop++;
    }
  }
  return totalTop ? skinTop / totalTop : 0;
}

function cropRect(analysis) {
  const { W, H, head, density } = analysis;
  const minDim = Math.min(W, H);
  let side;
  let cx;
  let cy;
  if (head) {
    cx = head.x + head.w / 2;
    /* Framing puts the head in the upper part of the square and keeps a
       little room below the chin for the shoulders. */
    side = Math.max(head.w * 2.6, head.h * 2.0);
    const closeUp = head.w >= W * 0.3 || density > 0.5;
    if (closeUp) side = Math.max(side, minDim * 0.62);
    /* Zooming into a full-length photo must stay above a head-sized crop. */
    side = clamp(side, minDim * 0.18, minDim);
    /* The face centre sits ~62% down the square: hair on top, shoulders
       under the chin. */
    cy = head.y + head.h / 2 - side * 0.12;
  } else {
    /* No reliable head: a centred top crop is the safest framing. A dense
       skin top usually means a close-up, which needs less zoom-out. */
    side = clamp(minDim * (density > 0.18 ? 1 : 0.45), minDim * 0.18, minDim);
    cx = W / 2;
    cy = side / 2 + H * 0.04;
  }
  const x = clamp(cx - side / 2, 0, W - side);
  const y = clamp(cy - side / 2, 0, H - side);
  return { x, y, side };
}

function portraitFromBuffer(buffer) {
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) return null;
  const analysis = findHead(image);
  const rect = cropRect(analysis);
  const pad = 2;
  const x = Math.round(clamp(rect.x + pad, 0, analysis.W - rect.side));
  const y = Math.round(clamp(rect.y + pad, 0, analysis.H - rect.side));
  const size = Math.round(clamp(rect.side - pad * 2, 8, Math.min(analysis.W, analysis.H)));
  const cropped = analysis.small
    .crop({ x, y, width: size, height: size })
    .resize({ width: 96, height: 96, quality: 'best' });
  const jpeg = cropped.toJPEG(82);
  if (!jpeg || !jpeg.length) return null;
  return 'data:image/jpeg;base64,' + jpeg.toString('base64');
}

/* ------------------------------------------------------------ Getty pool */

function bingUrl(query, first) {
  return (
    'https://www.bing.com/images/async?q=' + encodeURIComponent(query) +
    '&first=' + first + '&count=35&relp=35&datsrc=I&layout=RowBased&mmasync=1'
  );
}

async function bingCandidates(query, match) {
  const out = [];
  const seen = new Set();
  /* One screenful is enough: relevance collapses after the first dozen, and a
     second page doubles the wait for every actor. */
  for (const first of [1]) {
    const html = await fetchText(bingUrl(query, first));
    if (!html) continue;
    for (const item of html.matchAll(/m="(\{.*?\})"/g)) {
      let data;
      try {
        data = JSON.parse(item[1].replace(/&quot;/g, '"'));
      } catch {
        continue;
      }
      const url = String(data.murl || '').replace(/&amp;/g, '&');
      if (!match(url)) continue;
      const id =
        (url.match(/\/id\/(\d+)\//) || [])[1] ||
        (url.match(/picture-id(\d+)/) || [])[1] ||
        url;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ url, id, title: String(data.t || ''), page: String(data.purl || '') });
      if (out.length >= CANDIDATE_LIMIT) return out;
    }
  }
  return out;
}

function yearOfSlug(url) {
  const match = String(url).match(/(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/);
  return match ? Number(match[1]) : 0;
}

async function gettyPortrait(name, targetYear) {
  const candidates = await bingCandidates('"' + name + '" ' + (targetYear || '') + ' gettyimages', (url) =>
    /media\.gettyimages\.com/.test(url) && /\/id\/\d+\//.test(url)
  );
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const da = yearOfSlug(a.url) ? Math.abs(yearOfSlug(a.url) - targetYear) : 99;
    const db = yearOfSlug(b.url) ? Math.abs(yearOfSlug(b.url) - targetYear) : 99;
    return da - db;
  });
  /* Only a photo whose own caption names both the target year and the person
     is accepted: the point of the Getty step is this person as they looked
     that year, not any available portrait. */
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = candidates.slice(i, i + 4);
    const results = await Promise.all(
      batch.map(async (candidate) => {
        const buffer = await fetchBuffer(candidate.url, 5000);
        if (!buffer) return null;
        const text = captionText(buffer);
        const year = yearFromCaption(text);
        if (!year || (targetYear && year !== targetYear)) return null;
        if (!captionNamesPerson(text, name)) return null;
        return { buffer, year };
      })
    );
    const hit = results.find(Boolean);
    if (hit) {
      const photo = portraitFromBuffer(hit.buffer);
      return photo ? { photo, source: 'getty', year: hit.year } : null;
    }
    /* Relevance drops sharply after the first screenful; stop once a dozen
       captions have been rejected. */
    if (i >= 8) break;
  }
  return null;
}

/* ------------------------------------------------------------------- IMDb */

function imdbQuery(query) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  return net
    .fetch('https://api.graphql.imdb.com/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-imdb-client-name': 'imdb-web-next',
        'x-imdb-user-country': 'US',
        'x-imdb-user-language': 'en-US',
        'User-Agent': UA
      },
      body: JSON.stringify({ query }),
      signal: controller.signal
    })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

/* IMDb gallery captions read "Name in Title (2014)" or "Name at an event for
   Title (2014)". Matching that year gives a verified photo even when Getty
   has nothing from that year. */
function captionYearFromText(text) {
  const source = String(text || '');
  const match = source.match(/\(((?:19|20)\d{2})\)/) || source.match(/\bin\s+((?:19|20)\d{2})\b/i);
  return match ? Number(match[1]) : 0;
}

async function imdbPortrait(imdbId, targetYear) {
  const id = String(imdbId || '').trim();
  if (!id || !/^nm\d+$/.test(id) || !targetYear) return null;
  const data = await imdbQuery(
    'query { name(id: ' + JSON.stringify(id) + ') { images(first: 60) ' +
    '{ edges { node { url width height caption { plainText } } } } } }'
  );
  const conn = data && data.data && data.data.name && data.data.name.images;
  const edges = (conn && conn.edges) || [];
  const exact = [];
  const loose = [];
  for (const edge of edges) {
    const node = edge && edge.node;
    if (!node || !node.url) continue;
    const width = Number(node.width) || 0;
    const height = Number(node.height) || 0;
    /* A portrait frame only: a wide still says nothing about the face. */
    if (width && height && height < width * 0.9) continue;
    const year = captionYearFromText(node.caption && node.caption.plainText);
    if (year === targetYear) exact.push(node);
    else loose.push({ node, year, diff: year ? Math.abs(year - targetYear) : 999 });
    if (exact.length >= 4) break;
  }
  /* Without a same-year photo, the closest-dated portrait is still the right
     person; only when IMDb has no portraits at all does the row stay
     initialled. */
  loose.sort((a, b) => a.diff - b.diff);
  const order = exact.concat(loose.map((entry) => entry.node)).slice(0, 6);
  for (const node of order) {
    const buffer = await fetchBuffer(node.url);
    if (!buffer) continue;
    const photo = portraitFromBuffer(buffer);
    if (photo) {
      const year = captionYearFromText(node.caption && node.caption.plainText);
      return { photo, source: 'imdb', year };
    }
  }
  return null;
}

/* ----------------------------------------------------------------- cache */

function fresh(entry) {
  if (!entry) return false;
  const age = now() - Number(entry.at || 0);
  return age < (entry.photo ? CACHE_TTL : MISS_TTL);
}

function init(userData) {
  cacheFile = path.join(userData, 'cast-portraits.json');
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const items = raw && raw.items ? raw.items : {};
    for (const key of Object.keys(items)) {
      if (fresh(items[key])) cache[key] = items[key];
    }
  } catch {
    /* first run */
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 1500);
  if (saveTimer.unref) saveTimer.unref();
}

function saveNow() {
  try {
    const entries = Object.entries(cache)
      .filter(([, entry]) => fresh(entry))
      .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
      .slice(0, CACHE_MAX);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = cacheFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, items: Object.fromEntries(entries) }), 'utf8');
    fs.renameSync(tmp, cacheFile);
    cache = Object.fromEntries(entries);
  } catch {
    /* a full disk must not break portraits */
  }
}

/* One lookup at a time per actor keeps Bing happy while the cast tab fills. */
const pending = new Map();

async function portraitFor(request) {
  const name = String(request.name || '').trim();
  const english = String(request.en || '').trim() || name;
  const year = clamp(Number(request.year) || 0, 0, 2100);
  if (!name || !english) return null;
  const key = String(request.imdbId || english) + '|' + year;
  const hit = cache[key];
  if (fresh(hit)) return hit.photo ? hit : null;
  if (pending.has(key)) return pending.get(key);
  const task = (async () => {
    let result = null;
    try {
      result = await gettyPortrait(english, year);
    } catch {
      result = null;
    }
    if (!result) {
      try {
        result = await imdbPortrait(String(request.imdbId || ''), year);
      } catch {
        result = null;
      }
    }
    if (!result) {
      /* Remember the miss so the next episode does not pay for it again. */
      cache[key] = { miss: true, at: now() };
      scheduleSave();
      return null;
    }
    const entry = { ...result, at: now() };
    cache[key] = entry;
    scheduleSave();
    return entry;
  })().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

module.exports = { init, portraitFor };

/* Cropping is heuristic, so the smoke/probe scripts can inspect the frame it
   chose for a given file without duplicating the detector. */
module.exports.debug = { findHead, cropRect, portraitFromBuffer };
