'use strict';

/* Zona source client for the main process.
 *
 * Everything goes through the main process for the same reason Lift does:
 * the renderer CSP/CORS never sees these hosts and the bearer token stays out
 * of the page. The module itself has no Electron dependency so the payload
 * builders and response mappers can be unit-tested with plain Node.
 */

const crypto = require('node:crypto');

const SYNC_BASE = 'https://sync.zonasearch.com';
/* Zona's HostsConfig only lists apirn1/apiwn1 as API mirrors; apir0/apiw0
   are update hosts and answer every API route with 404. Falling back to them
   turned a transient primary error into a misleading 404. */
const API_BASES = [
  'https://apirn1.mzona.net',
  'https://apiwn1.mzona.net'
];
const STREAM_HOSTS = [
  'https://vsr01.zonasearch.com',
  'https://vsw01.zonasearch.com'
];
const IMAGE_HOSTS = ['https://imgr1.imgzona.video', 'https://imgw1.imgzona.video'];
const ZONA_UA = 'Zona/3.0.82 (Android)';
const ZONA_APP_VER = '3.0.82';
const EXTRACTORS = ['filmix720p', 'kinovibe', 'filmix', 'flixcdn'];
const QUALITY_WORDS = { 4: '4K', 3: '1080p', 2: '720p', 1: '480p' };

/* --------------------------------------------------------------- payloads */

function cleanText(value) {
  return String(value == null ? '' : value).trim();
}

/* The sync API parses guid as a Java UUID (see AppInfo.deviceId); a bare
   32-char hex id makes login fail server-side with internalServerError.
   Old 0.5.x state stored 32 hex chars, so insert dashes deterministically. */
function normalizeGuid(value) {
  const hex = cleanText(value).toLowerCase().replace(/^\{|\}$/g, '').replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(hex)) return '';
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

function buildClientInfo(guid) {
  return { locale: 'ru', guid: normalizeGuid(guid) || crypto.randomUUID(), appVer: ZONA_APP_VER };
}

function buildLoginBody(email, password, guid) {
  return {
    clientInfo: buildClientInfo(guid),
    loginParams: { email: cleanText(email).toLowerCase(), password: String(password == null ? '' : password) }
  };
}

function buildLoadUserBody(token, guid) {
  return { clientInfo: buildClientInfo(guid), accessToken: cleanText(token) };
}

function withParams(base, path, params) {
  const root = String(base || '').replace(/\/+$/, '');
  const route = path.startsWith('/') ? path : '/' + path;
  return root + route + '?params=' + encodeURIComponent(JSON.stringify(params == null ? {} : params));
}

function buildSearchParams(query, limit, offset) {
  return {
    query: String(query == null ? '' : query),
    pageParams: { limit: clampInt(limit, 1, 50, 30), offset: clampInt(offset, 0, 100000, 0) }
  };
}

function buildPageParams(limit, offset) {
  return { page: { limit: clampInt(limit, 1, 50, 30), offset: clampInt(offset, 0, 100000, 0) }, filter: {} };
}

function buildTitleParams(id, occupancy) {
  const occ = ['Full', 'Lite', 'Stub'].includes(occupancy) ? occupancy : 'Full';
  return { id: String(id == null ? '' : id), occupancy: occ };
}

function buildEpisodesParams(id) {
  return { entityId: String(id == null ? '' : id) };
}

function cleanEpisodeKey(season, episode) {
  const s = Number(season);
  const e = Number(episode);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= 0) return '';
  return 'S' + String(Math.trunc(s)).padStart(2, '0') + 'E' + String(Math.trunc(e)).padStart(2, '0');
}

function buildSourcesParams(kinopoiskId, token, options = {}) {
  const id = Number(kinopoiskId);
  const params = { kinopoiskId: Number.isFinite(id) ? Math.trunc(id) : 0 };
  const episodeKey = cleanText(options.episodeKey) || cleanEpisodeKey(options.season, options.episode);
  if (episodeKey) params.episodeKey = episodeKey;
  if (Array.isArray(options.movieSourceTypes) && options.movieSourceTypes.length) {
    params.movieSourceTypes = options.movieSourceTypes.map(String);
  }
  if (options.trailer === true) params.trailer = true;
  /* Defaults are omitted by the app's serializer: an empty userInfo is the
     same as absent, a real token becomes {accessToken}. */
  const tok = cleanText(token || options.token);
  if (tok) params.userInfo = { accessToken: tok };
  if (options.installerPackage) params.installerPackage = String(options.installerPackage);
  return params;
}

function buildStreamsQuery(options = {}) {
  const qs = new URLSearchParams();
  qs.set('extractor', cleanText(options.extractor) || EXTRACTORS[0]);
  qs.set('key', String(options.key == null ? '' : options.key));
  if (options.paramsJson != null) {
    const raw = typeof options.paramsJson === 'string' ? options.paramsJson : JSON.stringify(options.paramsJson);
    if (raw) qs.set('paramsJson', raw);
  }
  const season = Number(options.season);
  const episode = Number(options.episode);
  if (Number.isFinite(season) && season > 0 && Number.isFinite(episode) && episode > 0) {
    qs.set('season', String(Math.trunc(season)));
    qs.set('episode', String(Math.trunc(episode)));
  }
  if (options.error) qs.set('error', String(options.error));
  qs.set('client_time', String(Number.isFinite(Number(options.clientTime)) ? Math.trunc(Number(options.clientTime)) : Date.now()));
  return qs.toString();
}

function buildStreamsUrl(host, options = {}) {
  const root = String(host || '').replace(/\/+$/, '');
  const route = options.legacyPath ? '/?' : '/getStreams/?';
  return root + route + buildStreamsQuery(options);
}

/* ----------------------------------------------------------------- images */

function imageId(id) {
  const n = Number(id);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : String(id == null ? '' : id).replace(/[^\d]/g, '');
}

function imageFolder(id) {
  const n = Number(id);
  return Number.isFinite(n) && n > 0 ? String(Math.floor(n / 1000)) : '0';
}

function imageUrl(kind, id, hostIndex = 0) {
  const key = imageId(id);
  if (!key) return '';
  const host = IMAGE_HOSTS[((hostIndex % IMAGE_HOSTS.length) + IMAGE_HOSTS.length) % IMAGE_HOSTS.length];
  return host + '/images/' + kind + '/' + imageFolder(key) + '/' + key + '.jpg';
}

function posterUrl(id) { return imageUrl('film', id); }
function backdropUrl(id) { return imageUrl('backdrop_1920', id); }
function actorImageUrl(id) { return imageUrl('actor', id); }

/* ---------------------------------------------------------------- mapping */

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function isSerialType(type) {
  const t = String(type || '').toLowerCase();
  return t.includes('serial') || t.includes('series') || t.includes('season');
}

function ratingValue(raw) {
  if (raw == null) return 0;
  const n = Number(typeof raw === 'object' ? raw.value : raw);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0;
}

function qualityLabel(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (/^\d+$/.test(s)) return QUALITY_WORDS[Number(s)] || '';
    return s;
  }
  return QUALITY_WORDS[Number(raw)] || '';
}

function pickLocalized(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  return cleanText(value.ru) || cleanText(value.original) || cleanText(value.en) || cleanText(value.uk);
}

function pickOriginal(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  return cleanText(value.original) || cleanText(value.en) || cleanText(value.ru) || cleanText(value.uk);
}

function normalizeName(raw) {
  const name = raw && raw.name ? raw.name : {};
  return {
    name: pickLocalized(name) || 'Без названия',
    original: pickOriginal(name)
  };
}

function mapPerson(raw) {
  if (!raw) return null;
  const id = cleanText(raw.id);
  const personName = raw.name || {};
  const name = cleanText(personName.ru) || cleanText(personName.original) || cleanText(personName.en) || cleanText(personName.uk);
  if (!id && !name) return null;
  return {
    id,
    name: name || 'Без имени',
    avatar_url: id ? actorImageUrl(id) : '',
    photo_url: ''
  };
}

function mapCard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanText(raw.id);
  if (!id) return null;
  const { name, original } = normalizeName(raw);
  const ratings = raw.ratings || {};
  const type = isSerialType(raw._type) ? 3 : 1;
  const card = {
    id,
    name,
    origin_name: original && original !== name ? original : '',
    poster: posterUrl(id),
    year: Number(raw.year) || 0,
    type,
    quality: qualityLabel(raw.quality),
    imdb_rating: ratingValue(ratings.imdb),
    kp_rating: ratingValue(ratings.kinopoisk),
    kp_id: cleanText(raw.kinopoiskId || raw.kinopoisk_id),
    __zona: { type: raw._type || '', zonaRating: ratingValue(ratings.zona) }
  };
  return card;
}

function formatRuntime(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '';
  /* Some payloads use seconds, the catalogue normally uses minutes. */
  const minutes = n > 1000 ? Math.round(n / 60) : Math.round(n);
  if (minutes < 60) return minutes + ' мин';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? h + ' ч ' + m + ' мин' : h + ' ч';
}

function isoDate(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  try { return new Date(n).toISOString().slice(0, 10); } catch { return ''; }
}

function mapEntityInfo(raw) {
  const card = mapCard(raw);
  if (!card) return null;
  const description = raw.description && typeof raw.description === 'object'
    ? (cleanText(raw.description.ru) || cleanText(raw.description.en) || cleanText(raw.description.original))
    : cleanText(raw.description);
  const details = {
    genre: [],
    country: [],
    description,
    age: raw.minAge != null && raw.minAge !== '' ? String(raw.minAge) : '',
    time: formatRuntime(raw.runtime),
    premier: isoDate(raw.releaseDateInt),
    year: card.year
  };
  const people = {
    actors: (Array.isArray(raw.actors) ? raw.actors : []).map(mapPerson).filter(Boolean),
    directors: (Array.isArray(raw.directors) ? raw.directors : []).map(mapPerson).filter(Boolean)
  };
  return {
    ...card,
    info: details,
    people,
    serial_status: '',
    parts: []
  };
}

function mapEpisodes(raw) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : []);
  const seasons = new Map();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const num = row.num || row;
    const seasonNum = Number(num.season);
    const episodeNum = Number(num.episode);
    if (!Number.isFinite(seasonNum) || !Number.isFinite(episodeNum)) continue;
    const titleRaw = row.title;
    const title = titleRaw && typeof titleRaw === 'object'
      ? (cleanText(titleRaw.original) || cleanText(titleRaw.ru) || cleanText(titleRaw.en))
      : cleanText(titleRaw);
    if (!seasons.has(seasonNum)) seasons.set(seasonNum, []);
    seasons.get(seasonNum).push({
      episode: String(Math.trunc(episodeNum)),
      episode_label: String(Math.trunc(episodeNum)),
      name: title || ('Серия ' + Math.trunc(episodeNum)),
      duration: 0,
      release_date: isoDate(row.releaseDate),
      streams: {},
      __zonaEpisode: { season: Math.trunc(seasonNum), episode: Math.trunc(episodeNum) }
    });
  }
  return Array.from(seasons.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([season, episodes]) => ({
      season: Math.trunc(season),
      episodes: episodes.sort((a, b) => Number(a.episode) - Number(b.episode))
    }));
}

function fallbackSeasonsFromEntity(raw) {
  const tokens = Array.isArray(raw && raw.episodes) ? raw.episodes : [];
  const bySeason = new Map();
  for (const token of tokens) {
    const m = /S(\d+)\s*E(\d+)/i.exec(String(token || ''));
    if (!m) continue;
    const season = Number(m[1]);
    const episode = Number(m[2]);
    if (!bySeason.has(season)) bySeason.set(season, []);
    bySeason.get(season).push({
      episode: String(episode),
      episode_label: String(episode),
      name: 'Серия ' + episode,
      duration: 0,
      streams: {},
      __zonaEpisode: { season, episode }
    });
  }
  return Array.from(bySeason.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([season, episodes]) => ({
      season,
      episodes: episodes.sort((a, b) => Number(a.episode) - Number(b.episode))
    }));
}

function mapCollection(raw) {
  const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
  return items.map((row) => {
    if (!row || typeof row !== 'object') return null;
    const id = cleanText(row.id);
    const name = row.name && typeof row.name === 'object'
      ? (cleanText(row.name.original) || cleanText(row.name.ru) || cleanText(row.name.en))
      : cleanText(row.name);
    const ids = (Array.isArray(row.entityIds) ? row.entityIds : [])
      .map((v) => cleanText(v)).filter(Boolean);
    return { id, name: name || 'Подборка', coverUrl: cleanText(row.coverUrl), entityIds: ids };
  }).filter(Boolean);
}

function mapVideoSources(raw) {
  const rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : []);
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return null;
    return {
      id: cleanText(row.id),
      episodeKey: cleanText(row.episodeKey || row.episode_key),
      downloadLinkKey: cleanText(row.downloadLinkKey || row.download_link_key),
      kinopoiskId: cleanText(row.kinopoiskId || row.kinopoisk_id),
      videoSourceTypeId: cleanText(row.videoSourceTypeId || row.video_source_type_id),
      videoContentTypeId: cleanText(row.videoContentTypeId || row.video_content_type_id),
      info: row.info || null
    };
  }).filter(Boolean);
}

function normalizeHeaders(raw) {
  const headers = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return headers;
  if (Array.isArray(raw.entries)) {
    for (const pair of raw.entries) {
      if (Array.isArray(pair) && pair[0]) headers[String(pair[0])] = String(pair[1] == null ? '' : pair[1]);
    }
    return headers;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!key || value == null) continue;
    headers[String(key)] = String(value);
  }
  return headers;
}

function resolutionLabel(stream) {
  const raw = stream.resolution || stream.quality || '';
  if (typeof raw === 'number' || /^\d+$/.test(String(raw))) {
    const n = Number(raw);
    if (n >= 2160) return '4K';
    if (n >= 1080) return '1080p';
    if (n >= 720) return '720p';
    if (n > 0) return n + 'p';
  }
  return cleanText(raw);
}

function mapStreams(raw, extractor) {
  const rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : []);
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const url = cleanText(row.url || row.streamUrl || row.stream_url);
    if (!/^https?:\/\//i.test(url)) continue;
    const subtitles = (Array.isArray(row.subtitles) ? row.subtitles : [])
      .map((s) => {
        if (!s || typeof s !== 'object') return null;
        const subUrl = cleanText(s.url);
        if (!/^https?:\/\//i.test(subUrl)) return null;
        return {
          url: subUrl,
          label: cleanText(s.label || s.language || s.name || s.author || 'Субтитры'),
          language: cleanText(s.language || '')
        };
      })
      .filter(Boolean);
    out.push({
      url,
      headers: normalizeHeaders(row.headers || row.downloadHeaders),
      translation: cleanText(row.translation),
      language: cleanText(row.language),
      resolution: resolutionLabel(row),
      quality: cleanText(row.quality),
      subtitles,
      isTrailer: !!row.isTrailer,
      extractor: extractor || ''
    });
  }
  return out;
}

function normalizeUser(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  const id = u.id ?? u.userId ?? u.user_id ?? '';
  return {
    id: id === '' || id == null ? '' : String(id),
    username: cleanText(u.username),
    nickname: cleanText(u.nickname),
    ava: cleanText(u.ava),
    avaDefaultFileName: cleanText(u.avaDefaultFileName || u.ava_default_file_name),
    confirmed: u.confirmed === true,
    phoneNumber: cleanText(u.phoneNumber || u.phone_number)
  };
}

function displayNameOfUser(user, email) {
  const u = user || {};
  return cleanText(u.nickname) || cleanText(u.username) || cleanText(String(email || '').split('@')[0]) || 'Zona';
}

function friendlyZonaError(data, status) {
  const raw = data && typeof data === 'object'
    ? cleanText(data.error || data.message || data.type)
    : cleanText(data);
  const lower = raw.toLowerCase();
  if (lower === 'badpassword' || lower.includes('bad password') || lower.includes('wrong password')) return 'Неверный e-mail или пароль Zona';
  if (lower === 'internalservererror') {
    const cause = data && typeof data === 'object' ? cleanText(data.cause || data.message) : '';
    if (cause && cause.length <= 160 && !/^<html/i.test(cause)) return 'Сервер Zona: ' + cause;
    return 'Внутренняя ошибка сервера Zona';
  }
  if (lower === 'emailisinvalid' || lower.includes('email') && lower.includes('invalid')) return 'Некорректный e-mail';
  if (status === 401 || status === 403) return 'Требуется вход в Zona';
  if (raw && !/^<html/i.test(raw) && raw.length <= 160) return raw;
  if (status) return 'Сервер Zona ответил ошибкой ' + status;
  return 'Сервер Zona недоступен';
}

function mapUiCollection(data) {
  const raw = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : []);
  return raw.map((row) => {
    if (!row || typeof row !== 'object') return null;
    return {
      id: cleanText(row.id),
      name: pickOriginal(row.name || {}) || pickLocalized(row.name || {}),
      coverUrl: cleanText(row.coverUrl),
      entityIds: Array.isArray(row.entityIds) ? row.entityIds.map(String) : []
    };
  }).filter(Boolean);
}

/* ----------------------------------------------------------------- client */

class ZonaError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'ZonaError';
    this.status = status || 0;
    this.data = data == null ? null : data;
  }
}

function createZona(options = {}) {
  const fetcher = options.fetchJson;
  if (typeof fetcher !== 'function') throw new Error('zona: fetchJson is required');
  const bases = Array.isArray(options.bases) && options.bases.length ? options.bases.slice() : API_BASES.slice();
  const streamHosts = Array.isArray(options.streamHosts) && options.streamHosts.length ? options.streamHosts.slice() : STREAM_HOSTS.slice();
  const syncBase = options.syncBase || SYNC_BASE;
  const extractors = Array.isArray(options.extractors) && options.extractors.length ? options.extractors.slice() : EXTRACTORS.slice();
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const titleCache = new Map();
  const TITLE_TTL = 10 * 60 * 1000;
  /* Home renders several rows at once; each row maps 8 titles in parallel.
     Uncapped that is 32-48 simultaneous requests, which makes Zona's API
     queue responses past the per-request timeout. Keep one shared cap. */
  const MAX_IN_FLIGHT = Number.isInteger(options.maxInFlight) && options.maxInFlight > 0
    ? options.maxInFlight
    : 12;
  let inFlight = 0;
  const slotWaiters = [];

  function acquireSlot() {
    if (inFlight < MAX_IN_FLIGHT) {
      inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => slotWaiters.push(resolve));
  }

  function releaseSlot() {
    const next = slotWaiters.shift();
    if (next) next();
    else inFlight -= 1;
  }

  async function call(run, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await run(controller.signal);
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new ZonaError('Сервер Zona не отвечает. Проверьте соединение.', 0);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchJson(url, request) {
    /* Queue before call() starts its timeout, so time in the queue does not
       eat the request's own time budget. */
    await acquireSlot();
    try {
      return await call((signal) => fetcher(url, {
        method: request.method || 'GET',
        body: request.body,
        headers: { 'User-Agent': ZONA_UA, Accept: 'application/json', ...(request.headers || {}) },
        signal,
        timeoutMs: request.timeoutMs || 15000
      }), request.timeoutMs || 15000);
    } finally {
      releaseSlot();
    }
  }

  function errorFrom(res, fallback) {
    const status = res && Number(res.status) || 0;
    const data = res && res.data;
    return new ZonaError(friendlyZonaError(data, status) || fallback || 'Сервер Zona недоступен', status, data);
  }

  async function syncPost(path, body) {
    const res = await fetchJson(syncBase + path, { method: 'POST', body, timeoutMs: 15000 });
    if (!res || !res.ok) throw errorFrom(res);
    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { throw new ZonaError('Сервер Zona вернул неожиданный ответ', res.status, data); }
    }
    if (!data || typeof data !== 'object') throw new ZonaError('Сервер Zona вернул пустой ответ', res.status, data);
    if (data.error) throw errorFrom(res);
    return data;
  }

  async function login(input = {}) {
    const email = cleanText(input.email).toLowerCase();
    const password = String(input.password == null ? '' : input.password);
    if (!email || !password) throw new ZonaError('Введите e-mail и пароль Zona', 0);
    const data = await syncPost('/api/user/login', buildLoginBody(email, password, input.guid));
    const accessToken = cleanText(data.accessToken || data.access_token);
    if (!accessToken) throw new ZonaError('Сервер Zona не вернул токен входа', 0, data);
    const user = normalizeUser(data.user);
    return { accessToken, user: { ...user, email } };
  }

  async function loadUser(input = {}) {
    const token = cleanText(input.token);
    if (!token) throw new ZonaError('Нет токена Zona', 401);
    const data = await syncPost('/api/user/loadUser', buildLoadUserBody(token, input.guid));
    const accessToken = cleanText(data.accessToken || data.access_token) || token;
    const user = normalizeUser(data.user);
    return { accessToken, user: { ...user, email: cleanText(input.email) } };
  }

  const API_ROUNDS = 2;
  const ROUND_RETRY_DELAY_MS = 150;
  const final4xx = (status) => status >= 400 && status < 500 && status !== 404 && status !== 408 && status !== 429;

  async function apiGet(path, params, auth) {
    let lastError = null;
    for (let round = 0; round < API_ROUNDS; round += 1) {
      for (let i = 0; i < bases.length; i += 1) {
        const base = bases[i];
        const url = withParams(base, path, params);
        const headers = auth && auth.token ? { Authorization: 'Bearer ' + auth.token } : {};
        try {
          const res = await fetchJson(url, { method: 'GET', headers, timeoutMs: 12000 });
          if (res && res.ok) {
            let data = res.data;
            if (typeof data === 'string') {
              try { data = JSON.parse(data); } catch { lastError = new ZonaError('Сервер Zona вернул не JSON', res.status, data); continue; }
            }
            if (data && typeof data === 'object' && data.error && !Array.isArray(data.data)) {
              throw errorFrom(res);
            }
            return { data, base, status: res.status };
          }
          const status = res && Number(res.status) || 0;
          const failure = errorFrom(res);
          /* Auth and request errors are final; 404 may just be one stale
             mirror not knowing the route, so keep it in the rotation. */
          if (final4xx(status)) throw failure;
          lastError = failure;
        } catch (error) {
          if (error instanceof ZonaError && final4xx(error.status)) throw error;
          lastError = error instanceof ZonaError ? error : new ZonaError(friendlyZonaError(null, 0), 0);
        }
      }
      if (round + 1 < API_ROUNDS) {
        await new Promise((resolve) => setTimeout(resolve, ROUND_RETRY_DELAY_MS));
      }
    }
    throw lastError || new ZonaError('Сервер Zona недоступен', 0);
  }

  async function collection(auth = {}) {
    const { data } = await apiGet('/getUiCollectionPage', {}, auth);
    return { items: mapUiCollection(data), raw: data };
  }

  function cacheRead(map, id) {
    const key = String(id);
    const hit = map.get(key);
    if (!hit) return null;
    if (now() - hit.at > TITLE_TTL) { map.delete(key); return null; }
    return hit.value;
  }

  function cacheWrite(map, id, value) {
    if (map.size > 400) map.clear();
    map.set(String(id), { at: now(), value });
    return value;
  }

  async function titleRaw(id, occupancy = 'Full', auth = {}) {
    const key = String(id == null ? '' : id);
    if (!key) throw new ZonaError('Не указан идентификатор фильма', 0);
    if (occupancy === 'Full') {
      const cached = cacheRead(titleCache, key);
      if (cached) return cached;
    }
    const { data } = await apiGet('/getMovieOrSerialById', buildTitleParams(key, occupancy), auth);
    const entity = Array.isArray(data && data.data) ? data.data[0] : (data && data.data && typeof data.data === 'object' ? data.data : (Array.isArray(data) ? data[0] : null));
    if (!entity || typeof entity !== 'object') throw new ZonaError('Фильм не найден в Zona', 404);
    if (occupancy === 'Full') cacheWrite(titleCache, key, entity);
    return entity;
  }

  async function title(input = {}) {
    const entity = await titleRaw(input.id, 'Full', input);
    const info = mapEntityInfo(entity);
    if (!info) throw new ZonaError('Не удалось разобрать данные фильма', 0, entity);
    return info;
  }

  const cardCache = new Map();

  async function mapIdsToCards(ids, auth) {
    const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
    const out = new Array(list.length).fill(null);
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.length) {
        const i = cursor++;
        const cached = cacheRead(cardCache, list[i]);
        if (cached) { out[i] = cached; continue; }
        try {
          const entity = await titleRaw(list[i], 'Lite', auth).catch(() => titleRaw(list[i], 'Full', auth));
          const card = mapCard(entity);
          /* Home and catalog ask for the same Lite cards on every visit;
             cache them like full titles so revisiting a page is instant. */
          out[i] = card ? cacheWrite(cardCache, list[i], card) : null;
        } catch {
          out[i] = null;
        }
      }
    };
    const lanes = Math.min(8, list.length);
    await Promise.all(Array.from({ length: lanes }, worker));
    return out.filter(Boolean);
  }

  async function episodes(input = {}) {
    const id = String(input.id == null ? '' : input.id);
    if (!id) throw new ZonaError('Не указан идентификатор', 0);
    const { data } = await apiGet('/getEpisodes', buildEpisodesParams(id), input);
    return Array.isArray(data && data.data) ? data.data : (Array.isArray(data) ? data : []);
  }

  async function search(input = {}) {
    const query = cleanText(input.query);
    if (!query) return { items: [], total: 0 };
    const params = buildSearchParams(query, input.limit, input.offset);
    const { data } = await apiGet('/search', params, input);
    const rows = Array.isArray(data && data.data) ? data.data : [];
    const items = rows.map(mapCard).filter(Boolean);
    const total = Number(data && (data.total ?? data.totalCount)) || items.length;
    return { items, total };
  }

  async function catalog(input = {}) {
    const kind = input.kind === 'serial' ? 'serial' : 'film';
    const params = buildPageParams(input.limit, input.offset);
    const path = kind === 'serial' ? '/getSerialIds' : '/getMovieIds';
    const { data } = await apiGet(path, params, input);
    const ids = Array.isArray(data && data.data) ? data.data.map(String) : [];
    const items = await mapIdsToCards(ids, input);
    const total = Number(data && data.total) || items.length;
    return { items, total };
  }

  async function home(input = {}) {
    const cap = clampInt(input.limit, 1, 24, 12);
    const { items } = await collection(input);
    const rows = await Promise.all(items.slice(0, 6).map(async (row) => {
      const ids = row.entityIds.slice(0, cap);
      const cards = await mapIdsToCards(ids, input);
      return { id: row.id, name: row.name, items: cards };
    }));
    return { rows: rows.filter((row) => row.items.length) };
  }

  async function playlist(input = {}) {
    const id = String(input.id == null ? '' : input.id);
    const entity = await titleRaw(id, 'Full', input);
    const card = mapCard(entity);
    const kinopoiskId = Number(entity.kinopoiskId || entity.kinopoisk_id || card.kp_id || id) || Number(id) || 0;
    const meta = { id, kinopoiskId, type: card && card.type === 3 ? 3 : 1 };
    if (meta.type !== 3) {
      return { title: card ? card.name : '', seasons: [], streams: {}, __zona: meta };
    }
    let seasons = [];
    try {
      const rawEpisodes = await episodes({ id, token: input.token, guid: input.guid });
      seasons = mapEpisodes(rawEpisodes);
    } catch {
      seasons = [];
    }
    if (!seasons.length) seasons = fallbackSeasonsFromEntity(entity);
    return { title: card ? card.name : '', seasons, streams: {}, __zona: meta };
  }

  async function videoSources(input = {}) {
    const baseParams = buildSourcesParams(input.kinopoiskId, input.token, input);
    const attempt = async (params) => {
      const { data } = await apiGet('/getVideoSources', params, input);
      return mapVideoSources(data);
    };
    let rows = await attempt(baseParams);
    /* A serial row is scoped by episodeKey; if the server did not match the
       SxxEyy form, retry without the key instead of giving up on playback. */
    if (!rows.length && baseParams.episodeKey) {
      const retry = { ...baseParams };
      delete retry.episodeKey;
      rows = await attempt(retry);
    }
    return { items: rows };
  }

  async function streams(input = {}) {
    const key = cleanText(input.key);
    if (!key) throw new ZonaError('Нет ключа видеопотока', 0);
    const keys = Array.isArray(input.keys) && input.keys.length ? input.keys : [key];
    const hosts = hostsFor(input);
    const candidates = Array.isArray(input.extractors) && input.extractors.length ? input.extractors : extractors;
    const headers = {};
    if (cleanText(input.token)) headers.Authorization = 'Bearer ' + cleanText(input.token);
    let lastError = null;
    for (const candidateKey of keys.map(cleanText).filter(Boolean)) {
      for (const extractor of candidates) {
        for (const host of hosts) {
          for (const legacy of [false, true]) {
            const url = buildStreamsUrl(host, {
              extractor, key: candidateKey, season: input.season, episode: input.episode,
              clientTime: now(), legacyPath: legacy
            });
            try {
              const res = await fetchJson(url, { method: 'GET', headers, timeoutMs: 9000 });
              if (!res || !res.ok) {
                if (res && res.status === 404 && legacy) break;
                lastError = errorFrom(res);
                continue;
              }
              const mapped = mapStreams(res.data, extractor);
              if (mapped.length) {
                return { streams: mapped, extractor, host, key: candidateKey };
              }
              lastError = new ZonaError('Источник не вернул потоков', res.status || 0, res.data);
              if (legacy) break;
            } catch (error) {
              lastError = error instanceof ZonaError ? error : new ZonaError('Сервер потоков Zona недоступен', 0);
            }
          }
        }
      }
    }
    throw lastError || new ZonaError('Zona не вернула рабочий поток', 0);
  }

  function hostsFor(input) {
    if (Array.isArray(input.hosts) && input.hosts.length) return input.hosts.slice();
    return streamHosts.slice();
  }

  async function resolveStream(input = {}) {
    const id = String(input.id == null ? '' : input.id);
    const kinopoiskId = Number(input.kinopoiskId || id) || 0;
    const token = cleanText(input.token);
    if (!token) throw new ZonaError('Войдите в аккаунт Zona, чтобы смотреть видео', 401);
    const sources = await videoSources({ ...input, kinopoiskId });
    const keys = sources.items
      .map((row) => cleanText(row.downloadLinkKey))
      .filter((value) => value && value !== '0');
    if (!keys.length) {
      throw new ZonaError('Zona не вернула источник видео. Возможно, у аккаунта нет доступа к этому фильму.', 0, sources.items);
    }
    const uniqueKeys = Array.from(new Set(keys)).slice(0, 4);
    let lastError = null;
    for (const key of uniqueKeys) {
      try {
        const result = await streams({
          key, keys: [key], token,
          season: input.season, episode: input.episode,
          hosts: input.hosts, extractors: input.extractors
        });
        const pick = choosePlayable(result.streams);
        if (!pick) throw new ZonaError('Zona вернула только трейлеры', 0);
        return {
          url: pick.url,
          headers: pick.headers || {},
          quality: pick.resolution || '',
          translation: pick.translation || '',
          extractor: result.extractor,
          host: result.host,
          key: result.key,
          streams: result.streams,
          sources: sources.items
        };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new ZonaError('Zona не вернула рабочий поток', 0);
  }

  function choosePlayable(list) {
    const all = Array.isArray(list) ? list : [];
    return all.find((item) => !item.isTrailer) || all[0] || null;
  }

  return {
    login, loadUser,
    collection, title, titleRaw, episodes, search, catalog, home, playlist,
    videoSources, streams, resolveStream
  };
}

module.exports = {
  SYNC_BASE, API_BASES, STREAM_HOSTS, IMAGE_HOSTS, ZONA_UA, EXTRACTORS,
  ZonaError,
  buildClientInfo, normalizeGuid, buildLoginBody, buildLoadUserBody, withParams,
  buildSearchParams, buildPageParams, buildTitleParams, buildEpisodesParams,
  cleanEpisodeKey, buildSourcesParams, buildStreamsQuery, buildStreamsUrl,
  posterUrl, backdropUrl, actorImageUrl, imageUrl,
  mapCard, mapEntityInfo, mapEpisodes, fallbackSeasonsFromEntity, mapCollection,
  mapVideoSources, mapStreams, mapUiCollection, normalizeUser, normalizeHeaders,
  friendlyZonaError, displayNameOfUser,
  createZona
};
