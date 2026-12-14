/* Nitrate — UI shell, catalog, search, details, library, settings. */
(function () {
  'use strict';

  const view = document.getElementById('view');
  const nav = document.getElementById('nav');

  const DEFAULT_SETTINGS = {
    apiBase: '',
    preferDash: false,
    quality: 'auto',
    autoNext: true,
    seekStep: 10,
    volume: 1,
    muted: false,
    speed: 1,
    audioName: '',
    subtitleSize: 22,
    subtitleFont: 'sans',
    subtitleWeight: 600,
    subtitleColor: '#ffffff',
    subtitleBg: 55,
    subtitleBgColor: '#080a0c',
    subtitleOutline: 55,
    subtitlePos: 'bottom',
    subtitleLine: 1.35,
    subtitleWidth: 76,
    subtitleDelay: 0,
    videoFit: 'contain',
    videoScaleX: 100,
    videoScaleY: 100,
    theme: 'graphite',
    bgEffect: 'none',
    bgIntensity: 45,
    navOrder: ['home', 'films', 'series', 'cartoons', 'anime_films', 'tvshows', 'search', 'library'],
    navHidden: ['cartoons', 'anime_films', 'tvshows'],
    profileName: '',
    avatar: '',
    colorGrade: { preset: 'off', brightness: 1, contrast: 1, saturation: 1, hue: 0 },
    equalizer: { preset: 'off', gains: [0, 0, 0, 0, 0] }
  };

  const CATEGORIES = {
    all: { title: 'Все', url: '/list/categories?category=all' },
    films: { title: 'Фильмы', url: '/list?type=film' },
    series: { title: 'Сериалы', url: '/list?type=serial' },
    cartoons: { title: 'Мультфильмы', url: '/list/categories?category=cartoons' },
    cartoon_series: { title: 'Мультсериалы', url: '/list/categories?category=cartoon_series' },
    tvshows: { title: 'ТВ-шоу', url: '/list/categories?category=tvshows' },
    anime_films: { title: 'Аниме-фильмы', url: '/list/categories?category=anime_films' },
    anime_series: { title: 'Аниме-сериалы', url: '/list/categories?category=anime_series' }
  };

  const SORTS = [
    ['popular', 'По популярности'],
    ['kp', 'По рейтингу КП'],
    ['imdb', 'По рейтингу IMDb'],
    ['updated', 'Обновлённые'],
    ['release', 'По дате выхода']
  ];

  /* Sidebar sections are configurable: the order is stored in settings and the
     user decides which sections are worth showing. */
  const NAV_ITEMS = [
    { key: 'home', label: 'Главная', icon: 'home', route: '#/home' },
    { key: 'films', label: 'Фильмы', icon: 'film', route: '#/catalog/films' },
    { key: 'series', label: 'Сериалы', icon: 'tv', route: '#/catalog/series' },
    { key: 'cartoons', label: 'Мультфильмы', icon: 'clapper', route: '#/catalog/cartoons' },
    { key: 'anime_films', label: 'Аниме', icon: 'star', route: '#/catalog/anime_films' },
    { key: 'tvshows', label: 'ТВ-шоу', icon: 'monitor', route: '#/catalog/tvshows' },
    { key: 'search', label: 'Поиск', icon: 'search', route: '#/search' },
    { key: 'library', label: 'Моё', icon: 'heart', route: '#/library' }
  ];
  const NAV_DEFAULT_HIDDEN = ['cartoons', 'anime_films', 'tvshows'];

  function navOrder() {
    const raw = settings().navOrder;
    const keys = NAV_ITEMS.map((i) => i.key);
    const list = Array.isArray(raw) ? raw.filter((k) => keys.includes(k)) : [];
    keys.forEach((k) => { if (!list.includes(k)) list.push(k); });
    return list;
  }

  function navHidden() {
    const raw = settings().navHidden;
    return Array.isArray(raw) ? raw.filter((k) => NAV_ITEMS.some((i) => i.key === k)) : NAV_DEFAULT_HIDDEN.slice();
  }

  function visibleNavItems() {
    const hidden = navHidden();
    const order = navOrder();
    return NAV_ITEMS
      .filter((item) => item.key === 'home' || !hidden.includes(item.key))
      .sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  }

  let state = { settings: { ...DEFAULT_SETTINGS }, progress: {}, favorites: {}, history: [], hiddenContinue: {} };
  let routeToken = 0;
  let facets = null;

  /* Rendered views are kept alive, so switching tabs is instant and the scroll
     position survives. Entries are dropped when the data they show changes. */
  const viewCache = new Map();
  const VIEW_CACHE_MAX = 8;
  let activeViewKey = '';
  let activeCacheEntry = null;

  /* ---------------------------------------------------------------- utils */

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* Some catalogue descriptions arrive as raw Markdown with decorative emoji
     and a pasted filmography. Show them as ordinary prose: the app already
     renders the real credits as a separate grid. */
  function cleanDescription(value) {
    let text = String(value || '');
    text = text.split(/\n\s*фильмография/i)[0];
    text = text
      .replace(/\*\*|__|~~|`/g, '')
      .replace(/^\s{0,3}#{1,6}\s*/gm, '')
      .replace(/^\s*[-*•]\s+/gm, '')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '');
    text = text.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n');
    text = text.replace(/\s+([,.!?;:])/g, '$1');
    return text.trim();
  }

  function icon(name, cls) {
    return `<svg class="icon${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  }

  function fmtViews(n) {
    if (!n && n !== 0) return '';
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.', ',') + ' млн';
    if (n >= 1e3) return Math.round(n / 1e3) + ' тыс.';
    return String(n);
  }

  function fmtDuration(minutes) {
    if (!minutes) return '';
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return (h ? h + ' ч ' : '') + (m ? m + ' мин' : '');
  }

  function plural(n, one, few, many) {
    const num = Math.abs(Number(n)) % 100;
    const last = num % 10;
    if (num > 10 && num < 20) return many;
    if (last === 1) return one;
    if (last >= 2 && last <= 4) return few;
    return many;
  }

  function episodeDisplayName(raw, label) {
    const t = String(raw || '').trim();
    if (!t) return 'Серия ' + label;
    /* "1. The Desert Rose" — the number is already in the badge. */
    const clean = t.replace(/^\s*\d+\s*[.)\-–—]\s*/, '').trim();
    if (!clean) return 'Серия ' + label;
    if (/сезон/i.test(clean) && /серия|эпизод/i.test(clean)) return 'Серия ' + label;
    if (/^сезон\s+\d+/i.test(clean)) return 'Серия ' + label;
    if (/^\d+\s*(сезон|серия|эпизод)/i.test(clean)) return 'Серия ' + label;
    return clean;
  }

  const EP_TITLE_CACHE_KEY = 'nitrate.episodeTitles.v1';
  let episodeTitleCache = {};
  try {
    episodeTitleCache = JSON.parse(localStorage.getItem(EP_TITLE_CACHE_KEY) || '{}') || {};
  } catch { episodeTitleCache = {}; }

  function rememberEpisodeTitle(id, season, episode, title) {
    if (!title || /^Серия\s+\d+/i.test(title)) return;
    episodeTitleCache[id + ':' + season + ':' + episode] = title;
    const keys = Object.keys(episodeTitleCache);
    if (keys.length > 900) delete episodeTitleCache[keys[0]];
    try { localStorage.setItem(EP_TITLE_CACHE_KEY, JSON.stringify(episodeTitleCache)); } catch {}
  }

  /* Progress created on the phone or by an older build can carry only a
     season/episode pair. Fill the real episode name lazily on the home row,
     one playlist request per title, then remember it locally. */
  async function hydrateContinueTitles() {
    const myView = view;
    const cards = [...view.querySelectorAll('[data-continue]')].filter((card) => !card.dataset.contTitle);
    if (!cards.length) return;
    const byId = new Map();
    for (const card of cards) {
      const id = card.dataset.contId;
      const season = Number(card.dataset.contSeason);
      const episode = Number(card.dataset.contEpisode);
      if (!id || !season || !episode) continue;
      const cached = episodeTitleCache[id + ':' + season + ':' + episode];
      if (cached) {
        card.dataset.contTitle = cached;
        const sub = card.querySelector('[data-cont-sub]');
        if (sub) sub.textContent = 'Серия ' + episode + ' · ' + cached;
        continue;
      }
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push({ card, season, episode });
    }
    await Promise.all([...byId.entries()].map(async ([id, rows]) => {
      const playlist = await api('/playlist?id=' + encodeURIComponent(id)).catch(() => null);
      if (view !== myView || !playlist || !Array.isArray(playlist.seasons)) return;
      for (const row of rows) {
        const season = playlist.seasons.find((s) => Number(s.season) === row.season);
        const ep = season && (season.episodes || []).find((e) => Number(e.episode) === row.episode);
        if (!ep) continue;
        const title = episodeDisplayName(ep.name || ep.title || '', row.episode);
        if (!title || /^Серия\s+\d+/i.test(title)) continue;
        row.card.dataset.contTitle = title;
        const sub = row.card.querySelector('[data-cont-sub]');
        if (sub) sub.textContent = 'Серия ' + row.episode + ' · ' + title;
        rememberEpisodeTitle(id, row.season, row.episode, title);
        let touched = false;
        for (const entry of Object.values(state.progress || {})) {
          if (entry && String(entry.id) === String(id) && Number(entry.season) === row.season &&
              Number(entry.episode) === row.episode && !entry.episodeTitle) {
            entry.episodeTitle = title;
            touched = true;
          }
        }
        if (touched) saveState();
      }
    }));
  }

  function progressPercent(entry) {
    if (!entry || !entry.duration) return 0;
    return Math.max(0, Math.min(100, Math.round((entry.position / entry.duration) * 100)));
  }

  /* Screen time wins. The API's `order` is billing order, and on long-running
     series it can put a lead far down the list (Amanda Righetti: order 249,
     episode_count 139), so billing is only a tiebreak. Titles without episode
     counts (films) keep their billing order. */
  function rankCast(list) {
    const actors = Array.isArray(list) ? list.slice() : [];
    if (actors.length < 2) return actors;
    const hasEpisodes = actors.some((x) => (x.episode_count || 0) > 0);
    return actors
      .map((x, i) => ({ x, i }))
      .sort((a, b) => {
        if (hasEpisodes) {
          const eps = (b.x.episode_count || 0) - (a.x.episode_count || 0);
          if (eps) return eps;
        }
        const ord = (a.x.order ?? 9999) - (b.x.order ?? 9999);
        if (ord) return ord;
        return a.i - b.i;
      })
      .map((s) => s.x);
  }

  function settings() {
    return { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  }

  function saveState() {
    mirrorAccount();
    window.nitrate.store.set(state).catch(() => {});
  }

  function mirrorAccount() {
    if (!state.account) return;
    const acc = (state.accounts || {})[state.account.email];
    if (!acc) return;
    acc.favorites = state.favorites;
    acc.progress = state.progress;
    acc.history = state.history;
    acc.watched = state.watched || {};
    acc.historyHidden = state.historyHidden || {};
    acc.historyClearedAt = state.historyClearedAt || 0;
    acc.updatedAt = Date.now();
  }

  function patchSettings(patch, options) {
    state.settings = { ...settings(), ...patch };
    saveState();
    if (!options || !options.keepView) invalidateViews((key) => key.startsWith('#/settings'));
    if (window.NitratePlayer) window.NitratePlayer.setSettings(settings());
    applyTheme();
    applyNav();
    if ('profileName' in patch || 'avatar' in patch) renderAccountChip();
    syncBgFx();
  }

  /* ---------------------------------------------------------------- store */

  /* The title page stays mounted behind the player, so its episode cards would
     keep their old «watched» look until a full re-render. Recompute just the
     card that changed whenever progress is saved or a mark is toggled. */
  function refreshEpisodeMark(id, season, episode) {
    if (!activeViewKey || !activeViewKey.startsWith('#/title/')) return;
    const routeId = activeViewKey.slice(8).split(/[/?]/)[0];
    if (String(id) !== String(routeId)) return;
    const s = String(season ?? 0);
    const e = String(episode ?? 0);
    const card = [...document.querySelectorAll('#ep-grid .ep[data-season][data-episode]')]
      .find((el) => el.dataset.season === s && el.dataset.episode === e);
    if (!card) return;
    const prog = (state.progress || {})[id + ':' + s + ':' + e] || null;
    const position = Number(prog && prog.position) || 0;
    const duration = Number(prog && prog.duration) || 0;
    const flag = (state.watched || {})[id + ':' + s + ':' + e];
    const watched = flag === 1 ? true : flag === 0 ? false
      : (position > 20 || (duration > 0 && position / duration >= 0.05));
    card.classList.toggle('watched', watched);
    const mark = card.querySelector('.ep-mark');
    if (mark) {
      mark.classList.toggle('on', watched);
      mark.setAttribute('aria-pressed', String(watched));
      const label = watched ? 'Просмотрено' : 'Отметить просмотренной';
      mark.title = label;
      mark.setAttribute('aria-label', label);
    }
  }

  const Store = {
    settings,
    patchSettings,
    saveProgress(key, entry) {
      if (!key) return;
      state.progress = state.progress || {};
      const prev = state.progress[key];
      /* An unknown audio track must not erase the one the phone remembered. */
      if (prev && prev.audioTitle && !entry.audioTitle) {
        entry = { ...entry, audioTitle: prev.audioTitle };
      }
      state.progress[key] = entry;
      if (state.hiddenContinue && state.hiddenContinue[String(entry.id)]) delete state.hiddenContinue[String(entry.id)];
      const entries = Object.entries(state.progress);
      if (entries.length > 400) {
        entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
        state.progress = Object.fromEntries(entries.slice(0, 400));
      }
      saveState();
      invalidateViews(isLibraryView);
      queueOfficialProgress(state.progress[key]);
      refreshEpisodeMark(entry.id, entry.season, entry.episode);
    },
    progressFor(id) {
      const list = Object.values(state.progress || {}).filter((p) => String(p.id) === String(id));
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return list[0] || null;
    },
    progressForEpisode(id, season, episode) {
      return (state.progress || {})[id + ':' + (season ?? 0) + ':' + (episode ?? 0)] || null;
    },
    /* A manual mark that overrides the position-based heuristic. 1 = watched,
       0 = explicitly unwatched, null = no opinion (fall back to progress). */
    watchedFlag(id, season, episode) {
      const v = (state.watched || {})[id + ':' + (season ?? 0) + ':' + (episode ?? 0)];
      return v === 1 ? true : v === 0 ? false : null;
    },
    setEpisodeWatched(id, season, episode, watched) {
      const key = id + ':' + (season ?? 0) + ':' + (episode ?? 0);
      state.watched = state.watched || {};
      state.watched[key] = watched ? 1 : 0;
      if (!watched) {
        state.progress = state.progress || {};
        delete state.progress[key];
      }
      saveState();
      invalidateViews((k) => k.startsWith('#/title') || k.startsWith('#/library') || k.startsWith('#/home'));
      refreshEpisodeMark(id, season, episode);
    },
    continueWatching() {
      /* One card per title: a series may have several episode entries, and the
         freshest one is the resume point. Entries at 0:00 still count when the
         account says "you are on S5E7" — that is how the phone reports it. */
      const hidden = state.hiddenContinue || {};
      const byTitle = new Map();
      Object.values(state.progress || {}).forEach((p) => {
        if (!p || !p.duration) return;
        /* Removed by hand: stay removed until something newer is watched. */
        const hideAt = Number(hidden[String(p.id)] || 0);
        if (hideAt && (p.updatedAt || 0) <= hideAt) return;
        const seriesStart = Number(p.season) > 0 && p.position >= 0;
        if (!(p.position > 20 || seriesStart)) return;
        if (p.position >= p.duration - 15) return;
        const key = String(p.id);
        const prev = byTitle.get(key);
        if (!prev || (p.updatedAt || 0) > (prev.updatedAt || 0)) byTitle.set(key, p);
      });
      return Array.from(byTitle.values())
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, 20);
    },
    forgetProgress(id) {
      const key = String(id);
      state.progress = state.progress || {};
      Object.keys(state.progress).forEach((k) => {
        const entry = state.progress[k];
        if (entry && String(entry.id) === key) delete state.progress[k];
      });
      state.hiddenContinue = state.hiddenContinue || {};
      state.hiddenContinue[key] = Date.now();
      saveState();
      invalidateViews((k) => k.startsWith('#/home') || k.startsWith('#/library'));
      if (officialToken()) {
        officialRequest('/sync/progress?id=' + encodeURIComponent(key), { method: 'DELETE' })
          .catch((error) => { if (error && error.status === 401) officialSessionExpired(); });
      }
    },
    isFavorite(id) {
      return !!(state.favorites || {})[String(id)];
    },
    toggleFavorite(item) {
      state.favorites = state.favorites || {};
      const key = String(item.id);
      if (state.favorites[key]) delete state.favorites[key];
      else {
        state.favorites[key] = {
          id: item.id,
          title: item.title || item.name,
          poster: item.poster,
          year: item.year,
          type: item.type,
          addedAt: Date.now()
        };
      }
      saveState();
      invalidateViews(isLibraryView);
      const on = !!state.favorites[key];
      officialFavorite(item, on);
      return on;
    },
    addHistory(item) {
      state.history = (state.history || []).filter((h) => String(h.id) !== String(item.id));
      state.history.unshift({ id: item.id, title: item.title || item.name, poster: item.poster, year: item.year, type: item.type, at: Date.now() });
      state.history = state.history.slice(0, 120);
      /* Opening a title again undoes a manual deletion. */
      if (state.historyHidden) delete state.historyHidden[String(item.id)];
      saveState();
      invalidateViews((key) => key.startsWith('#/home') || key.startsWith('#/library'));
    }
  };
  window.NitrateStore = Store;

  /* --------------------------------------------------------------- account */

  let settingsFlash = '';

  function randomHex(bytes) {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function passwordHash(password, salt) {
    if (!window.crypto || !crypto.subtle) throw new Error('Шифрование недоступно');
    const data = new TextEncoder().encode(salt + '\u0000' + password);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function currentAccount() {
    if (!state.account) return null;
    return (state.accounts || {})[state.account.email] || null;
  }

  function validEmail(value) {
    return /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(value);
  }

  function emptyLibrary() {
    return { favorites: {}, progress: {}, history: [], watched: {} };
  }

  function librarySnapshot() {
    return {
      favorites: state.favorites || {},
      progress: state.progress || {},
      history: state.history || [],
      watched: state.watched || {}
    };
  }

  async function signIn(email, password, name, create) {
    email = String(email || '').trim().toLowerCase();
    if (!validEmail(email)) throw new Error('Введите корректный e-mail');
    if (String(password || '').length < 6) throw new Error('Пароль должен быть не короче 6 символов');
    state.accounts = state.accounts || {};
    const guest = !state.account;
    const guestLibrary = guest ? librarySnapshot() : null;
    let acc = state.accounts[email];
    const created = !acc;
    if (!create && !acc) throw new Error('Аккаунт не найден. Нажмите «Создать аккаунт».');
    if (create && acc) throw new Error('Такой аккаунт уже есть. Нажмите «Войти».');
    if (acc) {
      const hash = await passwordHash(password, acc.salt);
      if (hash !== acc.hash) throw new Error('Неверный пароль');
    } else {
      const salt = randomHex(16);
      acc = {
        email,
        name: String(name || '').trim() || email.split('@')[0],
        salt,
        hash: await passwordHash(password, salt),
        ...(guest ? guestLibrary : emptyLibrary()),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      state.accounts[email] = acc;
    }
    if (guest) state.guest = created ? emptyLibrary() : guestLibrary;
    state.account = { email: acc.email, name: acc.name };
    state.favorites = acc.favorites || {};
    state.progress = acc.progress || {};
    state.history = acc.history || [];
    state.watched = acc.watched || {};
    state.historyHidden = acc.historyHidden || {};
    state.historyClearedAt = acc.historyClearedAt || 0;
    saveState();
    invalidateViews();
    return acc;
  }

  function signOut() {
    if (!state.account) return;
    mirrorAccount();
    const guest = state.guest || emptyLibrary();
    state.account = null;
    state.favorites = guest.favorites || {};
    state.progress = guest.progress || {};
    state.history = guest.history || [];
    state.watched = guest.watched || {};
    state.historyHidden = {};
    state.historyClearedAt = 0;
    saveState();
    invalidateViews();
  }

  function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  function fromBase64(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function gzipBytes(bytes) {
    if (!window.CompressionStream) return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return null;
    }
  }

  async function gunzipBytes(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function buildSyncCode() {
    const acc = currentAccount();
    if (!acc) throw new Error('Сначала войдите в аккаунт');
    mirrorAccount();
    const payload = {
      v: 1,
      email: acc.email,
      name: acc.name,
      salt: acc.salt,
      hash: acc.hash,
      favorites: acc.favorites || {},
      progress: acc.progress || {},
      history: acc.history || [],
      watched: acc.watched || {},
      updatedAt: Date.now()
    };
    const raw = new TextEncoder().encode(JSON.stringify(payload));
    const packed = await gzipBytes(raw);
    return (packed ? 'NTR1G.' : 'NTR1.') + toBase64(packed || raw);
  }

  function mergeLibrary(base, incoming) {
    const favorites = { ...((base && base.favorites) || {}) };
    Object.entries(incoming.favorites || {}).forEach(([key, item]) => {
      const old = favorites[key];
      if (!old || (item.addedAt || 0) >= (old.addedAt || 0)) favorites[key] = item;
    });
    const progress = { ...((base && base.progress) || {}) };
    Object.entries(incoming.progress || {}).forEach(([key, item]) => {
      const old = progress[key];
      if (!old || (item.updatedAt || 0) >= (old.updatedAt || 0)) progress[key] = item;
    });
    const seen = new Map();
    [...((base && base.history) || []), ...(incoming.history || [])].forEach((item) => {
      if (!item || !item.id) return;
      const key = String(item.id);
      const old = seen.get(key);
      if (!old || (item.at || 0) >= (old.at || 0)) seen.set(key, item);
    });
    const history = Array.from(seen.values()).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 120);
    const watched = { ...((base && base.watched) || {}), ...(incoming.watched || {}) };
    return { favorites, progress, history, watched };
  }

  async function applySyncCode(rawCode) {
    let code = String(rawCode || '').trim();
    let packed = false;
    if (code.startsWith('NTR1G.')) { packed = true; code = code.slice(6); }
    else if (code.startsWith('NTR1.')) code = code.slice(5);
    else throw new Error('Это не код синхронизации Nitrate');
    let bytes = fromBase64(code);
    if (packed) bytes = await gunzipBytes(bytes);
    let data;
    try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error('Код повреждён'); }
    if (!data || !data.email) throw new Error('Код повреждён');
    const email = String(data.email).toLowerCase();
    state.accounts = state.accounts || {};
    const existing = state.accounts[email];
    const merged = mergeLibrary(existing, data);
    const acc = {
      email,
      name: data.name || (existing && existing.name) || email.split('@')[0],
      salt: data.salt || (existing && existing.salt) || randomHex(16),
      hash: data.hash || (existing && existing.hash) || '',
      ...merged,
      createdAt: (existing && existing.createdAt) || Date.now(),
      updatedAt: Date.now()
    };
    state.accounts[email] = acc;
    if (!state.account) {
      state.guest = librarySnapshot();
    }
    state.account = { email, name: acc.name };
    state.favorites = acc.favorites;
    state.progress = acc.progress;
    state.history = acc.history;
    state.watched = acc.watched || {};
    state.historyHidden = acc.historyHidden || {};
    state.historyClearedAt = acc.historyClearedAt || 0;
    saveState();
    invalidateViews();
    return acc;
  }

  /* ------------------------------------------------------- official Lift sync */
  /* The original Lift app and the web player share one account API. Logging in
     here gives the same progress on every device, so a film started on the
     phone can be continued on this PC. */

  const OFFICIAL_PUSH_INTERVAL = 8000;
  const officialPushTimers = new Map();
  const officialPushAt = new Map();
  let officialApplying = false;
  let officialPullBusy = false;

  function officialSession() {
    const session = state.official;
    if (!session || !session.token) return null;
    if (session.expiresAt && Date.now() >= session.expiresAt - 30000) return null;
    return session;
  }

  function officialToken() {
    const session = officialSession();
    return session ? session.token : '';
  }

  function jwtExpiry(token) {
    try {
      const part = String(token).split('.')[1];
      if (!part) return 0;
      const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return Number(json.exp || 0) * 1000;
    } catch {
      return 0;
    }
  }

  function officialErrorText(res) {
    const data = res && res.data;
    if (typeof data === 'string' && data.trim()) return data.trim();
    if (data && typeof data === 'object') {
      const message = data.message || data.error_description || data.error || data.code;
      if (message) return String(message);
    }
    return 'Сервер Lift вернул ' + ((res && res.status) || 'ошибку сети');
  }

  function friendlyOfficialError(message) {
    const text = String(message || '');
    if (/user_not_found|not_found/i.test(text)) return 'Аккаунт Lift с таким e-mail не найден';
    if (/invalid_password|wrong_password|invalid_credentials|invalid_grant/i.test(text)) return 'Неверный пароль Lift';
    if (/not_verified|email_not/i.test(text)) return 'E-mail не подтверждён. Подтвердите его в письме от Lift и войдите снова.';
    if (/already_exists|already_exists|user_exists|taken/i.test(text)) return 'Такой аккаунт Lift уже существует';
    if (/unauthorized|invalid_token|token_expired/i.test(text)) return 'Сессия Lift истекла, войдите снова';
    if (/invalid JSON/i.test(text)) return 'Сервер Lift отклонил запрос';
    return text || 'Не удалось связаться с сервером Lift';
  }

  async function officialRequest(path, options = {}) {
    if (!window.nitrate || typeof window.nitrate.official !== 'function') {
      throw new Error('Мост к серверу Lift недоступен');
    }
    const res = await window.nitrate.official(path, {
      method: options.method || 'GET',
      body: options.body ?? null,
      token: options.token !== undefined ? options.token : officialToken()
    });
    if (!res || !res.ok) {
      const error = new Error(officialErrorText(res));
      error.status = res && res.status;
      error.data = res && res.data;
      throw error;
    }
    return res.data;
  }

  function officialSessionExpired() {
    if (!state.official) return;
    state.official = null;
    saveState();
    invalidateViews();
    renderAccountChip();
  }

  async function bindOfficialAccount(email, name) {
    state.accounts = state.accounts || {};
    if (state.account && state.account.email === email) {
      if (name) state.account.name = name;
      if (state.accounts[email] && name) state.accounts[email].name = name;
      saveState();
      return;
    }
    const guestLibrary = state.account ? null : librarySnapshot();
    if (state.account) mirrorAccount();
    let acc = state.accounts[email];
    const created = !acc;
    if (!acc) {
      acc = {
        email,
        name: name || email.split('@')[0],
        salt: randomHex(16),
        hash: '',
        ...(guestLibrary || emptyLibrary()),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        official: true
      };
      state.accounts[email] = acc;
    } else {
      acc.name = name || acc.name;
      acc.official = true;
    }
    if (guestLibrary) state.guest = created ? emptyLibrary() : guestLibrary;
    state.account = { email, name: acc.name };
    state.favorites = acc.favorites || {};
    state.progress = acc.progress || {};
    state.history = acc.history || [];
    state.watched = acc.watched || {};
    state.historyHidden = acc.historyHidden || {};
    state.historyClearedAt = acc.historyClearedAt || 0;
    saveState();
  }

  async function officialRegister(email, password) {
    email = String(email || '').trim().toLowerCase();
    if (!validEmail(email)) throw new Error('Введите корректный e-mail');
    if (String(password || '').length < 6) throw new Error('Пароль должен быть не короче 6 символов');
    await officialRequest('/auth/register', { method: 'POST', body: { email, password }, token: '' });
    return 'Аккаунт Lift создан. Подтвердите e-mail и войдите.';
  }

  async function officialSignIn(email, password) {
    email = String(email || '').trim().toLowerCase();
    if (!validEmail(email)) throw new Error('Введите корректный e-mail');
    if (String(password || '').length < 6) throw new Error('Пароль должен быть не короче 6 символов');
    const raw = await officialRequest('/auth/login', {
      method: 'POST',
      body: { email, password },
      token: ''
    });
    const token = String((raw && (raw.token || raw.accessToken || raw.access_token || raw.jwt)) || '').trim();
    if (!token) throw new Error('Сервер Lift не вернул токен входа');
    const user = (raw && (raw.user || raw.profile)) || {};
    const name = String(user.name || user.username || user.nickname || email.split('@')[0]).trim();
    /* The API answers with seconds in some builds and milliseconds in others;
       reading a seconds value as milliseconds would mark a fresh token as long
       expired and the account screen would offer a second login. */
    const rawExpiry = Number((raw && (raw.expiresAt || raw.expires_at)) || 0) || 0;
    const expiresAt = rawExpiry
      ? (rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry)
      : jwtExpiry(token);
    state.official = {
      token,
      email,
      name,
      userId: user.id || (raw && raw.userId) || null,
      savedAt: Date.now(),
      expiresAt
    };
    await bindOfficialAccount(email, name);
    saveState();
    invalidateViews();
    renderAccountChip();
    officialPullAccount().catch(() => {});
    return { email, name };
  }

  async function officialSignOut() {
    const token = officialToken();
    state.official = null;
    saveState();
    invalidateViews();
    if (token) {
      officialRequest('/auth/logout', { method: 'POST', body: {}, token }).catch(() => {});
    }
  }

  function officialProgressPayload(entry) {
    if (!entry || entry.id == null) return null;
    const position = Number(entry.position) || 0;
    const duration = Number(entry.duration) || 0;
    if (!(position > 0)) return null;
    const season = Number(entry.season) || 0;
    const episode = String(entry.episode ?? '').trim();
    const isSeries = season > 0 && episode !== '';
    return {
      id: Math.floor(Number(entry.id)),
      season: isSeries ? season : 0,
      episode: isSeries ? episode : '',
      position: Math.round(position * 100) / 100,
      duration: Math.round(duration * 100) / 100,
      subtitlesDisabled: !!entry.subtitlesDisabled,
      audioTitle: String(entry.audioTitle || ''),
      subtitleLabel: String(entry.subtitleLabel || '')
    };
  }

  function queueOfficialProgress(entry) {
    if (officialApplying) return;
    if (!entry || entry.id == null || !officialToken()) return;
    const id = String(entry.id);
    clearTimeout(officialPushTimers.get(id));
    const wait = Math.max(0, OFFICIAL_PUSH_INTERVAL - (Date.now() - (officialPushAt.get(id) || 0)));
    const send = () => {
      officialPushTimers.delete(id);
      const latest = Store.progressFor(id) || entry;
      const payload = officialProgressPayload(latest);
      if (!payload || !officialToken()) return;
      officialPushAt.set(id, Date.now());
      officialRequest('/sync/progress', { method: 'POST', body: payload }).catch((error) => {
        if (error && error.status === 401) officialSessionExpired();
      });
    };
    if (wait <= 0) send();
    else officialPushTimers.set(id, setTimeout(send, wait));
  }

  function flushOfficialProgress() {
    if (!officialToken()) return;
    for (const [id, timer] of Array.from(officialPushTimers.entries())) {
      clearTimeout(timer);
      officialPushTimers.delete(id);
      const payload = officialProgressPayload(Store.progressFor(id));
      if (payload) officialRequest('/sync/progress', { method: 'POST', body: payload }).catch(() => {});
    }
  }

  function officialFavorite(item, on) {
    if (!item || item.id == null || !officialToken()) return;
    const id = String(item.id);
    const request = on
      ? officialRequest('/sync/favorites', { method: 'POST', body: { id, updatedAt: Date.now() } })
      : officialRequest('/sync/favorites/' + encodeURIComponent(id), { method: 'DELETE' });
    request.catch((error) => {
      if (error && error.status === 401) officialSessionExpired();
    });
  }

  function unwrapProgress(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return raw.progress || raw.item || raw.data || raw.result || raw;
  }

  function serverProgressToEntry(raw, id, meta) {
    const progress = unwrapProgress(raw);
    if (!progress || typeof progress !== 'object') return null;
    const position = Number(progress.position ?? (Number(progress.positionMs) / 1000)) || 0;
    const duration = Number(progress.duration ?? (Number(progress.durationMs) / 1000)) || 0;
    const season = Number(progress.season) || 0;
    const episode = String(progress.episode ?? '').trim();
    /* The phone stores "you are on S5E7, 0:00" as a real entry. Keep it so the
       desktop resumes the same episode; films still need a real position. */
    if (!(position > 0) && !(season > 0 && episode !== '')) return null;
    const updatedAt = Number(
      progress.updatedAt || progress.updated_at || progress.updatedAtMs || progress.updated_at_ms || progress.lastUpdatedAt || 0
    ) || 0;
    return {
      id: String(id),
      title: (meta && meta.title) || '',
      poster: (meta && meta.poster) || '',
      year: (meta && meta.year) || '',
      type: (meta && meta.type) || '',
      season: season > 0 ? season : 0,
      episode: season > 0 ? episode : '',
      position,
      duration,
      subtitlesDisabled: !!progress.subtitlesDisabled,
      audioTitle: String(progress.audioTitle || ''),
      subtitleLabel: String(progress.subtitleLabel || ''),
      updatedAt,
      source: 'lift'
    };
  }

  function chooseProgress(local, remote) {
    if (!remote) return local || null;
    if (!local) return remote;
    if (Date.now() - (local.updatedAt || 0) < 60000) return local;
    const localAt = local.updatedAt || 0;
    const remoteAt = remote.updatedAt || 0;
    if (remoteAt > localAt) return remote;
    if (!remoteAt && (remote.position || 0) > (local.position || 0) + 30) return remote;
    return local;
  }

  async function officialSyncTitle(id, meta) {
    if (!id || !officialToken()) return null;
    let raw;
    try {
      raw = await Promise.race([
        officialRequest('/sync/progress?id=' + encodeURIComponent(id)),
        new Promise((resolve) => setTimeout(() => resolve(null), 3500))
      ]);
    } catch (error) {
      if (error && error.status === 401) officialSessionExpired();
      return null;
    }
    const remote = serverProgressToEntry(raw, id, meta);
    if (!remote) return null;
    const local = Store.progressFor(id);
    const chosen = chooseProgress(local, remote);
    if (!chosen) return null;
    const key = String(id) + ':' + (chosen.season ?? 0) + ':' + (chosen.episode ?? 0);
    const current = (state.progress || {})[key];
    if (current && (current.updatedAt || 0) >= (chosen.updatedAt || 0)) return current;
    const merged = {
      ...chosen,
      id: String(id),
      title: (meta && meta.title) || chosen.title || (current && current.title) || '',
      poster: (meta && meta.poster) || chosen.poster || (current && current.poster) || '',
      year: (meta && meta.year) || chosen.year || (current && current.year) || '',
      type: (meta && meta.type) || chosen.type || (current && current.type) || '',
      updatedAt: chosen.updatedAt || Date.now()
    };
    officialApplying = true;
    try {
      Store.saveProgress(key, merged);
    } finally {
      officialApplying = false;
    }
    return Store.progressFor(id);
  }

  function contentIdOf(item) {
    return String((item && (item.id ?? item.contentId)) ?? '').trim();
  }

  function idValue(id) {
    const raw = String(id);
    return /^\d+$/.test(raw) ? Number(raw) : raw;
  }

  async function infoBatch(ids) {
    const map = new Map();
    const list = Array.from(new Set(ids.map(String).filter(Boolean)));
    for (let i = 0; i < list.length; i += 50) {
      const batch = await api('/info/batch', { method: 'POST', body: { ids: list.slice(i, i + 50) } }).catch(() => null);
      const items = (batch && Array.isArray(batch.items)) ? batch.items : (Array.isArray(batch) ? batch : []);
      items.forEach((item) => {
        if (item && item.id != null) map.set(String(item.id), item);
      });
    }
    return map;
  }

  /* UTF-8 read as CP1251 shows up as "Р Р°Р»С‹С€": a lead byte followed by one
     of the second-byte characters. Detecting it lets a pull repair titles that
     were saved broken instead of trusting them forever. */
  function looksBroken(text) {
    return /[РС][ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ]/.test(String(text || ''));
  }

  function knownMeta(id) {
    const key = String(id);
    const fav = (state.favorites || {})[key];
    if (fav && fav.title) return fav;
    const prog = Object.values(state.progress || {}).find((p) => p && String(p.id) === key && p.title);
    if (prog) return prog;
    const hist = (state.history || []).find((h) => h && String(h.id) === key && h.title);
    return hist || null;
  }

  function metaOf(id, batch) {
    const key = String(id);
    const item = batch.get(key);
    if (item) {
      return {
        title: item.name || item.title || '',
        poster: item.poster || '',
        year: item.year || '',
        type: item.type || ''
      };
    }
    const known = knownMeta(key);
    if (known) {
      return {
        title: known.title || '',
        poster: known.poster || '',
        year: known.year || '',
        type: known.type || ''
      };
    }
    return { title: '', poster: '', year: '', type: '' };
  }

  /* One pull covers everything the account knows: favourites, progress and the
     watched list. Pulling only favourites left "Продолжить просмотр" showing
     whatever this PC had watched on its own, so it disagreed with the phone. */
  async function officialPullAccount() {
    if (!officialToken() || officialPullBusy) return false;
    officialPullBusy = true;
    let raw;
    try {
      raw = await officialRequest('/sync/pull', { method: 'POST', body: {} });
    } catch (error) {
      officialPullBusy = false;
      if (error && error.status === 401) officialSessionExpired();
      return false;
    }
    officialPullBusy = false;
    if (!raw || typeof raw !== 'object') return false;

    const loginAt = Number((state.official && state.official.savedAt) || 0);
    const favList = Array.isArray(raw.favorites) ? raw.favorites : [];
    const progList = Array.isArray(raw.progress) ? raw.progress : [];
    const watchList = Array.isArray(raw.watched) ? raw.watched : [];

    const ids = [];
    [...favList, ...progList, ...watchList].forEach((item) => {
      const id = contentIdOf(item);
      if (id && !ids.includes(id)) ids.push(id);
    });
    const missing = ids.filter((id) => {
      const known = knownMeta(id);
      return !known || !known.title || !known.poster || looksBroken(known.title);
    });
    const batch = missing.length ? await infoBatch(missing) : new Map();
    let changed = false;

    /* The API is the authority on titles: refresh the ones we already store so
       a record saved with broken encoding heals instead of staying wrong. */
    if (batch.size) {
      const applyMeta = (record) => {
        if (!record) return;
        const item = batch.get(String(record.id));
        if (!item) return;
        const title = item.name || item.title || '';
        if (title && title !== record.title) { record.title = title; changed = true; }
        if (item.poster && item.poster !== record.poster) { record.poster = item.poster; changed = true; }
        if (item.year && item.year !== record.year) { record.year = item.year; changed = true; }
        if (item.type && item.type !== record.type) { record.type = item.type; changed = true; }
      };
      Object.values(state.favorites || {}).forEach(applyMeta);
      Object.values(state.progress || {}).forEach(applyMeta);
      (state.history || []).forEach(applyMeta);
    }

    /* Favourites */
    state.favorites = state.favorites || {};
    favList.forEach((item) => {
      const id = contentIdOf(item);
      if (!id || state.favorites[id]) return;
      const meta = metaOf(id, batch);
      if (!meta.title) return;
      state.favorites[id] = { id: idValue(id), ...meta, addedAt: Date.now() };
      changed = true;
    });

    /* Progress: the account list is the truth for what it knows. Local entries
       from before this sign-in were never pushed to the account, so keeping
       them would keep showing the wrong episode and timecode forever. */
    const remoteEntries = [];
    progList.forEach((item) => {
      const id = contentIdOf(item);
      if (!id) return;
      const entry = serverProgressToEntry(item, id, metaOf(id, batch));
      if (entry) remoteEntries.push(entry);
    });
    if (progList.length) {
      const next = {};
      Object.entries(state.progress || {}).forEach(([key, entry]) => {
        if (!entry) return;
        if (loginAt && (entry.updatedAt || 0) < loginAt) {
          changed = true;
          return;
        }
        next[key] = entry;
      });
      remoteEntries.forEach((remote) => {
        const key = remote.id + ':' + (remote.season ?? 0) + ':' + (remote.episode ?? 0);
        const local = next[key];
        const chosen = chooseProgress(local, remote);
        if (!chosen) return;
        if (local && chosen === local) return;
        const merged = {
          ...chosen,
          id: remote.id,
          season: remote.season,
          episode: remote.episode,
          position: chosen.position,
          duration: chosen.duration || remote.duration,
          title: remote.title || (local && local.title) || '',
          poster: remote.poster || (local && local.poster) || '',
          year: remote.year || (local && local.year) || '',
          type: remote.type || (local && local.type) || ''
        };
        next[key] = merged;
        changed = true;
      });
      state.progress = next;
    }

    /* History mirrors the account's watched list, newest first. Manual
       deletions are remembered so the next pull does not bring them back. */
    const clearedAt = Number(state.historyClearedAt || 0);
    const hiddenHistory = state.historyHidden || {};
    if (watchList.length) {
      const histItems = [];
      watchList.forEach((item) => {
        const id = contentIdOf(item);
        if (!id) return;
        const meta = metaOf(id, batch);
        if (!meta.title) return;
        const itemId = idValue(id);
        const at = Number(item.updatedAt || item.updated_at || item.updatedAtMs || 0) || Date.now();
        if (clearedAt && at <= clearedAt) return;
        const hideAt = Number(hiddenHistory[String(itemId)] || 0);
        if (hideAt && at <= hideAt) return;
        histItems.push({ id: itemId, ...meta, at });
      });
      if (histItems.length) {
        const seen = new Set(histItems.map((h) => String(h.id)));
        const kept = (state.history || []).filter((h) => {
          if (!h || seen.has(String(h.id))) return false;
          return !loginAt || (h.at || 0) >= loginAt;
        });
        state.history = histItems.concat(kept).sort((a, b) => (b.at || 0) - (a.at || 0));
        changed = true;
      }
    }

    if (!changed) return false;
    saveState();
    invalidateViews(isLibraryView);
    const player = document.getElementById('player');
    const playing = player && !player.hidden;
    if (!playing && activeViewKey && (activeViewKey.startsWith('#/home') || activeViewKey.startsWith('#/library'))) {
      route();
    }
    return true;
  }

  async function copyText(value) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  }

  /* The visual identity belongs to the client, not to the Lift account: a
     custom name and avatar make the app feel like the user's own without
     touching the synced profile. */
  function profileName() {
    return String(settings().profileName || '').trim();
  }

  function displayName(fallback) {
    return profileName() || fallback || '';
  }

  function avatarContent(fallback) {
    const av = String(settings().avatar || '');
    if (av) return `<img src="${esc(av)}" alt="">`;
    const source = displayName(fallback) || '?';
    return esc(source.trim().slice(0, 1).toUpperCase());
  }

  /* Avatars are cropped to a square and scaled down, so a photo from a phone
     does not bloat the local state file. */
  async function fileToAvatar(file) {
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('Не удалось прочитать файл'));
      fr.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('Это не изображение'));
      im.src = dataUrl;
    });
    const size = 192;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const side = Math.min(img.width, img.height) || 1;
    ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
    return canvas.toDataURL('image/jpeg', 0.86);
  }

  function renderAccountChip() {
    const chip = document.getElementById('nav-account');
    if (!chip) return;
    const official = officialSession();
    const name = document.getElementById('nav-account-name');
    const avatar = document.getElementById('nav-account-avatar');
    /* Only a real Lift session counts as signed in. A local Nitrate profile
       (sync code) keeps the chip at «Войти» instead of posing as a login. */
    const label = official
      ? displayName(official.name || official.email)
      : displayName(profileName());
    chip.classList.toggle('signed-in', !!label);
    chip.title = label ? 'Аккаунт: ' + label : 'Войти в аккаунт';
    const sub = document.getElementById('nav-account-sub');
    if (sub) sub.textContent = official ? 'синхронизация' : 'вход в Lift';
    if (name) name.textContent = label || 'Войти';
    if (avatar) {
      avatar.classList.toggle('has-img', !!settings().avatar);
      avatar.innerHTML = label ? avatarContent(label) : icon('user', 'xs');
    }
  }

  /* ------------------------------------------------------------------ api */

  class ApiError extends Error {
    constructor(res) {
      super('API ' + (res.status || 'network'));
      this.status = res.status;
      this.data = res.data;
    }
  }

  async function api(path, options) {
    const res = await window.nitrate.api(path, options);
    if (!res || !res.ok) throw new ApiError(res || { status: 0 });
    return res.data;
  }

  async function loadFacets() {
    if (facets) return facets;
    const [genres, countries] = await Promise.all([
      api('/genre').catch(() => []),
      api('/country').catch(() => [])
    ]);
    facets = { genres: Array.isArray(genres) ? genres : [], countries: Array.isArray(countries) ? countries : [] };
    return facets;
  }

  /* ------------------------------------------------------------------ dom */

  function setView(html) {
    view.innerHTML = '<div class="view-anim">' + html + '</div>';
    view.scrollTop = 0;
    requestAnimationFrame(() => { view.scrollTop = 0; });
    enhanceRows();
    enhanceBits();
    enhanceControls();
    collectFxSurfaces();
    rememberView();
  }

  /* ------------------------------------------------------------ view cache */

  function viewLooksPending(el) {
    return !!el.querySelector('.skeleton, .sk-card, .sk-line, .spinner');
  }

  function rememberView() {
    if (!activeViewKey) return;
    const el = view.firstElementChild;
    if (!el) return;
    const entry = { el, scrollTop: view.scrollTop };
    viewCache.delete(activeViewKey);
    viewCache.set(activeViewKey, entry);
    activeCacheEntry = { key: activeViewKey, entry };
    while (viewCache.size > VIEW_CACHE_MAX) {
      viewCache.delete(viewCache.keys().next().value);
    }
  }

  function saveActiveScroll() {
    if (!activeCacheEntry) return;
    activeCacheEntry.entry.scrollTop = view.scrollTop;
  }

  function restoreView(entry) {
    view.replaceChildren(entry.el);
    const top = entry.scrollTop || 0;
    view.scrollTop = top;
    requestAnimationFrame(() => { view.scrollTop = top; });
    enhanceRows();
    enhanceBits();
    enhanceControls();
    collectFxSurfaces();
    view.querySelectorAll('.row-scroll').forEach((s) => { if (s.__sync) s.__sync(); });
  }

  function invalidateViews(predicate) {
    for (const key of Array.from(viewCache.keys())) {
      if (!predicate || predicate(key)) viewCache.delete(key);
    }
  }

  const isLibraryView = (key) =>
    key.startsWith('#/home') || key.startsWith('#/library') || key.startsWith('#/title/');

  /* Row carousels: overlay arrows for the horizontal shelves. */
  function enhanceRows() {
    view.querySelectorAll('.row-scroll').forEach((scroll) => {
      if (scroll.parentElement && scroll.parentElement.classList.contains('row-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'row-wrap';
      scroll.parentNode.insertBefore(wrap, scroll);
      wrap.appendChild(scroll);
      wrap.insertAdjacentHTML('beforeend', `
        <button class="row-nav prev" aria-label="Назад">${icon('chevron-left', 'sm')}</button>
        <button class="row-nav next" aria-label="Вперёд">${icon('chevron-right', 'sm')}</button>`);
      const prev = wrap.querySelector('.prev');
      const next = wrap.querySelector('.next');
      const step = () => Math.max(240, Math.round(scroll.clientWidth * 0.82));
      prev.addEventListener('click', () => scroll.scrollBy({ left: -step(), behavior: 'smooth' }));
      next.addEventListener('click', () => scroll.scrollBy({ left: step(), behavior: 'smooth' }));
      const sync = () => {
        const max = scroll.scrollWidth - scroll.clientWidth;
        wrap.classList.toggle('no-nav', max <= 4);
        prev.classList.toggle('is-off', scroll.scrollLeft <= 4);
        next.classList.toggle('is-off', scroll.scrollLeft >= max - 4);
      };
      scroll.addEventListener('scroll', sync, { passive: true });
      scroll.__sync = sync;
      sync();
    });
  }

  /* React Bits ports that need a pointer: TiltedCard, Magnet, star CTA. */
  function enhanceBits() {
    view.querySelectorAll('.row-block').forEach((row, i) => {
      row.style.setProperty('--d', (i * 45) + 'ms');
    });
    view.querySelectorAll('.tilt-card').forEach((card) => {
      if (card.dataset.tilt) return;
      card.dataset.tilt = '1';
      const glare = card.querySelector('.tilt-glare');
      card.addEventListener('pointermove', (e) => {
        const r = card.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width;
        const py = (e.clientY - r.top) / r.height;
        const rx = (0.5 - py) * 10;
        const ry = (px - 0.5) * 12;
        card.style.transform = `perspective(900px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) scale(1.03)`;
        if (glare) {
          glare.style.setProperty('--gx', (px * 100).toFixed(1) + '%');
          glare.style.setProperty('--gy', (py * 100).toFixed(1) + '%');
        }
      }, { passive: true });
      card.addEventListener('pointerleave', () => { card.style.transform = ''; });
    });
    view.querySelectorAll('.btn.primary').forEach((btn) => {
      if (btn.dataset.magnet) return;
      btn.dataset.magnet = '1';
      if (!btn.querySelector('.magnet-inner')) {
        const inner = document.createElement('span');
        inner.className = 'magnet-inner';
        while (btn.firstChild) inner.appendChild(btn.firstChild);
        btn.appendChild(inner);
      }
      const inner = btn.querySelector('.magnet-inner');
      btn.addEventListener('pointermove', (e) => {
        const r = btn.getBoundingClientRect();
        const x = (e.clientX - r.left - r.width / 2) / r.width;
        const y = (e.clientY - r.top - r.height / 2) / r.height;
        inner.style.transform = `translate(${(x * 5).toFixed(2)}px, ${(y * 4).toFixed(2)}px)`;
      }, { passive: true });
      btn.addEventListener('pointerleave', () => { inner.style.transform = ''; });
    });
  }

  /* Native select popups keep the OS blue highlight and native number fields
     keep the old spinner. These two small components replace both with the
     same neutral surfaces as the rest of the app. */
  function ddSelect(opts) {
    const options = opts.options || [];
    const wanted = opts.value == null ? '' : String(opts.value);
    const current = options.find(([v]) => String(v) === wanted) || options[0] || ['', ''];
    return `<div class="dd">
      <input type="hidden"${opts.id ? ` id="${opts.id}"` : ''}${opts.filter ? ` data-filter="${opts.filter}"` : ''} value="${esc(current[0])}">
      <button class="dd-btn" type="button" aria-haspopup="listbox" aria-expanded="false">
        <span class="dd-value">${esc(current[1])}</span>
        <svg class="icon xs dd-caret" aria-hidden="true"><use href="#i-chevron-down"/></svg>
      </button>
      <div class="dd-menu" role="listbox" hidden>
        ${options.map(([v, label]) => `<button class="dd-opt${String(v) === String(current[0]) ? ' active' : ''}" type="button" role="option" data-value="${esc(v)}">` +
          `<span>${esc(label)}</span><svg class="icon xs dd-tick" aria-hidden="true"><use href="#i-check"/></svg></button>`).join('')}
      </div>
    </div>`;
  }

  function numField(opts) {
    return `<div class="numfield" data-numfield>
      <button class="numfield-btn" type="button" data-step="-1" aria-label="Уменьшить">−</button>
      <input type="number"${opts.filter ? ` data-filter="${opts.filter}"` : ''} inputmode="numeric" placeholder="${esc(opts.placeholder || '')}" min="${esc(opts.min ?? '')}" max="${esc(opts.max ?? '')}" value="${esc(opts.value || '')}">
      <button class="numfield-btn" type="button" data-step="1" aria-label="Увеличить">+</button>
    </div>`;
  }

  function closeDropdowns(except) {
    document.querySelectorAll('.dd.open').forEach((dd) => {
      if (dd === except) return;
      dd.classList.remove('open');
      const menu = dd.querySelector('.dd-menu');
      const btn = dd.querySelector('.dd-btn');
      if (menu) menu.hidden = true;
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  function enhanceControls(scope) {
    const root = scope || view;
    root.querySelectorAll('.dd').forEach((dd) => {
      if (dd.dataset.ready) return;
      dd.dataset.ready = '1';
      const btn = dd.querySelector('.dd-btn');
      const menu = dd.querySelector('.dd-menu');
      const input = dd.querySelector('input[type="hidden"]');
      const label = dd.querySelector('.dd-value');
      if (!btn || !menu || !input) return;
      const setOpen = (open) => {
        dd.classList.toggle('open', open);
        dd.classList.remove('dd-up');
        menu.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        /* Near the bottom of the window the menu would run off-screen, so it
           flips above the button when there is room for it there. */
        if (open) {
          const rect = menu.getBoundingClientRect();
          if (rect.bottom > window.innerHeight - 8 && rect.top > rect.height) {
            dd.classList.add('dd-up');
          }
        }
      };
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = !dd.classList.contains('open');
        closeDropdowns(dd);
        setOpen(open);
        if (open) {
          const active = menu.querySelector('.dd-opt.active') || menu.querySelector('.dd-opt');
          if (active) active.focus();
        }
      });
      menu.addEventListener('click', (e) => {
        const opt = e.target.closest('.dd-opt');
        if (!opt) return;
        e.stopPropagation();
        input.value = opt.dataset.value || '';
        if (label) label.textContent = opt.textContent.trim();
        menu.querySelectorAll('.dd-opt').forEach((o) => o.classList.toggle('active', o === opt));
        setOpen(false);
        btn.focus();
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      dd.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setOpen(false);
          btn.focus();
          return;
        }
        if (!dd.classList.contains('open')) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            btn.click();
          }
          return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const opts = Array.from(menu.querySelectorAll('.dd-opt'));
          const at = opts.indexOf(document.activeElement);
          if (e.key === 'ArrowDown') {
            (opts[at + 1] || opts[0] || btn).focus();
          } else {
            (at <= 0 ? opts[opts.length - 1] : opts[at - 1] || btn).focus();
          }
        }
      });
    });

    root.querySelectorAll('[data-numfield]').forEach((field) => {
      if (field.dataset.ready) return;
      field.dataset.ready = '1';
      const input = field.querySelector('input');
      if (!input) return;
      const thisYear = new Date().getFullYear();
      field.querySelectorAll('[data-step]').forEach((b) => {
        b.addEventListener('click', () => {
          const min = Number(input.min) || 1895;
          const max = Number(input.max) || 2035;
          const base = input.value === '' ? thisYear : (Number(input.value) || thisYear);
          const next = Math.max(min, Math.min(max, base + Number(b.dataset.step)));
          input.value = String(next);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
      });
    });
  }

  function posterImg(url, alt, cls) {
    if (!url) return `<div class="img-ph ${cls || ''}" role="img" aria-label="${esc(alt || '')}"></div>`;
    return `<img class="${cls || ''}" loading="lazy" src="${esc(url)}" alt="${esc(alt || '')}" draggable="false">`;
  }

  /* «Джон де Ланси» reads as «ДЛ», not «ДД». */
  function personInitials(name) {
    const words = String(name || '').trim().split(/\s+/)
      .filter((w) => w && !/^(?:де|да|ди|ла|ле|ван|фон|дер|дель|аль|эль|of|the|de|da|di|la|le|van|von|der|al)$/i.test(w));
    return words.slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || '?';
  }

  function typeWord(item) {
    const t = Number(item && item.type);
    if (t === 2) return 'мультфильм';
    if (t === 3) return 'сериал';
    if (t === 4) return 'аниме';
    return 'фильм';
  }

  function card(item, opts = {}) {
    const fav = Store.isFavorite(item.id);
    const pct = opts.progress ? progressPercent(opts.progress) : 0;
    const sub = [item.year, item.quality].filter(Boolean).join(' · ');
    const title = item.name || item.title || '';
    return `
      <div class="card" role="button" tabindex="0" data-id="${esc(item.id)}" data-title="${esc(title)}" data-poster="${esc(item.poster || '')}" data-year="${esc(item.year || '')}" data-type="${esc(item.type || 0)}" data-action="open">
        <div class="card-poster">
          ${posterImg(item.poster, title)}
          ${item.quality ? `<span class="card-badge quality">${esc(item.quality)}</span>` : ''}
          ${opts.remove
            ? `<button class="card-x" data-action="unfav" data-id="${esc(item.id)}" title="Убрать из избранного" aria-label="Убрать из избранного"><svg class="icon sm"><use href="#i-close"/></svg></button>`
            : `<button class="card-fav ${fav ? 'on' : ''} ${item.quality ? 'quality-offset' : ''}" data-action="fav" data-id="${esc(item.id)}" title="В избранное">${icon('heart', 'sm')}</button>`}
          ${pct ? `<div class="card-progress"><i style="width:${pct}%"></i></div>` : ''}
        </div>
        <div class="card-title">${esc(title)}</div>
        <div class="card-sub">${esc(sub)}${item.serial_status ? ' · ' + esc(item.serial_status) : ''}</div>
      </div>`;
  }

  function rowSection(title, items, opts = {}) {
    if (!items || !items.length) return '';
    const more = opts.more ? `<button class="section-more" data-action="more" data-href="${esc(opts.more)}">Смотреть все${icon('chevron-right', 'sm')}</button>` : '';
    return `
      <section class="row-block">
        <div class="section-head"><div class="section-title">${esc(title)}</div>${more}</div>
        <div class="row-scroll">${items.map((it) => card(it, opts)).join('')}</div>
      </section>`;
  }

  function skeletonHome() {
    const row = `
      <section class="row-block">
        <div class="section-head"><div class="skeleton" style="width:180px;height:20px"></div></div>
        <div class="sk-row">${Array.from({ length: 8 }).map(() => `<div class="sk-card"><div class="skeleton sk-poster"></div><div class="skeleton sk-line"></div><div class="skeleton sk-line short"></div></div>`).join('')}</div>
      </section>`;
    return `<div class="page"><div class="skeleton" style="height:280px;border-radius:16px;margin-bottom:26px"></div><div class="rows">${row}${row}${row}</div></div>`;
  }

  function skeletonGrid() {
    return `<div class="page"><div class="skeleton" style="width:240px;height:32px;margin-bottom:24px"></div><div class="grid">${Array.from({ length: 18 }).map(() => `<div class="sk-card"><div class="skeleton sk-poster"></div><div class="skeleton sk-line"></div></div>`).join('')}</div></div>`;
  }

  /* ----------------------------------------------------------------- home */

  async function renderHome(token) {
    setView(skeletonHome());
    const rows = [
      { title: 'Новинки', url: '/list/categories?category=all&sort=updated&limit=24', more: '#/catalog/all?sort=updated' },
      { title: 'Популярное', url: '/list/categories?category=all&sort=popular&limit=24', more: '#/catalog/all?sort=popular' },
      { title: 'Зарубежные фильмы', url: '/list?type=film&last=true&limit=24&exceptCountry=' + encodeURIComponent('Россия'), more: '#/catalog/films?exceptCountry=' + encodeURIComponent('Россия') },
      { title: 'Зарубежные сериалы', url: '/list?type=serial&last=true&limit=24&exceptCountry=' + encodeURIComponent('Россия'), more: '#/catalog/series?exceptCountry=' + encodeURIComponent('Россия') },
      { title: 'Российские фильмы', url: '/list?type=film&last=true&limit=24&country=' + encodeURIComponent('Россия'), more: '#/catalog/films?country=' + encodeURIComponent('Россия') },
      { title: 'Российские сериалы', url: '/list?type=serial&last=true&limit=24&country=' + encodeURIComponent('Россия'), more: '#/catalog/series?country=' + encodeURIComponent('Россия') },
      { title: 'Мультфильмы', url: '/list/categories?category=cartoons&limit=24', more: '#/catalog/cartoons' }
    ];

    const settled = await Promise.allSettled(rows.map((r) => api(r.url)));
    if (token !== routeToken) return;

    const data = settled.map((s, i) => ({ ...rows[i], items: s.status === 'fulfilled' && Array.isArray(s.value) ? s.value : [] }));
    const heroItem = (data[0].items && data[0].items[0]) || null;
    const heroInfo = heroItem ? await api('/info/' + heroItem.id).catch(() => null) : null;
    if (token !== routeToken) return;

    const heroGenres = (heroInfo && heroInfo.info && heroInfo.info.genre) || [];
    const heroDesc = (heroInfo && heroInfo.info && heroInfo.info.description) || heroItem?.origin_name || '';

    const hero = heroItem ? `
      <div class="hero fx-host" data-fx-surface>
        <div class="hero-bg" style="background-image:url('${esc(heroItem.poster)}')"></div>
        <div class="hero-shade"></div>
        <canvas class="fx-surface" aria-hidden="true"></canvas>
        <div class="hero-inner">
          <div class="tilt-card">
            ${posterImg(heroItem.poster, heroItem.name, 'hero-poster')}
            <span class="tilt-glare"></span>
          </div>
          <div class="hero-info">
            <div class="hero-kicker">Новинка · ${esc(typeWord(heroItem))}</div>
            <h1 class="hero-title">${esc(heroItem.name)}</h1>
            <div class="hero-meta">
              ${heroItem.year ? `<span>${heroItem.year}</span>` : ''}
              ${heroItem.quality ? `<span>${esc(heroItem.quality)}</span>` : ''}
              ${heroItem.kp_rating ? `<span>КП ${heroItem.kp_rating}</span>` : ''}
              ${heroItem.imdb_rating ? `<span>IMDb ${heroItem.imdb_rating}</span>` : ''}
              ${heroGenres.length ? `<span>${esc(heroGenres.slice(0, 3).join(' · '))}</span>` : ''}
              ${heroItem.serial_status ? `<span>${esc(heroItem.serial_status)}</span>` : ''}
            </div>
            <div class="hero-desc">${esc(heroDesc)}</div>
            <div class="hero-actions">
              <span class="star-border"><button class="btn primary" data-action="play" data-id="${esc(heroItem.id)}">${icon('play', 'sm')}Смотреть</button></span>
              <button class="btn" data-action="open" data-id="${esc(heroItem.id)}">Подробнее</button>
            </div>
          </div>
        </div>
      </div>` : '';

    const cont = Store.continueWatching();
    const contRow = cont.length ? `
      <section class="row-block">
        <div class="section-head"><div class="section-title">Продолжить просмотр</div>
          <button class="section-more" data-action="more" data-href="#/library">Все${icon('chevron-right', 'sm')}</button></div>
        <div class="row-scroll">
          ${cont.map((p) => `
            <div class="card" role="button" tabindex="0" data-action="open" data-id="${esc(p.id)}" data-continue data-cont-id="${esc(p.id)}" data-cont-season="${esc(p.season || '')}" data-cont-episode="${esc(p.episode || '')}" data-cont-title="${esc(p.episodeTitle || '')}">
              <div class="card-poster">
                ${posterImg(p.poster, p.title)}
                <button class="card-x" data-action="forget" data-id="${esc(p.id)}" title="Убрать из продолжения" aria-label="Убрать из продолжения"><svg class="icon sm"><use href="#i-close"/></svg></button>
                <div class="card-progress"><i style="width:${progressPercent(p)}%"></i></div>
              </div>
              <div class="card-title">${esc(p.title)}</div>
              ${(p.episode || p.episodeTitle) ? `<div class="card-sub" data-cont-sub>${esc([
                p.episode ? 'Серия ' + p.episode : '',
                p.episodeTitle || ''
              ].filter(Boolean).join(' · '))}</div>` : ''}
            </div>`).join('')}
        </div>
      </section>` : '';

    setView(`<div class="page">${hero}<div class="rows">${contRow}${data.map((r) => rowSection(r.title, r.items, { more: r.more })).join('')}</div></div>`);
    hydrateContinueTitles().catch(() => {});
  }

  /* -------------------------------------------------------------- catalog */

  const catalogCache = {};

  /* ------------------------------------------------------------ masterpiece */
  /* The catalogue has no "best of" flag, and a plain rating filter drops
     Менталист (8.1) while letting remakes of old classics in. So the shelf is
     a hand-written list of names with their release year; each name is
     resolved through /search once and cached, which keeps the ids out of the
     source and survives catalogue re-imports. */
  const MASTERPIECE_GENRE = 'Шедевр';
  const MASTERPIECE_KEY = 'nitrate.masterpieces.v1';
  const MASTERPIECE_TTL = 14 * 24 * 60 * 60 * 1000;
  const MASTERPIECE_LIST = [
    ['serial', 'Во все тяжкие', 2008],
    ['serial', 'Клан Сопрано', 1999],
    ['serial', 'Декстер', 2006],
    ['serial', 'Доктор Хаус', 2004],
    ['serial', 'Менталист', 2008],
    ['serial', 'Сверхъестественное', 2005],
    ['serial', 'Игра престолов', 2011],
    ['serial', 'Прослушка', 2002],
    ['serial', 'Настоящий детектив', 2014],
    ['serial', 'Чернобыль', 2019],
    ['serial', 'Лучше звоните Солу', 2015],
    ['serial', 'Шерлок', 2010],
    ['serial', 'Твин Пикс', 1990],
    ['serial', 'Секретные материалы', 1993],
    ['serial', 'Теория большого взрыва', 2007],
    ['serial', 'Друзья', 1994],
    ['serial', 'Как я встретил вашу маму', 2005],
    ['serial', 'Клиника', 2001],
    ['serial', 'Офис', 2005],
    ['serial', 'Сообщество', 2009],
    ['serial', 'Кремниевая долина', 2014],
    ['serial', 'Карточный домик', 2013],
    ['serial', 'Форс-мажоры', 2011],
    ['serial', 'Бесстыжие', 2011],
    ['serial', 'Викинги', 2013],
    ['serial', 'Острые козырьки', 2013],
    ['serial', 'Мир Дикого запада', 2016],
    ['serial', 'Тьма', 2017],
    ['serial', 'Очень странные дела', 2016],
    ['serial', 'Аббатство Даунтон', 2010],
    ['serial', 'Пацаны', 2019],
    ['serial', 'Наследники', 2018],
    ['serial', 'Разделение', 2022],
    ['serial', 'Одни из нас', 2023],
    ['serial', 'Дом Дракона', 2022],
    ['serial', 'Игра в кальмара', 2021],
    ['serial', 'Мандалорец', 2019],
    ['serial', 'Ведьмак', 2019],
    ['serial', 'Бумажный дом', 2017],
    ['serial', 'Ходячие мертвецы', 2010],
    ['film', 'Побег из Шоушенка', 1994],
    ['film', 'Крёстный отец', 1972],
    ['film', 'Тёмный рыцарь', 2008],
    ['film', 'Криминальное чтиво', 1994],
    ['film', 'Форрест Гамп', 1994],
    ['film', 'Список Шиндлера', 1993],
    ['film', 'Бойцовский клуб', 1999],
    ['film', 'Начало', 2010],
    ['film', 'Матрица', 1999],
    ['film', 'Интерстеллар', 2014],
    ['film', 'Властелин колец: Братство кольца', 2001],
    ['film', 'Зелёная миля', 1999],
    ['film', 'Гладиатор', 2000],
    ['film', 'Отступники', 2006],
    ['film', 'Леон', 1994],
    ['film', 'Престиж', 2006],
    ['film', 'Молчание ягнят', 1991],
    ['film', 'Семь', 1995],
    ['film', 'Джанго освобождённый', 2012],
    ['film', 'Остров проклятых', 2010],
    ['film', 'Иван Васильевич меняет профессию', 1973],
    ['film', 'Служебный роман', 1977],
    ['film', 'Москва слезам не верит', 1980],
    ['film', 'Белое солнце пустыни', 1970],
    ['film', 'Операция «Ы» и другие приключения Шурика', 1965]
  ];

  /* Exact name (or original title) first, then a prefix match. The year hint
     separates a classic from its remake: "Крёстный отец" 1972 is not the 2022
     film, "Служебный роман" 1977 is not the 2026 one. */
  async function resolveMasterpiece(entry) {
    const kind = entry[0];
    const name = entry[1];
    const year = Number(entry[2]) || 0;
    const res = await api('/search?q=' + encodeURIComponent(name)).catch(() => null);
    const list = (res && Array.isArray(res.items)) ? res.items : [];
    const wanted = normName(name);
    const pool = list.filter((x) => (kind === 'serial' ? Number(x.type) === 3 : Number(x.type) !== 3));
    const exact = pool.filter((x) => normName(x.name) === wanted || normName(x.origin_name) === wanted);
    const loose = pool.filter((x) => normName(x.name).indexOf(wanted) === 0);
    const candidates = exact.length ? exact : loose;
    const ranked = candidates
      .map((x) => ({ x, diff: year ? Math.abs((Number(x.year) || 0) - year) : 0 }))
      .filter((s) => !year || s.diff <= 1)
      .sort((a, b) => (a.diff - b.diff) || ((Number(b.x.imdb_rating) || 0) - (Number(a.x.imdb_rating) || 0)));
    return ranked.length ? ranked[0].x : null;
  }

  function masterpieceCached() {
    try {
      const raw = JSON.parse(localStorage.getItem(MASTERPIECE_KEY) || 'null');
      if (!raw || raw.v !== 1 || !Array.isArray(raw.items) || !raw.items.length) return null;
      if (Date.now() - Number(raw.at || 0) > MASTERPIECE_TTL) return null;
      return raw.items;
    } catch {
      return null;
    }
  }

  let masterpiecePending = null;
  let masterpieceListeners = [];
  let masterpieceSoFar = [];

  /* Resolving the whole shelf takes a few seconds on a cold cache, so callers
     can subscribe and paint the cards that are already known. */
  function masterpieceItems(onBatch) {
    const cached = masterpieceCached();
    if (cached) {
      if (onBatch) onBatch(cached);
      return Promise.resolve(cached);
    }
    if (onBatch) masterpieceListeners.push(onBatch);
    if (masterpiecePending) return masterpiecePending;
    masterpieceSoFar = [];
    const notify = () => {
      const snapshot = masterpieceSoFar.slice();
      masterpieceListeners.forEach((fn) => { try { fn(snapshot); } catch {} });
    };
    masterpiecePending = (async () => {
      const seen = new Set();
      for (let i = 0; i < MASTERPIECE_LIST.length; i += 6) {
        const chunk = await Promise.all(MASTERPIECE_LIST.slice(i, i + 6).map(resolveMasterpiece));
        chunk.forEach((item) => {
          if (!item || item.id == null || seen.has(String(item.id))) return;
          seen.add(String(item.id));
          masterpieceSoFar.push({
            id: item.id,
            type: item.type,
            name: item.name,
            origin_name: item.origin_name,
            poster: item.poster,
            year: item.year,
            quality: item.quality,
            serial_status: item.serial_status,
            imdb_rating: item.imdb_rating,
            kp_rating: item.kp_rating
          });
        });
        notify();
      }
      if (masterpieceSoFar.length) {
        try {
          localStorage.setItem(MASTERPIECE_KEY, JSON.stringify({ v: 1, at: Date.now(), items: masterpieceSoFar }));
        } catch {}
      }
      return masterpieceSoFar.slice();
    })().finally(() => {
      masterpiecePending = null;
      masterpieceListeners = [];
    });
    return masterpiecePending;
  }

  async function renderCatalog(categoryKey, params, token) {
    const category = CATEGORIES[categoryKey] ? categoryKey : 'films';
    const meta = CATEGORIES[category];
    const facetsData = await loadFacets().catch(() => ({ genres: [], countries: [] }));
    if (token !== routeToken) return;

    const filters = {
      genre: params.get('genre') || '',
      country: params.get('country') || '',
      exceptCountry: params.get('exceptCountry') || '',
      yearFrom: params.get('yearFrom') || '',
      yearTo: params.get('yearTo') || '',
      quality: params.get('quality') || '',
      sort: params.get('sort') || 'popular'
    };

    setView(`
      <div class="page">
        <div class="page-head">
          <div>
            <h1 class="page-title">${esc(meta.title)}</h1>
          </div>
        </div>
        <div class="chips" style="margin-bottom:16px">
          ${Object.entries(CATEGORIES).map(([k, v]) => `<button class="chip ${k === category && filters.genre !== MASTERPIECE_GENRE ? 'active' : ''}" data-action="category" data-key="${k}">${esc(v.title)}</button>`).join('')}
          <button class="chip ${filters.genre === MASTERPIECE_GENRE ? 'active' : ''}" data-action="masterpieces">Шедевр</button>
        </div>
        <div class="filters">
          ${ddSelect({ filter: 'genre', value: filters.genre, options: [['', 'Все жанры'], [MASTERPIECE_GENRE, MASTERPIECE_GENRE], ...facetsData.genres.map((g) => [g, g])] })}
          ${ddSelect({ filter: 'country', value: filters.country, options: [['', 'Все страны'], ...facetsData.countries.map((c) => [c, c])] })}
          ${ddSelect({ filter: 'sort', value: filters.sort, options: SORTS })}
          ${ddSelect({ filter: 'quality', value: filters.quality, options: [['', 'Любое качество'], ...['4K', 'FHD', 'HD', 'SD'].map((q) => [q, q])] })}
          <div class="year-range">
            ${numField({ filter: 'yearFrom', placeholder: 'Год от', min: 1895, max: 2035, value: filters.yearFrom })}
            <span>—</span>
            ${numField({ filter: 'yearTo', placeholder: 'до', min: 1895, max: 2035, value: filters.yearTo })}
          </div>
          <button class="btn small" data-action="reset-filters">Сбросить</button>
        </div>
        <div id="catalog-grid" class="grid"></div>
        <div id="catalog-more" style="text-align:center;margin-top:26px"></div>
      </div>`);

    const grid = document.getElementById('catalog-grid');
    const moreBox = document.getElementById('catalog-more');
    const cacheKey = category + '?' + new URLSearchParams(filters).toString();
    let page = 1;
    let loading = false;
    let queuedReset = false;

    async function loadPage(reset) {
      if (loading) {
        if (reset) queuedReset = true;
        return;
      }
      loading = true;
      if (reset) {
        page = 1;
        grid.innerHTML = Array.from({ length: 12 }).map(() => `<div class="sk-card"><div class="skeleton sk-poster"></div><div class="skeleton sk-line"></div></div>`).join('');
        moreBox.innerHTML = '';
      } else {
        moreBox.innerHTML = '<div class="spinner" style="margin:0 auto"></div>';
      }
      try {
        /* The curated shelf ignores the catalogue query: there is no genre,
           country or quality that describes it. */
        if (filters.genre === MASTERPIECE_GENRE) {
          const paint = (items) => {
            /* No route guard here: a paint that lands after the user left only
               writes into a detached grid, while dropping it would leave the
               cached view frozen on the batches that happened to arrive first. */
            const seriesList = items.filter((x) => Number(x.type) === 3);
            const filmList = items.filter((x) => Number(x.type) !== 3);
            const block = (label, list) => list.length
              ? '<div class="mp-block"><div class="section-head"><div class="section-title">' + label +
                '</div><span class="mp-count">' + list.length + '</span></div><div class="grid">' +
                list.map((it) => card(it)).join('') + '</div></div>'
              : '';
            const body = block('Сериалы', seriesList) + block('Фильмы', filmList);
            grid.innerHTML = '<div class="mp-note">Отобрано вручную: культовые сериалы и фильмы. ' +
              'Остальные фильтры на эту подборку не влияют.</div>' +
              (body || '<div class="empty" style="grid-column:1/-1"><div class="empty-title">Не удалось собрать подборку</div><div class="empty-sub">Проверьте соединение и откройте раздел снова</div></div>');
            collectFxSurfaces();
          };
          const items = await masterpieceItems(paint);
          if (token !== routeToken) return;
          paint(items);
          moreBox.innerHTML = '';
          return;
        }
        const qs = new URLSearchParams();
        qs.set('page', page);
        qs.set('limit', 30);
        qs.set('sort', filters.sort);
        if (filters.genre) qs.set('genre', filters.genre);
        if (filters.country) qs.set('country', filters.country);
        if (filters.exceptCountry) qs.set('exceptCountry', filters.exceptCountry);
        if (filters.yearFrom) qs.set('yearFrom', filters.yearFrom);
        if (filters.yearTo) qs.set('yearTo', filters.yearTo);
        if (filters.quality) qs.set('quality', filters.quality);
        const sep = meta.url.includes('?') ? '&' : '?';
        const items = await api(meta.url + sep + qs.toString());
        if (token !== routeToken) return;
        const list = Array.isArray(items) ? items : [];
        catalogCache[cacheKey] = { items: (catalogCache[cacheKey]?.items || []).concat(list), page };
        if (reset) grid.innerHTML = '';
        if (!list.length && page === 1) {
          grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="empty-title">Ничего не найдено</div><div class="empty-sub">Попробуйте изменить фильтры</div></div>`;
        } else {
          grid.insertAdjacentHTML('beforeend', list.map((it) => card(it)).join(''));
        }
        moreBox.innerHTML = list.length >= 30 ? `<button class="btn" data-action="load-more">Показать ещё</button>` : '';
        page += 1;
      } catch (err) {
        moreBox.innerHTML = `<div class="empty"><div class="empty-title">Ошибка загрузки</div><div class="empty-sub">${esc(err.message)}</div></div>`;
      } finally {
        loading = false;
        if (queuedReset) {
          queuedReset = false;
          if (token === routeToken) loadPage(true);
        }
      }
    }

    moreBox.addEventListener('click', (e) => {
      if (e.target.closest('[data-action="load-more"]')) loadPage(false);
    });

    view.querySelectorAll('[data-filter]').forEach((el) => {
      const apply = () => {
        const key = el.dataset.filter;
        filters[key] = el.value.trim();
        if (key === 'yearFrom' || key === 'yearTo') {
          const n = Number(filters[key]);
          if (filters[key] && (n < 1895 || n > 2035)) return;
        }
        const next = new URLSearchParams();
        Object.entries(filters).forEach(([k, v]) => { if (v) next.set(k, v); });
        history.replaceState(null, '', '#/catalog/' + category + (next.toString() ? '?' + next.toString() : ''));
        loadPage(true);
      };
      el.addEventListener('change', apply);
      if (el.type === 'number') {
        let timer;
        el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(apply, 700); });
      }
    });

    await loadPage(true);
  }

  /* --------------------------------------------------------------- search */

  let searchTimer = null;

  async function renderSearch(params, token) {
    const q = params.get('q') || '';
    const mode = params.get('mode') === 'actors' ? 'actors' : 'titles';
    setView(`
      <div class="page">
        <div class="page-head"><div><h1 class="page-title">Поиск</h1><div class="page-sub">Фильмы, сериалы и актёры</div></div></div>
        <div class="search-bar">
          <input id="search-input" type="search" placeholder="Название фильма, сериала или актёра…" value="${esc(q)}" autocomplete="off" spellcheck="false">
        </div>
        <div class="search-hint">Enter — искать · Esc — очистить</div>
        <div class="search-tabs">
          <button class="chip ${mode === 'titles' ? 'active' : ''}" data-action="search-mode" data-key="titles">Фильмы и сериалы</button>
          <button class="chip ${mode === 'actors' ? 'active' : ''}" data-action="search-mode" data-key="actors">Актёры</button>
        </div>
        <div id="search-results"></div>
      </div>`);

    const input = document.getElementById('search-input');
    const results = document.getElementById('search-results');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    input.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => run(input.value.trim()), 400);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(searchTimer);
        run(input.value.trim(), true);
      }
      if (e.key === 'Escape') {
        input.value = '';
        run('');
      }
    });

    async function run(query, push = false) {
      history.replaceState(null, '', '#/search?q=' + encodeURIComponent(query) + (mode === 'actors' ? '&mode=actors' : ''));
      if (!query) {
        results.innerHTML = `<div class="empty"><div class="empty-title">Начните вводить запрос</div><div class="empty-sub">Например: «Матрица», «Дюна», «Киану Ривз»</div></div>`;
        return;
      }
      results.innerHTML = `<div class="grid">${Array.from({ length: 8 }).map(() => `<div class="sk-card"><div class="skeleton sk-poster"></div><div class="skeleton sk-line"></div></div>`).join('')}</div>`;
      try {
        if (mode === 'actors') {
          const data = await api('/search?type=actors&q=' + encodeURIComponent(query));
          if (token !== routeToken) return;
          const actors = (data && data.actors) || [];
          results.innerHTML = actors.length ? `<div class="actors-grid">${actors.map((a) => `
            <div class="actor-card" role="button" tabindex="0" data-action="person" data-id="${esc(a.id)}">
              ${posterImg(a.avatar_url || a.photo_url || a.profile_url, a.name, 'actor-photo')}
              <div><div class="actor-name">${esc(a.name)}</div><div class="card-sub">${esc(a.name_language || '')}</div></div>
            </div>`).join('')}</div>` : `<div class="empty"><div class="empty-title">Актёры не найдены</div></div>`;
        } else {
          const data = await api('/search?q=' + encodeURIComponent(query));
          if (token !== routeToken) return;
          const items = (data && data.items) || [];
          results.innerHTML = items.length
            ? `<div class="page-sub" style="margin-bottom:16px">Найдено: ${data.totalCount || items.length}</div><div class="grid">${items.map((it) => card(it)).join('')}</div>`
            : `<div class="empty"><div class="empty-title">Ничего не найдено</div><div class="empty-sub">Попробуйте другое название</div></div>`;
        }
      } catch (err) {
        results.innerHTML = `<div class="empty"><div class="empty-title">Ошибка поиска</div><div class="empty-sub">${esc(err.message)}</div></div>`;
      }
    }

    run(q);
  }

  /* ---------------------------------------------------------------- title */

  /* Warm DNS/TLS to the media host while the user is still reading the title
     page (or while the account is being asked for the resume position), so the
     click on Play does not pay a handshake before the first frame. */
  const warmedStreams = new Set();

  function warmStream(playlist, episode) {
    try {
      const streams = (episode && episode.streams) || (playlist && playlist.streams) || {};
      const url = streams.hls || streams.dash_vp9 || streams.dash_av1;
      if (!url || warmedStreams.has(url)) return;
      if (warmedStreams.size > 60) warmedStreams.clear();
      warmedStreams.add(url);
      fetch(url, { mode: 'no-cors', cache: 'force-cache' }).catch(() => {});
    } catch {
      /* warming is best effort and must never break navigation */
    }
  }

  async function renderTitle(id, token) {
    setView(`<div class="page"><div class="skeleton" style="height:420px;border-radius:16px"></div></div>`);
    let info;
    let playlist = null;
    try {
      [info, playlist] = await Promise.all([
        api('/info/' + encodeURIComponent(id)),
        api('/playlist?id=' + encodeURIComponent(id)).catch(() => null)
      ]);
    } catch (err) {
      setView(`<div class="page"><div class="empty"><div class="empty-title">Не удалось загрузить</div><div class="empty-sub">${esc(err.message)}</div></div></div>`);
      return;
    }
    if (token !== routeToken) return;

    Store.addHistory({ id: info.id, title: info.name, poster: info.poster, year: info.year, type: info.type });

    /* Pull the position from the phone before painting the resume state. */
    await officialSyncTitle(info.id, { id: info.id, title: info.name, poster: info.poster, year: info.year, type: info.type });
    if (token !== routeToken) return;

    const details = info.info || {};
    const isSeries = !!(playlist && Array.isArray(playlist.seasons) && playlist.seasons.length);
    const genres = (details.genre || []).join(', ');
    const countries = (details.country || []).join(', ');
    const actors = rankCast((info.people && info.people.actors) || []);
    const directors = (info.people && info.people.directors) || [];
    const saved = Store.progressFor(info.id);
    /* Resolve the IMDb graph, the episode list and the billing block of the
       episode the Play button will open, while the user is still reading the
       page. The player's cast tab is then already full when it opens. */
    if (window.NitrateCast) {
      const warmTarget = isSeries
        ? {
            season: saved && saved.season ? saved.season : playlist.seasons[0].season,
            episode: saved && saved.season ? saved.episode : (playlist.seasons[0].episodes[0] || {}).episode
          }
        : {};
      window.NitrateCast.warm({ id: info.id, title: info.name, originName: info.origin_name, year: info.year, isSeries, ...warmTarget });
    }
    /* Warm the media host while the user is still reading the page, so the
       click on Play does not pay DNS + TLS before the first segment. */
    if (isSeries) {
      const target = saved && saved.season ? findEpisode(playlist, saved.season, saved.episode) : null;
      warmStream(playlist, target ? target.obj : (playlist.seasons[0].episodes[0] || null));
    } else {
      warmStream(playlist, null);
    }
    const fav = Store.isFavorite(info.id);

    let watchLabel = 'Смотреть';
    if (isSeries) {
      if (saved && saved.season) watchLabel = `Продолжить S${saved.season} E${saved.episode}`;
      else {
        const first = playlist.seasons[0];
        watchLabel = `Смотреть S${first.season} E${(first.episodes[0] || {}).episode_label || '1'}`;
      }
    } else if (saved && progressPercent(saved) > 2 && progressPercent(saved) < 96) {
      watchLabel = 'Продолжить';
    }

    const seasonsHtml = isSeries ? renderSeasons(playlist, info) : '';
    const partsIds = (info.parts || []).filter((p) => String(p) !== String(info.id)).slice(0, 10);

    setView(`
      <div class="title-page">
        <div class="title-hero fx-host" data-fx-surface>
          <div class="title-hero-bg" style="background-image:url('${esc(info.poster)}')"></div>
          <div class="title-hero-shade"></div>
          <canvas class="fx-surface" aria-hidden="true"></canvas>
          <div class="title-hero-inner">
            <div class="tilt-card title-tilt">
              ${posterImg(info.poster, info.name, 'title-poster')}
              <span class="tilt-glare"></span>
            </div>
            <div class="title-info">
              <h1 class="title-name">${esc(info.name)}</h1>
              ${info.origin_name ? `<div class="title-origin">${esc(info.origin_name)}</div>` : ''}
              <div class="meta-row">
                ${info.year ? `<span class="meta-pill">${info.year}</span>` : ''}
                ${info.kp_rating ? `<span class="meta-pill rating">КП ${info.kp_rating}</span>` : ''}
                ${info.imdb_rating ? `<span class="meta-pill imdb">IMDb ${info.imdb_rating}</span>` : ''}
                ${info.quality ? `<span class="meta-pill quality">${esc(info.quality)}</span>` : ''}
                ${details.age ? `<span class="meta-pill">${esc(details.age)}+</span>` : ''}
                ${isSeries ? `<span class="meta-pill">${playlist.seasons.length} ${plural(playlist.seasons.length, 'сезон', 'сезона', 'сезонов')}</span>` : ''}
                ${info.serial_status ? `<span class="meta-pill">${esc(info.serial_status)}</span>` : ''}
              </div>
              <div class="title-desc">${esc(cleanDescription(details.description))}</div>
              <div class="title-actions">
                <span class="star-border"><button class="btn primary" data-action="title-play" data-id="${esc(info.id)}">${icon('play', 'sm')}${esc(watchLabel)}</button></span>
                <button class="btn ${fav ? 'active' : ''}" data-action="title-fav" data-id="${esc(info.id)}">${icon('heart', 'sm')}${fav ? 'В избранном' : 'В избранное'}</button>
                ${details.trailer && details.trailer[0] && details.trailer[0].page ? `<button class="btn ghost" data-action="trailer" data-href="${esc(details.trailer[0].page)}">Трейлер${icon('external', 'sm')}</button>` : ''}
              </div>
            </div>
          </div>
        </div>
        <div class="title-body">
          <div class="title-main">
            ${seasonsHtml}
            ${actors.length ? `<section style="margin-top:30px"><div class="section-head"><div class="section-title">В ролях</div></div><div class="cast-row">${actors.slice(0, 40).map((a) => `
              <div class="cast-card" role="button" tabindex="0" data-action="person" data-id="${esc(a.id)}">
                <div class="cast-photo-wrap">
                  <span class="cast-initials" aria-hidden="true">${esc(personInitials(a.name))}</span>
                  ${posterImg(a.avatar_url || a.photo_url, a.name, 'cast-photo')}
                </div>
                <div class="cast-body">
                  <div class="cast-name">${esc(a.name)}</div>
                  ${a.characters && a.characters[0] ? `<div class="cast-role">${esc(a.characters[0])}</div>` : ''}
                </div>
              </div>`).join('')}</div></section>` : ''}
            <section id="parts-block" style="margin-top:26px"></section>
          </div>
          <aside class="title-side fx-host" data-fx-surface>
            <h3 class="side-title">О фильме</h3>
            <div class="kv">
              ${countries ? `<div class="kv-row"><div class="kv-key">Страна</div><div class="kv-val">${esc(countries)}</div></div>` : ''}
              ${genres ? `<div class="kv-row"><div class="kv-key">Жанр</div><div class="kv-val">${esc(genres)}</div></div>` : ''}
              ${details.time ? `<div class="kv-row"><div class="kv-key">Время</div><div class="kv-val">${esc(details.time)}</div></div>` : ''}
              ${directors.length ? `<div class="kv-row"><div class="kv-key">Режиссёр</div><div class="kv-val">${esc(directors.slice(0, 3).map((d) => d.name).join(', '))}</div></div>` : ''}
              ${details.premier_rus || details.premier ? `<div class="kv-row"><div class="kv-key">Премьера</div><div class="kv-val">${esc(details.premier_rus || details.premier)}</div></div>` : ''}
              ${info.views ? `<div class="kv-row"><div class="kv-key">Просмотры</div><div class="kv-val">${fmtViews(info.views)}</div></div>` : ''}
              ${info.id ? `<div class="kv-row"><div class="kv-key">ID</div><div class="kv-val">${esc(info.id)}</div></div>` : ''}
            </div>
          </aside>
        </div>
      </div>`);

    const mainPlay = () => {
      const savedEntry = Store.progressFor(info.id);
      if (isSeries) {
        const first = playlist.seasons[0];
        const season = savedEntry && savedEntry.season ? savedEntry.season : first.season;
        const epObj = savedEntry && savedEntry.season
          ? (findEpisode(playlist, savedEntry.season, savedEntry.episode) || { season, episode: savedEntry.episode })
          : { season: first.season, episode: (first.episodes[0] || {}).episode };
        openPlayer({
          id: info.id,
          title: info.name,
          originName: info.origin_name,
          poster: info.poster,
          year: info.year,
          type: info.type,
          cast: actors,
          playlist,
          season: epObj.season,
          episode: epObj.episode,
          position: savedEntry && String(savedEntry.season) === String(epObj.season) && String(savedEntry.episode) === String(epObj.episode) ? savedEntry.position : 0,
          ...trackPrefs(savedEntry)
        });
      } else {
        openPlayer({
          id: info.id,
          title: info.name,
          originName: info.origin_name,
          poster: info.poster,
          year: info.year,
          type: info.type,
          cast: actors,
          playlist,
          position: savedEntry && !savedEntry.season ? savedEntry.position : 0,
          ...trackPrefs(savedEntry)
        });
      }
    };

    view.querySelector('[data-action="title-play"]').onclick = mainPlay;
    view.querySelector('[data-action="title-fav"]').onclick = (e) => {
      const on = Store.toggleFavorite({ id: info.id, title: info.name, poster: info.poster, year: info.year, type: info.type });
      const btn = e.currentTarget;
      btn.classList.toggle('active', on);
      btn.innerHTML = icon('heart', 'sm') + (on ? 'В избранном' : 'В избранное');
    };

    if (isSeries) {
      view.querySelectorAll('[data-season]').forEach((btn) => {
        btn.onclick = () => {
          view.querySelectorAll('[data-season]').forEach((b) => b.classList.toggle('active', b === btn));
          const seasonNum = Number(btn.dataset.season);
          const season = playlist.seasons.find((s) => Number(s.season) === seasonNum);
          const box = document.getElementById('ep-grid');
          box.innerHTML = renderEpisodeCards(season, info);
          bindEpisodeClicks(season, info, playlist);
        };
      });
      bindEpisodeClicks(playlist.seasons[0], info, playlist);
    }

    if (partsIds.length) {
      Promise.all(partsIds.map((pid) => api('/info/' + pid).catch(() => null))).then((parts) => {
        if (token !== routeToken) return;
        const list = parts.filter(Boolean);
        const block = document.getElementById('parts-block');
        if (block && list.length) {
          block.innerHTML = rowSection('Из коллекции', list);
          enhanceRows();
          enhanceBits();
        }
      });
    }
  }

  function renderSeasons(playlist, info) {
    const seasons = [...playlist.seasons].sort((a, b) => Number(a.season) - Number(b.season));
    const saved = Store.progressFor(info.id);
    const activeSeason = saved && saved.season ? Number(saved.season) : Number(seasons[0].season);
    const current = seasons.find((s) => Number(s.season) === activeSeason) || seasons[0];
    return `
      <section class="episodes-block fx-host" data-fx-surface>
        <div class="section-head"><div class="section-title">Серии</div><div class="page-sub">${seasons.length} ${plural(seasons.length, 'сезон', 'сезона', 'сезонов')}</div></div>
        <div class="season-tabs">
          ${seasons.map((s) => `<button class="chip ${Number(s.season) === Number(current.season) ? 'active' : ''}" data-season="${esc(s.season)}">Сезон ${esc(s.season)}</button>`).join('')}
        </div>
        <div id="ep-grid" class="ep-grid">${renderEpisodeCards(current, info)}</div>
      </section>`;
  }

  function renderEpisodeCards(season, info) {
    if (!season) return '';
    const eps = [...season.episodes].sort((a, b) => Number(a.episode) - Number(b.episode));
    return eps.map((ep) => {
      const prog = Store.progressForEpisode(info.id, season.season, ep.episode);
      const position = Number(prog && prog.position) || 0;
      const duration = Number(prog && prog.duration) || 0;
      /* A manual mark wins over the position heuristic, so a finished episode
         can be put back to unwatched without rewinding the progress bar. */
      const flag = Store.watchedFlag(info.id, season.season, ep.episode);
      const watched = flag === null
        ? position > 20 || (duration > 0 && position / duration >= 0.05)
        : flag;
      const label = ep.episode_label || ep.episode;
      const title = episodeDisplayName(ep.name || ep.title || '', label);
      const mins = ep.duration ? Math.round(ep.duration / 60) : null;
      return `
        <div class="ep${watched ? ' watched' : ''}" role="button" tabindex="0" data-action="episode" data-season="${esc(season.season)}" data-episode="${esc(ep.episode)}">
          <div class="ep-num">${esc(label)}</div>
          <div class="ep-info" style="flex:1;min-width:0">
            <div class="ep-name">${esc(title)}</div>
            <div class="ep-sub">${mins ? mins + ' мин' : ''}</div>
          </div>
          <button class="ep-mark${watched ? ' on' : ''}" type="button" data-ep-mark="${esc(ep.episode)}" aria-pressed="${watched}" title="${watched ? 'Просмотрено' : 'Отметить просмотренной'}" aria-label="${watched ? 'Просмотрено' : 'Отметить просмотренной'}">
            <svg class="icon sm" aria-hidden="true"><use href="#i-check"/></svg>
          </button>
        </div>`;
    }).join('');
  }

  function bindEpisodeClicks(season, info, playlist) {
    if (!season) return;
    view.querySelectorAll('#ep-grid [data-ep-mark]').forEach((mark) => {
      mark.onclick = (ev) => {
        ev.stopPropagation();
        const card = mark.closest('.ep');
        const s = Number(card && card.dataset.season);
        const e = Number(card && card.dataset.episode);
        const next = !mark.classList.contains('on');
        Store.setEpisodeWatched(info.id, s, e, next);
        mark.classList.toggle('on', next);
        mark.setAttribute('aria-pressed', String(next));
        mark.title = next ? 'Просмотрено' : 'Отметить просмотренной';
        mark.setAttribute('aria-label', mark.title);
        if (card) card.classList.toggle('watched', next);
      };
    });
    view.querySelectorAll('#ep-grid [data-action="episode"]').forEach((el) => {
      el.onclick = () => {
        const s = Number(el.dataset.season);
        const e = Number(el.dataset.episode);
        const prog = Store.progressForEpisode(info.id, s, e);
        openPlayer({
          id: info.id,
          title: info.name,
          originName: info.origin_name,
          poster: info.poster,
          year: info.year,
          type: info.type,
          cast: rankCast((info.people && info.people.actors) || []),
          playlist,
          season: s,
          episode: e,
          position: prog ? prog.position : 0,
          ...trackPrefs(prog)
        });
      };
    });
  }

  function findEpisode(playlist, season, episode) {
    const list = [];
    (playlist.seasons || []).forEach((s) => (s.episodes || []).forEach((e) => list.push({ season: s.season, episode: e.episode, obj: e })));
    return list.find((x) => Number(x.season) === Number(season) && Number(x.episode) === Number(episode)) || null;
  }

  /* ---------------------------------------------------------------- person */

  /* The catalogue API knows how many titles a person is credited in, but it
     never returns the list itself (all /person/{id}/… sub-routes are blocked).
     We rebuild it from Wikidata credits and keep only titles that actually
     exist in our catalogue, matched by name (ru/en) and year. */
  const personProjects = new Map();
  const personProjectsPending = new Map();
  const personFailures = new Map();
  const PERSON_CACHE_KEY = 'nitrate.personProjects.v1';
  const PERSON_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
  const PERSON_FAILURE_TTL = 5 * 60 * 1000;
  const PERSON_CACHE_MAX = 150;

  function loadPersonCache() {
    try {
      const obj = JSON.parse(localStorage.getItem(PERSON_CACHE_KEY) || 'null');
      if (!obj || obj.v !== 1 || !Array.isArray(obj.entries)) return;
      for (const [id, entry] of obj.entries) {
        if (entry && Array.isArray(entry.items) && Number(entry.at) > Date.now() - PERSON_CACHE_TTL) {
          personProjects.set(String(id), { items: entry.items, reason: entry.reason || '', at: Number(entry.at) || Date.now() });
        }
      }
    } catch {}
  }

  function savePersonCache() {
    try {
      const entries = Array.from(personProjects, ([id, result]) => ({ id: String(id), at: Number(result.at) || Date.now(), value: { items: result.items, reason: result.reason, at: Number(result.at) || Date.now() } }))
        .sort((a, b) => b.at - a.at)
        .slice(0, PERSON_CACHE_MAX)
        .map((e) => [e.id, e.value]);
      localStorage.setItem(PERSON_CACHE_KEY, JSON.stringify({ v: 1, entries }));
    } catch {}
  }

  loadPersonCache();

  /* Wikidata occasionally hangs instead of answering. Abort after a bounded
     wait and retry once so a single slow response cannot freeze the page. */
  async function fetchJsonTimeout(url, options, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      const res = await fetch(url, { ...options, signal: ctl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function normName(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[^a-zа-я0-9]+/gi, ' ')
      .trim();
  }

  async function wikidataCredits(imdb) {
    const sparql = `SELECT ?film ?filmLabel ?enLabel ?year WHERE {
      ?person wdt:P345 "${String(imdb).replace(/["\\]/g, '')}".
      { ?film wdt:P161 ?person. } UNION { ?film wdt:P57 ?person. }
      OPTIONAL { ?film wdt:P577 ?date. }
      OPTIONAL { ?film wdt:P580 ?start. }
      BIND(YEAR(COALESCE(?date, ?start)) AS ?year)
      OPTIONAL { ?film rdfs:label ?enLabel. FILTER(LANG(?enLabel) = "en") }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "ru,en". }
    }`;
    const url = 'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(sparql);
    let data = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        data = await fetchJsonTimeout(url, { headers: { Accept: 'application/sparql-results+json' } }, 12000);
        break;
      } catch {
        if (!attempt) await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!data) throw new Error('wikidata недоступен');
    const rows = [];
    const seen = new Set();
    for (const b of (data.results && data.results.bindings) || []) {
      const ru = (b.filmLabel && b.filmLabel.value) || '';
      const en = (b.enLabel && b.enLabel.value) || '';
      const title = ru || en;
      if (!title || /^Q\d+$/.test(title)) continue;
      const key = (en || ru).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ ru, en, year: b.year ? Number(b.year.value) : 0 });
    }
    return rows;
  }

  /* -------------------------------------------------------- episode cast */

  /* The catalogue only knows a title-wide cast: /info/{id} carries the actor
     list with `episode_count` and every character a person ever played, but
     never which episode they appeared in. IMDb's public GraphQL exposes the
     per-episode billing block, including the character name used in that very
     episode, so the player can show the people who actually played a role in
     the open episode. IMDb still bills the maiden name after an in-story
     marriage (Grace Van Pelt long after she became Grace Rigsby), so a small
     table below corrects those from the episode where the new name starts.
     Russian names and portraits come from the catalogue (bridged through
     Wikidata by IMDb id) and from IMDb's own portrait images. Everything is
     cached for 30 days. */

  /* v4 keeps the simple credits list (no plot filtering, no rename table) and
     lets the main process attach year-matched, already-cropped portraits. */
  const CAST_CACHE_KEY = 'nitrate.castCache.v4';
  const CAST_TTL = 30 * 24 * 60 * 60 * 1000;
  /* A miss is retried sooner than a hit, because IMDb and Wikidata keep
     growing while the catalogue does not. */
  const CAST_MISS_TTL = 3 * 24 * 60 * 60 * 1000;
  const CAST_NAMES_MAX = 4000;
  const CAST_ACTOR_LIMIT = 60;
  const IMDB_GQL = 'https://api.graphql.imdb.com/';
  const castCache = {
    series: Object.create(null),
    episodes: Object.create(null),
    credits: Object.create(null),
    names: Object.create(null)
  };

  function castFresh(entry) {
    return !!entry && Number(entry.at) > Date.now() - CAST_TTL;
  }

  function loadCastCache() {
    try {
      /* Drop the previous cache format so its gallery stills never resurface. */
      localStorage.removeItem('nitrate.castCache.v2');
      const obj = JSON.parse(localStorage.getItem(CAST_CACHE_KEY) || 'null');
      if (!obj || obj.v !== 3) return;
      for (const bucket of ['series', 'episodes', 'credits', 'names']) {
        const src = obj[bucket] || {};
        for (const key of Object.keys(src)) {
          if (castFresh(src[key])) castCache[bucket][key] = src[key];
        }
      }
    } catch {}
  }

  function saveCastCache() {
    try {
      const out = { v: 3 };
      for (const bucket of ['series', 'episodes', 'credits', 'names']) {
        const entries = Object.entries(castCache[bucket]).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
        out[bucket] = Object.fromEntries(entries.slice(0, bucket === 'names' ? CAST_NAMES_MAX : 240));
      }
      localStorage.setItem(CAST_CACHE_KEY, JSON.stringify(out));
    } catch {}
  }

  loadCastCache();

  function gqlString(value) {
    /* JSON escaping is valid GraphQL string syntax for quotes and backslashes. */
    return JSON.stringify(String(value == null ? '' : value));
  }

  async function imdbQuery(query) {
    const data = await fetchJsonTimeout(IMDB_GQL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-imdb-client-name': 'imdb-web-next',
        'x-imdb-user-country': 'US',
        'x-imdb-user-language': 'en-US'
      },
      body: JSON.stringify({ query })
    }, 12000);
    if (data && data.errors && !data.data) throw new Error(String((data.errors[0] || {}).message || 'imdb'));
    return (data && data.data) || null;
  }

  const IMDB_SERIES_TYPES = ['tvSeries', 'tvMiniSeries'];
  const IMDB_FILM_TYPES = ['movie', 'tvMovie', 'short', 'video', 'tvSpecial'];

  /* Concurrent callers (title-page warm-up + player) share one request. */
  const castPending = { series: new Map(), episodes: new Map(), credits: new Map(), names: new Map() };

  function castOnce(bucket, key, run) {
    const pending = castPending[bucket];
    if (pending.has(key)) return pending.get(key);
    const task = Promise.resolve().then(run).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  /* The catalogue stores the original title in `origin_name`, which is what
     IMDb indexes. Russian titles are tried as a fallback, then the candidate
     is validated by type, exact name and year so a remake cannot hijack it. */
  function imdbTitleFor(meta, isSeries) {
    const key = String(meta.id || '');
    const cached = castCache.series[key];
    if (castFresh(cached)) return Promise.resolve(cached.imdb);
    return castOnce('series', key + '|' + (isSeries ? 's' : 'f'), () => resolveImdbTitle(key, meta, isSeries));
  }

  async function resolveImdbTitle(key, meta, isSeries) {
    const terms = [meta.originName, meta.title]
      .map((v) => String(v || '').trim())
      .filter(Boolean);
    const wanted = isSeries ? IMDB_SERIES_TYPES : IMDB_FILM_TYPES;
    const metaYear = Number(meta.year) || 0;

    for (const term of terms) {
      const data = await imdbQuery(
        'query { mainSearch(first: 10, options: { searchTerm: ' + gqlString(term) + ', type: TITLE }) ' +
        '{ edges { node { entity { ... on Title { id titleText { text } releaseYear { year } titleType { id } } } } } } }'
      ).catch(() => null);
      const edges = (data && data.mainSearch && data.mainSearch.edges) || [];
      let best = '';
      let bestScore = 0;
      edges.forEach((edge, index) => {
        const entity = edge && edge.node && edge.node.entity;
        if (!entity || !entity.id) return;
        const typeId = entity.titleType && entity.titleType.id;
        if (!wanted.includes(typeId)) return;
        let score = 40;
        const name = normName(entity.titleText && entity.titleText.text);
        const want = normName(term);
        if (name && name === want) score += 35;
        else if (name && want && (name.includes(want) || want.includes(name))) score += 12;
        else score -= 25;
        const year = Number(entity.releaseYear && entity.releaseYear.year) || 0;
        if (year && metaYear) {
          const diff = Math.abs(year - metaYear);
          if (diff === 0) score += 25;
          else if (diff <= 1) score += 10;
          else score -= 30;
        }
        score += Math.max(0, 10 - index);
        if (score > bestScore) { bestScore = score; best = entity.id; }
      });
      if (best && bestScore >= 60) {
        castCache.series[key] = { imdb: best, at: Date.now() };
        saveCastCache();
        return best;
      }
    }
    /* Titles with no original name (a lot of the Russian catalogue) would
       otherwise search IMDb again on every page open. A miss expires in three
       days, so a title added to IMDb later is still picked up. */
    castCache.series[key] = { imdb: '', at: Date.now() - (CAST_TTL - CAST_MISS_TTL) };
    saveCastCache();
    return null;
  }

  function imdbEpisodes(imdb) {
    const cached = castCache.episodes[imdb];
    if (castFresh(cached)) return Promise.resolve(cached.list);
    return castOnce('episodes', imdb, () => resolveImdbEpisodes(imdb));
  }

  async function resolveImdbEpisodes(imdb) {
    const list = [];
    let cursor = '';
    for (let page = 0; page < 6; page++) {
      const after = cursor ? ', after: ' + gqlString(cursor) : '';
      const data = await imdbQuery(
        'query { title(id: ' + gqlString(imdb) + ') { episodes { episodes(first: 250' + after + ') ' +
        '{ total pageInfo { hasNextPage endCursor } edges { node { id releaseDate { year } series { episodeNumber { episodeNumber seasonNumber } } } } } } } }'
      );
      const conn = data && data.title && data.title.episodes && data.title.episodes.episodes;
      if (!conn) break;
      for (const edge of conn.edges || []) {
        const node = edge && edge.node;
        const num = node && node.series && node.series.episodeNumber;
        if (!node || !node.id || !num) continue;
        list.push({
          imdb: node.id,
          season: Number(num.seasonNumber),
          episode: Number(num.episodeNumber),
          year: Number(node.releaseDate && node.releaseDate.year) || 0
        });
      }
      const info = conn.pageInfo || {};
      if (!info.hasNextPage || !info.endCursor) break;
      cursor = info.endCursor;
    }
    if (!list.length) return [];
    castCache.episodes[imdb] = { at: Date.now(), list };
    saveCastCache();
    return list;
  }

  function imdbCastList(tt) {
    const cached = castCache.credits[tt];
    /* A fresh entry is simply the billing block of this episode or film. */
    if (castFresh(cached)) return Promise.resolve(cached);
    return castOnce('credits', tt, () => resolveImdbCastList(tt));
  }

  async function resolveImdbCastList(tt) {
    const data = await imdbQuery(
      'query { title(id: ' + gqlString(tt) + ') { ' +
      'credits(first: 100, filter: { categories: ["actor", "actress"] }) ' +
      '{ edges { node { name { id nameText { text } primaryImage { url width height } } ' +
      '... on Cast { characters { name } } } } } } }'
    );
    const conn = data && data.title && data.title.credits;
    const list = [];
    const seen = new Set();
    for (const edge of (conn && conn.edges) || []) {
      const node = edge && edge.node;
      const id = node && node.name && node.name.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const characters = (Array.isArray(node.characters) ? node.characters : [])
        .map((c) => String((c && c.name) || '').trim())
        .filter(Boolean);
      /* Only a curated portrait counts as an instant placeholder. A wide
         still or a gallery frame crops badly; the year-matched Getty lookup
         in the main process usually replaces it anyway. */
      const pr = node.name.primaryImage;
      const portrait = pr && (!pr.width || !pr.height || pr.height >= pr.width * 0.9);
      list.push({
        imdb: id,
        en: (node.name.nameText && node.name.nameText.text) || '',
        character: characters[0] || '',
        characters,
        img: portrait ? String(pr.url || '') : ''
      });
    }
    castCache.credits[tt] = { at: Date.now(), list };
    if (list.length) saveCastCache();
    return castCache.credits[tt];
  }

  /* One SPARQL round trip for the whole episode: Russian/English labels plus
     a portrait for people the catalogue does not list at all. */
  function imdbNames(ids) {
    const missing = Array.from(new Set(ids.filter(Boolean))).filter((id) => !castFresh(castCache.names[id]));
    if (!missing.length) return Promise.resolve((id) => castCache.names[id] || null);
    return castOnce('names', missing.slice().sort().join(','), () => resolveImdbNames(missing));
  }

  async function resolveImdbNames(missing) {
    const values = missing.slice(0, 120).map(gqlString).join(' ');
    const sparql = 'SELECT ?imdb ?ru ?en ?img WHERE { VALUES ?imdb { ' + values + ' } ' +
      '?p wdt:P345 ?imdb . ' +
      'OPTIONAL { ?p rdfs:label ?ru . FILTER(LANG(?ru) = "ru") } ' +
      'OPTIONAL { ?p rdfs:label ?en . FILTER(LANG(?en) = "en") } ' +
      'OPTIONAL { ?p wdt:P18 ?img } }';
    const data = await fetchJsonTimeout(
      'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(sparql),
      { headers: { Accept: 'application/sparql-results+json' } },
      12000
    ).catch(() => null);
    const found = new Map();
    for (const row of (data && data.results && data.results.bindings) || []) {
      const id = row.imdb && row.imdb.value;
      if (!id) continue;
      const entry = found.get(id) || { ru: '', en: '', img: '' };
      if (row.ru && !entry.ru) entry.ru = row.ru.value;
      if (row.en && !entry.en) entry.en = row.en.value;
      if (row.img && !entry.img) entry.img = String(row.img.value).replace(/^http:/, 'https:');
      found.set(id, entry);
    }
    for (const id of missing) {
      const entry = found.get(id) || { ru: '', en: '', img: '' };
      /* A miss may still resolve later (Wikidata lags behind new credits),
         so cache it for three days instead of the full month. */
      const empty = !entry.ru && !entry.en;
      castCache.names[id] = {
        ru: entry.ru,
        en: entry.en,
        img: entry.img,
        at: Date.now() - (empty ? CAST_TTL - CAST_MISS_TTL : 0)
      };
    }
    saveCastCache();
    return (id) => castCache.names[id] || null;
  }

  /* The Rust shell resolves the whole IMDb graph in one command: it searches
     both title variants at once and keeps a disk cache, so the cast tab opens
     without the renderer waiting on four round trips in a row. Electron has no
     such command and keeps the JS chain, so both shells build the same list. */
  async function castGraph(meta, opts) {
    const isSeries = !!opts.isSeries;
    const season = Number(opts.season) || 0;
    const episode = Number(opts.episode) || 0;
    const bridge = window.nitrate;
    if (bridge && typeof bridge.castEpisode === 'function') {
      try {
        const res = await bridge.castEpisode({
          id: meta.id,
          title: meta.title,
          originName: meta.originName,
          year: Number(meta.year) || 0,
          isSeries,
          season,
          episode
        });
        if (res && Array.isArray(res.credits) && res.credits.length) {
          const names = res.names || {};
          return {
            credits: res.credits,
            year: Number(res.year) || Number(meta.year) || 0,
            nameFor: (id) => names[id] || null
          };
        }
      } catch {
        /* an older shell without the command falls back to the JS chain */
      }
    }

    const imdb = await imdbTitleFor(meta, isSeries);
    if (!imdb) return null;

    let tt = imdb;
    let year = Number(meta.year) || 0;
    if (isSeries) {
      const list = await imdbEpisodes(imdb);
      const hit = list.find((x) => x.season === season && x.episode === episode);
      if (!hit) return null;
      tt = hit.imdb;
      year = Number(hit.year) || year;
    }

    const castData = await imdbCastList(tt);
    const credits = castData.list;
    if (!credits.length) return null;

    const nameFor = await imdbNames(credits.map((c) => c.imdb));
    return { credits, year, nameFor };
  }

  async function episodeCastFor(meta, opts) {
    const actors = Array.isArray(opts.actors) ? opts.actors : [];

    const graph = await castGraph(meta, opts);
    if (!graph) return null;
    const credits = graph.credits;
    const nameFor = graph.nameFor;
    const year = graph.year;

    const byRu = new Map();
    const byEn = new Map();
    const byChar = new Map();
    for (const actor of actors) {
      const ru = normName(actor.name);
      if (ru) {
        if (!byRu.has(ru)) byRu.set(ru, actor);
        /* The catalogue keeps guests under their original name too
           (`name_language: "en"`), so the Russian label and the English
           credit can point at the same catalogue entry. */
        if (!byEn.has(ru)) byEn.set(ru, actor);
      }
      /* Episode credits only carry English names, so the character is the
         reliable bridge when the Russian label differs. */
      const chars = Array.isArray(actor.characters) ? actor.characters : [actor.character];
      for (const value of chars) {
        const key = normName(value);
        if (key && !byChar.has(key)) byChar.set(key, actor);
      }
    }

    /* The billing block of the episode itself. No regular/plot filtering and
       no rename table: whatever IMDb credits for this episode is the list,
       and the character name is the name used in this episode. */
    const items = [];
    for (const credit of credits) {
      if (items.length >= CAST_ACTOR_LIMIT) break;
      const info = nameFor(credit.imdb) || {};
      const ru = String(info.ru || '').trim();
      const en = String(credit.en || '').trim();
      const hit = (en && byEn.get(normName(en))) ||
        (ru && byRu.get(normName(ru))) ||
        [credit.character, ...(credit.characters || [])]
          .map((value) => byChar.get(normName(value)))
          .find(Boolean) || null;
      const name = (hit && hit.name) || ru || en;
      if (!name) continue;
      const role = String(credit.character || '').trim();
      /* The title page and the cast tab must show the same face, so a
         catalogue portrait is taken verbatim. IMDb's own headshot (already in
         this credit) covers everyone else without a request. Only a row with
         neither goes to the year-matched search in the main process. */
      const catalogPhoto = hit
        ? String(hit.avatar_url || hit.photo_url || hit.profile_url || '')
        : '';
      items.push({
        key: credit.imdb || (normName(en) + '|' + normName(role)),
        /* The catalogue id lets the player open the actor page; guests who are
           only in IMDb credits keep no id and stay unclickable cards. */
        id: hit && hit.id ? hit.id : null,
        name,
        role,
        alias: '',
        photo: catalogPhoto || String(credit.img || ''),
        photoKind: catalogPhoto ? 'catalog' : (credit.img ? 'imdb' : ''),
        imdbId: credit.imdb,
        en,
        year
      });
    }
    if (!items.length) return null;
    fillPortraits(items);
    return items;
  }

  /* One IMDb GraphQL call paints every missing headshot at once: the ids come
     from the billing block itself, so each photo is that very person, and it
     costs a single round trip instead of one slow lookup per row. */
  async function imdbPrimaries(ids) {
    const unique = [...new Set(ids.map((id) => String(id || '').trim())
      .filter((id) => /^nm\d+$/.test(id)))].slice(0, 40);
    const map = new Map();
    if (!unique.length) return map;
    const fields = unique.map((id, i) =>
      'p' + i + ': name(id: ' + gqlString(id) + ') { primaryImage { url width height } }').join(' ');
    let data = null;
    try {
      data = await imdbQuery('query { ' + fields + ' }');
    } catch {
      data = null;
    }
    if (!data) return map;
    unique.forEach((id, i) => {
      const pr = data['p' + i] && data['p' + i].primaryImage;
      if (!pr || !pr.url) return;
      const width = Number(pr.width) || 0;
      const height = Number(pr.height) || 0;
      /* A wide still crops into a stranger's shoulder, so skip it. */
      if (width && height && height < width * 0.9) return;
      map.set(id, String(pr.url));
    });
    return map;
  }

  function announcePhoto(item, photo, source, year) {
    item.photo = photo;
    item.photoSource = source || '';
    item.photoYear = Number(year) || 0;
    try {
      window.dispatchEvent(new CustomEvent('nitrate:cast-photo', {
        detail: { key: item.key, photo: item.photo }
      }));
    } catch {
      /* a plain browser without CustomEvent is not a target here */
    }
  }

  /* Portraits arrive after the list is already on screen. Catalogue and IMDb
     credit photos are already there, the remaining rows get one batched IMDb
     headshot immediately, and only people who still have no face at all are
     searched for a year-matched portrait in the background. */
  async function fillPortraits(items) {
    const bare = items.filter((it) => !it.photo && it.imdbId);
    if (bare.length) {
      const primaries = await imdbPrimaries(bare.map((it) => it.imdbId));
      for (const item of bare) {
        const photo = primaries.get(String(item.imdbId || ''));
        if (photo) announcePhoto(item, photo, 'imdb', 0);
      }
    }
    const rest = items.filter((it) =>
      !it.photo && (it.imdbId || it.en) && Number(it.year) > 0);
    if (!rest.length || !window.nitrate || typeof window.nitrate.portrait !== 'function') return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < rest.length) {
        const item = rest[cursor++];
        let out = null;
        try {
          out = await window.nitrate.portrait({
            name: item.name,
            en: item.en || item.name,
            imdbId: item.imdbId,
            year: item.year
          });
        } catch {
          out = null;
        }
        if (out && out.photo) announcePhoto(item, out.photo, out.source, out.year);
      }
    };
    const lanes = Math.min(4, rest.length);
    for (let i = 0; i < lanes; i++) worker();
  }

  window.NitrateCast = {
    episodeCast(opts) {
      const meta = { id: opts.id, title: opts.title, originName: opts.originName, year: opts.year };
      return episodeCastFor(meta, opts).catch(() => null);
    },
    /* Start the graph lookups while the user is still reading the title page.
       When the episode about to be played is known, its billing block and
       Russian names are fetched too, so the cast tab is already full. */
    warm(opts) {
      const meta = { id: opts.id, title: opts.title, originName: opts.originName, year: opts.year };
      const season = Number(opts.season) || 0;
      const episode = Number(opts.episode) || 0;
      return imdbTitleFor(meta, !!opts.isSeries)
        .then(async (imdb) => {
          if (!imdb) return null;
          if (!opts.isSeries) {
            const castData = await imdbCastList(imdb).catch(() => null);
            const credits = (castData && castData.list) || [];
            if (credits.length) await imdbNames(credits.map((c) => c.imdb)).catch(() => null);
            return imdb;
          }
          const list = await imdbEpisodes(imdb).catch(() => []);
          const hit = list.find((x) => x.season === season && x.episode === episode);
          if (!hit) return null;
          const episodeData = await imdbCastList(hit.imdb).catch(() => null);
          const credits = (episodeData && episodeData.list) || [];
          if (credits.length) await imdbNames(credits.map((c) => c.imdb)).catch(() => null);
          return hit.imdb;
        })
        .catch(() => null);
    }
  };

  function pickProject(row, items) {
    const ru = normName(row.ru);
    const en = normName(row.en);
    let best = null;
    let bestScore = 0;
    for (const it of items || []) {
      const name = normName(it.name);
      const origin = normName(it.origin_name);
      const yearOk = !row.year || !it.year || Math.abs(Number(it.year) - row.year) <= 1;
      if (!yearOk) continue;
      let score = 0;
      if (en && origin && origin === en) score = 4;
      else if (ru && name === ru) score = row.year ? 3 : 2;
      else if (en && name === en) score = 3;
      if (score > bestScore) {
        best = it;
        bestScore = score;
      }
    }
    return bestScore >= 2 ? best : null;
  }

  async function fetchPersonProjects(p) {
    const imdb = (p.external_ids && p.external_ids.imdb) || '';
    if (!imdb) return { items: [], reason: 'no-id' };
    if (personProjects.has(p.id)) return personProjects.get(p.id);
    if (personProjectsPending.has(p.id)) return personProjectsPending.get(p.id);
    const failedAt = Number(personFailures.get(p.id) || 0);
    if (failedAt && Date.now() - failedAt < PERSON_FAILURE_TTL) return { items: [], reason: 'none' };
    const task = (async () => {
      const rows = await wikidataCredits(imdb);
      const found = new Map();
      /* Wikidata often carries both a Russian and an English label for the
         same film. Search each label once, otherwise we spend API calls on
         duplicates and can miss a title that only matches the other name. */
      const queue = [];
      const seenTitle = new Set();
      for (const row of rows) {
        for (const title of [row.ru, row.en]) {
          const key = normName(title);
          if (!key || seenTitle.has(key)) continue;
          seenTitle.add(key);
          queue.push({ row, title });
          if (queue.length >= 70) break;
        }
        if (queue.length >= 70) break;
      }
      const worker = async () => {
        while (queue.length) {
          const { row, title } = queue.shift();
          try {
            const data = await api('/search?q=' + encodeURIComponent(title));
            const hit = pickProject(row, (data && data.items) || []);
            if (hit && !found.has(hit.id)) {
              found.set(hit.id, {
                id: hit.id,
                name: hit.name,
                origin_name: hit.origin_name,
                poster: hit.poster,
                year: hit.year,
                type: hit.type,
                quality: hit.quality
              });
            }
          } catch {
            /* one title failing must not drop the whole filmography */
          }
        }
      };
      await Promise.all(Array.from({ length: 5 }, worker));
      const items = Array.from(found.values()).sort((a, b) => (b.year || 0) - (a.year || 0) || String(a.name).localeCompare(String(b.name), 'ru'));
      const result = { items, reason: items.length ? '' : 'none' };
      if (items.length) {
        personProjects.set(p.id, { ...result, at: Date.now() });
        savePersonCache();
      } else {
        personFailures.set(p.id, Date.now());
      }
      return result;
    })();
    personProjectsPending.set(p.id, task);
    try {
      return await task;
    } finally {
      personProjectsPending.delete(p.id);
    }
  }

  async function fillPersonProjects(p, token) {
    const box = view.querySelector('#person-projects');
    if (!box) return;
    let result;
    try {
      result = await fetchPersonProjects(p);
    } catch {
      result = { items: [], reason: 'error' };
    }
    if (token !== routeToken) return;
    const target = view.querySelector('#person-projects');
    if (!target) return;
    if (!result.items.length) {
      const text = result.reason === 'no-id'
        ? 'Для этого человека в базе нет IMDb-идентификатора, поэтому список проектов недоступен.'
        : result.reason === 'error'
          ? 'Не удалось загрузить проекты. Проверьте подключение к интернету.'
          : 'В каталоге не нашлось проектов с этим человеком.';
      target.outerHTML = `<div class="empty person-projects-empty">
        <div class="empty-title">Проекты не найдены</div>
        <div class="empty-sub">${esc(text)}</div>
        <button class="btn" data-action="actor-search" data-name="${esc(p.name)}">Поиск по имени</button>
      </div>`;
      return;
    }
    target.outerHTML = `<div class="grid" id="person-projects">${result.items.map((it) => card(it)).join('')}</div>`;
    enhanceBits();
  }

  async function renderPerson(id, token) {
    setView(`<div class="page"><div class="skeleton" style="height:220px;border-radius:16px"></div></div>`);
    let p;
    try {
      p = await api('/person/' + encodeURIComponent(id) + '?language=ru');
    } catch (err) {
      setView(`<div class="page"><div class="empty"><div class="empty-title">Не удалось загрузить</div><div class="empty-sub">${esc(err.message)}</div></div></div>`);
      return;
    }
    if (token !== routeToken) return;
    const photo = p.avatar_url || p.photo_url || p.profile_url || '';
    const f = p.filmography || {};
    setView(`
      <div class="page">
        <div class="title-hero" style="min-height:0;padding:0 0 26px">
          <div class="title-hero-inner" style="align-items:flex-start">
            ${posterImg(photo, p.name, 'person-photo')}
            <div class="title-info">
              <h1 class="title-name">${esc(p.name)}</h1>
              <div class="meta-row">
                ${p.birthday ? `<span class="meta-pill">${esc(p.birthday)}</span>` : ''}
                ${p.place_of_birth ? `<span class="meta-pill">${esc(p.place_of_birth)}</span>` : ''}
                ${p.roles && p.roles.length ? `<span class="meta-pill">${esc(p.roles.join(', '))}</span>` : ''}
                ${f.total ? `<span class="meta-pill">${f.total} работ в базе</span>` : ''}
              </div>
              <div class="title-desc">${esc(cleanDescription(p.biography) || 'Биография пока недоступна.')}</div>
            </div>
          </div>
        </div>
        <section class="row-block person-projects">
          <div class="section-head">
            <div class="section-title">Проекты</div>
            <div class="page-sub">${f.total ? esc(f.total) + ' ' + plural(f.total, 'работа', 'работы', 'работ') + ' в базе' : ''}</div>
          </div>
          <div class="grid" id="person-projects">
            ${Array.from({ length: 6 }, () => '<div class="skeleton" style="aspect-ratio:2/3;border-radius:12px"></div>').join('')}
          </div>
        </section>
      </div>`);
    fillPersonProjects(p, token);
  }

  /* --------------------------------------------------------------- library */

  function historyCard(f) {
    const title = f.title || f.name || '';
    const sub = [f.year, typeWord(f)].filter(Boolean).join(' · ');
    return `
      <div class="card" role="button" tabindex="0" data-id="${esc(f.id)}" data-title="${esc(title)}" data-poster="${esc(f.poster || '')}" data-year="${esc(f.year || '')}" data-type="${esc(f.type || 0)}" data-action="open">
        <div class="card-poster">
          ${posterImg(f.poster, title)}
          <button class="card-x" data-action="forget-history" data-id="${esc(f.id)}" title="Удалить из истории" aria-label="Удалить из истории"><svg class="icon sm"><use href="#i-close"/></svg></button>
        </div>
        <div class="card-title">${esc(title)}</div>
        <div class="card-sub">${esc(sub)}</div>
      </div>`;
  }

  function renderLibrary(tab, token) {
    const cont = Store.continueWatching();
    const favs = Object.values(state.favorites || {}).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const hist = state.history || [];
    const active = ['continue', 'favorites', 'history'].includes(tab) ? tab : 'continue';

    let content = '';
    if (active === 'continue') {
      content = cont.length ? `<div class="grid">${cont.map((p) => `
        <div class="card" role="button" tabindex="0" data-action="open" data-id="${esc(p.id)}">
          <div class="card-poster">${posterImg(p.poster, p.title)}
            <button class="card-x" data-action="forget" data-id="${esc(p.id)}" title="Убрать из продолжения" aria-label="Убрать из продолжения"><svg class="icon sm"><use href="#i-close"/></svg></button>
            ${p.season ? `<span class="card-badge">S${p.season} E${p.episode}</span>` : ''}
            <div class="card-progress"><i style="width:${progressPercent(p)}%"></i></div>
          </div>
          <div class="card-title">${esc(p.title)}</div>
          <div class="card-sub">${progressPercent(p)}%${p.episodeTitle ? ' · ' + esc(p.episodeTitle) : ''}</div>
        </div>`).join('')}</div>`
        : `<div class="empty"><div class="empty-title">Пока ничего не смотрели</div><div class="empty-sub">Запустите фильм или сериал — прогресс сохранится здесь</div></div>`;
    } else if (active === 'favorites') {
      content = favs.length ? `<div class="grid">${favs.map((f) => card({ id: f.id, name: f.title, poster: f.poster, year: f.year, type: f.type }, { remove: true })).join('')}</div>`
        : `<div class="empty"><div class="empty-title">В избранном пусто</div><div class="empty-sub">Нажмите на сердечко на карточке фильма</div></div>`;
    } else {
      content = hist.length ? `<div class="grid">${hist.map(historyCard).join('')}</div>`
        : `<div class="empty"><div class="empty-title">История пуста</div><div class="empty-sub">Здесь появятся открытые вами фильмы</div></div>`;
    }

    setView(`
      <div class="page">
        <div class="page-head">
          <div><h1 class="page-title">Моё</h1><div class="page-sub">Продолжить просмотр, избранное и история</div></div>
          ${active === 'history' && hist.length ? `<button class="btn small ghost" data-action="clear-history">Очистить историю</button>` : ''}
        </div>
        <div class="lib-tabs">
          <button class="chip ${active === 'continue' ? 'active' : ''}" data-action="lib-tab" data-key="continue">Продолжить (${cont.length})</button>
          <button class="chip ${active === 'favorites' ? 'active' : ''}" data-action="lib-tab" data-key="favorites">Избранное (${favs.length})</button>
          <button class="chip ${active === 'history' ? 'active' : ''}" data-action="lib-tab" data-key="history">История (${hist.length})</button>
        </div>
        ${content}
      </div>`);
  }

  /* -------------------------------------------------------------- settings */

  function navConfigRows(s) {
    const keys = NAV_ITEMS.map((i) => i.key);
    const order = (Array.isArray(s.navOrder) ? s.navOrder.filter((k) => keys.includes(k)) : []).slice();
    keys.forEach((k) => { if (!order.includes(k)) order.push(k); });
    const hidden = Array.isArray(s.navHidden) ? s.navHidden : NAV_DEFAULT_HIDDEN;
    return NAV_ITEMS.slice()
      .sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
      .map((it) => {
        const fixed = it.key === 'home';
        const visible = fixed || !hidden.includes(it.key);
        return `<div class="nav-config-row" data-nav-row="${it.key}">
          <span class="nav-config-ico">${icon(it.icon, 'sm')}</span>
          <span class="nav-config-name">${esc(it.label)}${fixed ? '<small>всегда сверху</small>' : ''}</span>
          <div class="nav-config-move">
            <button class="mini-btn" type="button" data-nav-move="-1" ${fixed ? 'disabled' : ''} aria-label="Выше">${icon('chevron-up', 'xs')}</button>
            <button class="mini-btn" type="button" data-nav-move="1" ${fixed ? 'disabled' : ''} aria-label="Ниже">${icon('chevron-down', 'xs')}</button>
          </div>
          <button class="switch ${visible ? 'on' : ''}" type="button" data-nav-toggle="${it.key}" ${fixed ? 'disabled' : ''} aria-label="Показывать ${esc(it.label)}"></button>
        </div>`;
      })
      .join('');
  }

  async function renderSettings(params, token) {
    const s = settings();
    if (token !== routeToken) return;
    /* The active server is resolved in the main process and may probe several
       hosts on a cold start. Showing the page first and filling that one line
       in afterwards keeps Settings from hanging on the network. */
    const info = await window.nitrate.info().catch(() => ({}));
    const acc = currentAccount();
    const official = officialSession();
    const flash = settingsFlash;
    settingsFlash = '';

    setView(`
      <div class="page">
        <div class="page-head"><div><h1 class="page-title">Настройки</h1><div class="page-sub">Аккаунт, воспроизведение и подключение</div></div></div>
        ${flash ? `<div class="settings-flash">${icon('check', 'sm')}${esc(flash)}</div>` : ''}
        <div class="settings">
          <div class="setting-card fx-host" data-fx-surface id="account-card">
            <div class="setting-title">Аккаунт Lift</div>
            ${official ? `
              <div class="account-head">
                <div class="account-avatar${settings().avatar ? ' has-img' : ''}">${avatarContent(official.name || official.email)}</div>
                <div class="account-id">
                  <div class="setting-label">${esc(displayName(official.name || official.email))}</div>
                  <div class="setting-value">${esc(official.email)}</div>
                </div>
                <button class="btn small" id="acc-logout">Выйти</button>
              </div>
              <div class="setting-desc" style="margin:14px 0 0">Синхронизация включена: прогресс и избранное совпадают с приложением Lift на телефоне. Начните смотреть на телефоне — на компьютере откроется тот же момент.</div>
              <div id="acc-status" class="setting-value"></div>
            ` : `
              <div class="setting-desc">Войдите в аккаунт Lift, чтобы продолжить просмотр с телефона на компьютере и наоборот. Это тот же аккаунт, что в оригинальном приложении.</div>
              ${acc ? `<div class="account-local">Локальные данные Nitrate сохранены для <b>${esc(acc.email)}</b>. Вход в Lift не выполнен — после входа этот прогресс синхронизируется с телефоном.</div>` : ''}
              <div class="account-form">
                <input id="acc-email" type="email" placeholder="E-mail Lift" autocomplete="username" value="${acc ? esc(acc.email) : ''}">
                <input id="acc-pass" type="password" placeholder="Пароль Lift" autocomplete="current-password">
                <div class="account-actions">
                  <button class="btn primary" id="acc-login">Войти в Lift</button>
                  <button class="btn" id="acc-register">Создать аккаунт</button>
                </div>
                <div id="acc-status" class="setting-value"></div>
              </div>
            `}
            <div class="setting-row" style="display:block;margin-top:16px">
              <div class="setting-label" style="margin-bottom:8px">Код синхронизации Nitrate</div>
              <textarea id="acc-code" class="account-code" spellcheck="false" placeholder="Создайте код здесь или вставьте код с другого компьютера"></textarea>
              <div class="account-actions">
                ${acc ? `<button class="btn small" id="acc-export">Создать код</button><button class="btn small" id="acc-copy">Копировать</button>` : ''}
                <button class="btn small" id="acc-import">Применить код</button>
              </div>
              <div id="acc-import-status" class="setting-value"></div>
            </div>
          </div>

          <div class="setting-card fx-host" data-fx-surface id="profile-card">
            <div class="setting-title">Профиль в клиенте</div>
            <div class="setting-desc">Имя и аватар видны только в Nitrate. Они не меняют аккаунт Lift и не влияют на синхронизацию.</div>
            <div class="profile-edit">
              <div class="profile-avatar${settings().avatar ? ' has-img' : ''}" id="profile-avatar">${avatarContent(displayName(official ? (official.name || official.email) : (acc ? (acc.name || acc.email) : 'Nitrate')))}</div>
              <div class="profile-fields">
                <input id="profile-name" type="text" maxlength="32" placeholder="Имя в клиенте" value="${esc(s.profileName || '')}">
                <div class="account-actions">
                  <button class="btn small primary" id="profile-save">Сохранить имя</button>
                  <label class="btn small" for="profile-file">Загрузить аватар</label>
                  <input id="profile-file" type="file" accept="image/png,image/jpeg,image/webp" hidden>
                  <button class="btn small ghost" id="profile-reset" ${s.avatar ? '' : 'hidden'}>Убрать аватар</button>
                </div>
              </div>
            </div>
            <div id="profile-status" class="setting-value"></div>
          </div>

          <div class="setting-card fx-host" data-fx-surface>
            <div class="setting-title">Сервер</div>
            <div class="setting-desc">Адрес API. Оставьте пустым для автоматического выбора. Активный сервер: <b id="set-base-active">определяется…</b></div>
            <div style="display:flex;gap:10px">
              <input id="set-base" type="text" placeholder="https://api.example.com" value="${esc(s.apiBase)}" style="flex:1">
              <button class="btn" id="set-base-save">Сохранить</button>
              <button class="btn ghost" id="set-base-test">Проверить</button>
            </div>
            <div id="base-status" class="setting-value"></div>
          </div>

          <div class="setting-card fx-host" data-fx-surface>
            <div class="setting-title">Оформление</div>
            <div class="setting-desc">Темы интерфейса и единый живой фон: анимация на заднем плане продолжается внутри героя и панели плеера, а не повторяется отдельно на каждом блоке.</div>
            <div class="setting-row" style="display:block">
              <div class="setting-label" style="margin-bottom:8px">Тема интерфейса</div>
              <div class="chips" id="theme-chips">
                ${THEMES.map(([key, label, dot]) => `<button class="chip theme-chip ${!s.themeColor && (s.theme || 'graphite') === key ? 'active' : ''}" data-theme="${key}"><i class="theme-dot" style="background:${dot}"></i>${label}</button>`).join('')}
                <button class="chip theme-chip ${s.themeColor ? 'active' : ''}" data-theme-custom><i class="theme-dot" style="background:${esc(s.themeColor || '#39404c')}"></i>Свой цвет</button>
              </div>
              <div class="theme-picker" id="theme-picker" hidden>
                <div class="theme-picker-head">
                  <span class="theme-picker-preview" id="theme-preview"></span>
                  <div>
                    <div class="setting-label">Своя тема</div>
                    <div class="theme-picker-hex" id="theme-hex">${esc(s.themeColor || '#39404c')}</div>
                  </div>
                </div>
                <div class="panel-slider">
                  <label for="theme-hue">Оттенок</label>
                  <output id="theme-hue-val">210°</output>
                  <input id="theme-hue" type="range" min="0" max="360" step="1" value="210">
                </div>
                <div class="panel-slider">
                  <label for="theme-sat">Насыщенность</label>
                  <output id="theme-sat-val">28%</output>
                  <input id="theme-sat" type="range" min="0" max="100" step="1" value="28">
                </div>
                <div class="panel-slider">
                  <label for="theme-depth">Глубина</label>
                  <output id="theme-depth-val">100%</output>
                  <input id="theme-depth" type="range" min="60" max="160" step="5" value="100">
                </div>
                <div class="theme-picker-foot">
                  <span>Цвет применяется ко всему интерфейсу</span>
                  <button class="btn small" data-theme-reset>Сбросить</button>
                </div>
              </div>
            </div>
            <div class="setting-row" style="display:block">
              <div class="setting-label" style="margin-bottom:8px">Анимированный фон</div>
              <div class="chips" id="bgeffect-chips">
                ${BG_EFFECTS.map(([key, label]) => `<button class="chip ${(s.bgEffect || 'none') === key ? 'active' : ''}" data-bgeffect="${key}">${label}</button>`).join('')}
              </div>
            </div>
            <div class="setting-row" style="display:block">
              <div class="setting-label" style="margin-bottom:6px">Яркость фона</div>
              <input id="set-bgintensity" type="range" min="0" max="100" step="5" value="${Number(s.bgIntensity ?? 45)}" style="width:100%">
            </div>
          </div>

          <div class="setting-card fx-host" data-fx-surface>
            <div class="setting-title">Разделы меню</div>
            <div class="setting-desc">Оставьте только то, чем пользуетесь, и расставьте разделы в удобном порядке. Каталог внутри страницы по-прежнему содержит все категории.</div>
            <div class="nav-config" id="nav-config">${navConfigRows(s)}</div>
          </div>

          <div class="setting-card fx-host" data-fx-surface>
            <div class="setting-title">Воспроизведение</div>
            <div class="setting-desc">Плеер использует HLS (hls.js). DASH можно включить как резервный вариант для VP9/AV1.</div>
            <div class="setting-row">
              <div><div class="setting-label">Предпочитать DASH (VP9)</div><div class="setting-value">Если HLS работает плохо</div></div>
              <button class="switch ${s.preferDash ? 'on' : ''}" data-toggle="preferDash"></button>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">Автопереход к следующей серии</div><div class="setting-value">Включать следующую серию после окончания</div></div>
              <button class="switch ${s.autoNext !== false ? 'on' : ''}" data-toggle="autoNext"></button>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">Качество по умолчанию</div></div>
              ${ddSelect({ id: 'set-quality', value: s.quality, options: [['auto', 'Авто'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']] })}
            </div>
            <div class="setting-row">
              <div><div class="setting-label">Шаг перемотки</div></div>
              ${ddSelect({ id: 'set-seek', value: s.seekStep, options: [5, 10, 15, 30].map((v) => [v, v + ' секунд']) })}
            </div>
          </div>

          <div class="setting-card fx-host" data-fx-surface>
            <div class="setting-title">Данные</div>
            <div class="setting-desc">${acc ? 'Данные ниже относятся к аккаунту ' + esc(acc.email) + '.' : 'Прогресс, избранное и история хранятся локально на этом компьютере.'}</div>
            <div class="setting-row">
              <div><div class="setting-label">Очистить историю</div></div>
              <button class="btn small" data-clear="history">Очистить</button>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">Очистить избранное</div></div>
              <button class="btn small" data-clear="favorites">Очистить</button>
            </div>
            <div class="setting-row">
              <div><div class="setting-label">Очистить прогресс просмотра</div></div>
              <button class="btn small" data-clear="progress">Очистить</button>
            </div>
          </div>

          <div class="setting-card fx-host" data-fx-surface>
            <div class="setting-title">О приложении</div>
            <div class="setting-desc">Nitrate для Windows · версия ${esc(info.version || '')} · Electron ${esc(info.electron || '')}</div>
            <div class="setting-desc">Клиент использует открытый каталог сервиса. Все названия, постеры и видео принадлежат их правообладателям.</div>
          </div>
        </div>
      </div>`);

    window.nitrate.base().then((value) => {
      if (token !== routeToken) return;
      const el = document.getElementById('set-base-active');
      if (el) el.textContent = value || 'авто';
    }).catch(() => {});

    const baseInput = document.getElementById('set-base');    document.getElementById('set-base-save').onclick = async () => {
      const value = baseInput.value.trim();
      patchSettings({ apiBase: value });
      const status = document.getElementById('base-status');
      status.textContent = 'Проверяем сервер…';
      const res = await window.nitrate.setBase(value);
      status.textContent = res && res.ok
        ? 'Сохранено. Активный сервер: ' + res.base
        : 'Сохранено, но сервер не отвечает: ' + ((res && res.base) || value || 'авто');
    };
    document.getElementById('set-base-test').onclick = async () => {
      const status = document.getElementById('base-status');
      status.textContent = 'Проверяем…';
      const res = await window.nitrate.api('/genre', { base: baseInput.value.trim() || undefined });
      status.textContent = res && res.ok ? 'Сервер доступен: ' + res.base : 'Сервер недоступен (' + (res && res.status) + ')';
    };

    const themeChips = document.getElementById('theme-chips');
    const themePicker = document.getElementById('theme-picker');
    const seed = hexToHsl(s.themeColor || '#39404c') || [210, 26, 26];
    const themeState = {
      h: Math.round(seed[0]),
      s: Math.round(seed[1]),
      depth: Number(s.themeDepth ?? 100)
    };
    const paintThemePicker = (save) => {
      const hex = hslToHex(themeState.h, themeState.s, 55);
      const preview = document.getElementById('theme-preview');
      if (preview) preview.style.background = hex;
      const hueVal = document.getElementById('theme-hue-val');
      const satVal = document.getElementById('theme-sat-val');
      const depthVal = document.getElementById('theme-depth-val');
      const hexEl = document.getElementById('theme-hex');
      if (hueVal) hueVal.textContent = themeState.h + '°';
      if (satVal) satVal.textContent = themeState.s + '%';
      if (depthVal) depthVal.textContent = themeState.depth + '%';
      if (hexEl) hexEl.textContent = hex;
      const customChip = themeChips && themeChips.querySelector('[data-theme-custom]');
      if (customChip) {
        const dot = customChip.querySelector('.theme-dot');
        if (dot) dot.style.background = hex;
      }
      if (save) patchSettings({ theme: 'custom', themeColor: hex, themeDepth: themeState.depth }, { keepView: true });
    };
    if (themeChips) {
      themeChips.querySelectorAll('[data-theme]').forEach((btn) => {
        btn.onclick = () => {
          patchSettings({ theme: btn.dataset.theme, themeColor: '' });
          if (themePicker) themePicker.hidden = true;
          themeChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
        };
      });
      const customBtn = themeChips.querySelector('[data-theme-custom]');
      if (customBtn) customBtn.onclick = () => {
        if (themePicker) themePicker.hidden = !themePicker.hidden;
        themeChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === customBtn));
        paintThemePicker(true);
      };
    }
    ['theme-hue', 'theme-sat', 'theme-depth'].forEach((id) => {
      const input = document.getElementById(id);
      if (!input) return;
      input.oninput = () => {
        if (id === 'theme-hue') themeState.h = Number(input.value);
        else if (id === 'theme-sat') themeState.s = Number(input.value);
        else themeState.depth = Number(input.value);
        paintThemePicker(true);
      };
    });
    const themeReset = document.querySelector('[data-theme-reset]');
    if (themeReset) themeReset.onclick = () => {
      patchSettings({ theme: 'graphite', themeColor: '', themeDepth: 100 });
      if (themePicker) themePicker.hidden = true;
    };
    paintThemePicker(false);
    const bgChips = document.getElementById('bgeffect-chips');
    if (bgChips) {
      bgChips.querySelectorAll('[data-bgeffect]').forEach((btn) => {
        btn.onclick = () => {
          patchSettings({ bgEffect: btn.dataset.bgeffect });
          bgChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
        };
      });
    }
    const bgRange = document.getElementById('set-bgintensity');
    if (bgRange) bgRange.oninput = () => patchSettings({ bgIntensity: Number(bgRange.value) });

    const accStatus = document.getElementById('acc-status');
    const accCode = document.getElementById('acc-code');
    const rerenderSettings = () => renderSettings(params, routeToken);

    const doAuth = async (create) => {
      const emailEl = document.getElementById('acc-email');
      const passEl = document.getElementById('acc-pass');
      const email = emailEl ? emailEl.value : '';
      const password = passEl ? passEl.value : '';
      if (accStatus) accStatus.textContent = create ? 'Создаём аккаунт Lift…' : 'Входим в Lift…';
      try {
        if (create) {
          const message = await officialRegister(email, password);
          if (accStatus) accStatus.textContent = message;
          return;
        }
        const account = await officialSignIn(email, password);
        renderAccountChip();
        settingsFlash = 'Lift: вы вошли как ' + (account.name || account.email);
        rerenderSettings();
      } catch (err) {
        if (accStatus) accStatus.textContent = friendlyOfficialError(err && err.message);
      }
    };

    const loginBtn = document.getElementById('acc-login');
    if (loginBtn) loginBtn.onclick = () => doAuth(false);
    const registerBtn = document.getElementById('acc-register');
    if (registerBtn) registerBtn.onclick = () => doAuth(true);

    const logoutBtn = document.getElementById('acc-logout');
    if (logoutBtn) logoutBtn.onclick = async () => {
      logoutBtn.disabled = true;
      await officialSignOut();
      signOut();
      renderAccountChip();
      settingsFlash = 'Вы вышли из аккаунта. Данные сохранены.';
      rerenderSettings();
    };

    const exportBtn = document.getElementById('acc-export');
    if (exportBtn) exportBtn.onclick = async () => {
      accStatus.textContent = 'Создаём код…';
      try {
        accCode.value = await buildSyncCode();
        accStatus.textContent = 'Код готов. Скопируйте его и вставьте на другом устройстве.';
      } catch (err) {
        accStatus.textContent = err && err.message ? err.message : String(err);
      }
    };

    const copyBtn = document.getElementById('acc-copy');
    if (copyBtn) copyBtn.onclick = async () => {
      try {
        const code = accCode.value.trim() || await buildSyncCode();
        accCode.value = code;
        const ok = await copyText(code);
        accStatus.textContent = ok ? 'Код скопирован в буфер обмена.' : 'Не удалось скопировать — выделите код вручную.';
      } catch (err) {
        accStatus.textContent = err && err.message ? err.message : String(err);
      }
    };

    const importBtn = document.getElementById('acc-import');
    if (importBtn) importBtn.onclick = async () => {
      const status = acc ? accStatus : document.getElementById('acc-import-status');
      const code = accCode.value.trim();
      if (!code) {
        status.textContent = 'Вставьте код синхронизации в поле выше.';
        return;
      }
      status.textContent = 'Применяем код…';
      try {
        const account = await applySyncCode(code);
        renderAccountChip();
        settingsFlash = 'Синхронизировано: ' + (account.name || account.email);
        rerenderSettings();
      } catch (err) {
        status.textContent = err && err.message ? err.message : String(err);
      }
    };

    if (params && params.get('focus') === 'account') {
      const card = document.getElementById('account-card');
      if (card) card.scrollIntoView({ block: 'start', behavior: 'smooth' });
      setTimeout(() => {
        const target = document.getElementById('acc-email') || accCode;
        if (target) target.focus();
      }, 140);
    }

    view.querySelectorAll('[data-toggle]').forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.toggle;
        const next = !settings()[key];
        patchSettings({ [key]: next });
        btn.classList.toggle('on', next);
      };
    });
    document.getElementById('set-quality').onchange = (e) => patchSettings({ quality: e.target.value });
    document.getElementById('set-seek').onchange = (e) => patchSettings({ seekStep: Number(e.target.value) });

    view.querySelectorAll('[data-clear]').forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.clear;
        if (key === 'history') {
          state.history = [];
          state.historyHidden = {};
          state.historyClearedAt = Date.now();
        }
        if (key === 'favorites') state.favorites = {};
        if (key === 'progress') state.progress = {};
        saveState();
        btn.textContent = 'Очищено';
        setTimeout(() => { btn.textContent = 'Очистить'; }, 1200);
      };
    });

    const profileInput = document.getElementById('profile-name');
    const profileStatus = document.getElementById('profile-status');
    const profilePreview = document.getElementById('profile-avatar');
    const profileReset = document.getElementById('profile-reset');
    const fallbackName = official ? (official.name || official.email) : (acc ? (acc.name || acc.email) : '');
    const showProfile = () => {
      const has = !!settings().avatar;
      if (profilePreview) {
        profilePreview.classList.toggle('has-img', has);
        profilePreview.innerHTML = avatarContent(displayName(fallbackName));
      }
      if (profileReset) profileReset.hidden = !has;
    };
    const profileSave = document.getElementById('profile-save');
    if (profileSave) profileSave.onclick = () => {
      patchSettings({ profileName: (profileInput && profileInput.value ? profileInput.value : '').trim() });
      renderAccountChip();
      showProfile();
      if (profileStatus) profileStatus.textContent = 'Имя сохранено';
    };
    if (profileInput) {
      profileInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (profileSave) profileSave.click();
        }
      });
    }
    const profileFile = document.getElementById('profile-file');
    if (profileFile) {
      profileFile.onchange = async () => {
        const file = profileFile.files && profileFile.files[0];
        if (!file) return;
        if (profileStatus) profileStatus.textContent = 'Готовим аватар…';
        try {
          const avatar = await fileToAvatar(file);
          patchSettings({ avatar });
          renderAccountChip();
          showProfile();
          if (profileStatus) profileStatus.textContent = 'Аватар обновлён';
        } catch (err) {
          if (profileStatus) profileStatus.textContent = err && err.message ? err.message : String(err);
        } finally {
          profileFile.value = '';
        }
      };
    }
    if (profileReset) {
      profileReset.onclick = () => {
        patchSettings({ avatar: '' });
        renderAccountChip();
        showProfile();
        if (profileStatus) profileStatus.textContent = 'Аватар убран';
      };
    }

    const navConfig = document.getElementById('nav-config');
    if (navConfig) {
      navConfig.addEventListener('click', (e) => {
        const toggle = e.target.closest('[data-nav-toggle]');
        const move = e.target.closest('[data-nav-move]');
        if (toggle) {
          const key = toggle.dataset.navToggle;
          if (!key || key === 'home') return;
          const hidden = navHidden().slice();
          const index = hidden.indexOf(key);
          if (index >= 0) hidden.splice(index, 1);
          else hidden.push(key);
          patchSettings({ navHidden: hidden });
          applyNav();
          toggle.classList.toggle('on', !hidden.includes(key));
        } else if (move) {
          const row = move.closest('[data-nav-row]');
          if (!row) return;
          const key = row.dataset.navRow;
          const dir = Number(move.dataset.navMove) || 0;
          if (!key || key === 'home' || !dir) return;
          const order = navOrder();
          const from = order.indexOf(key);
          if (from < 0) return;
          /* Hidden sections take up no space in the sidebar, so a visible row
             skips over them: otherwise the arrow looks broken because nothing
             moves on screen. */
          const hiddenNow = navHidden();
          const shown = (k) => k === 'home' || !hiddenNow.includes(k);
          let to = from + dir;
          if (shown(key)) {
            while (to > 0 && to < order.length && !shown(order[to])) to += dir;
          }
          if (to < 0 || to >= order.length || order[to] === 'home' || to === from) return;
          [order[from], order[to]] = [order[to], order[from]];
          patchSettings({ navOrder: order });
          applyNav();
          navConfig.innerHTML = navConfigRows(settings());
        }
      });
    }
  }

  /* ---------------------------------------------------------------- player */

  function trackPrefs(entry) {
    if (!entry) return {};
    return {
      audioTitle: entry.audioTitle || '',
      subtitleLabel: entry.subtitleLabel || '',
      subtitlesDisabled: entry.subtitlesDisabled !== false
    };
  }

  function openPlayer(opts) {
    if (window.NitratePlayer) window.NitratePlayer.open(opts);
  }

  async function playById(id) {
    try {
      const [info, playlist] = await Promise.all([
        api('/info/' + encodeURIComponent(id)),
        api('/playlist?id=' + encodeURIComponent(id)).catch(() => null)
      ]);
      const base = { id: info.id, title: info.name, originName: info.origin_name, poster: info.poster, year: info.year, type: info.type };
      /* The account is authoritative, but a slow server must not hold the
         player on a black screen. The title page has usually synced this title
         already, so a fresh local entry means there is nothing to wait for. */
      const local = Store.progressFor(info.id);
      /* Overlap the media handshake with the account round trip below. */
      if (playlist && Array.isArray(playlist.seasons) && playlist.seasons.length) {
        const warmEp = local && local.season ? findEpisode(playlist, local.season, local.episode) : null;
        warmStream(playlist, warmEp ? warmEp.obj : (playlist.seasons[0].episodes[0] || null));
      } else {
        warmStream(playlist, null);
      }
      const fresh = local && Date.now() - (local.updatedAt || 0) < 60000;
      const remoteSaved = fresh ? null : await Promise.race([
        officialSyncTitle(info.id, base).catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 1200))
      ]);
      const saved = remoteSaved || local;
      const isSeries = !!(playlist && Array.isArray(playlist.seasons) && playlist.seasons.length);
      if (isSeries) {
        const first = playlist.seasons[0];
        const useSaved = saved && saved.season;
        openPlayer({
          ...base,
          cast: rankCast((info.people && info.people.actors) || []),
          playlist,
          season: useSaved ? saved.season : first.season,
          episode: useSaved ? saved.episode : (first.episodes[0] || {}).episode,
          position: useSaved ? saved.position : 0,
          ...trackPrefs(useSaved ? saved : null)
        });
      } else {
        openPlayer({ ...base, cast: rankCast((info.people && info.people.actors) || []), playlist, position: saved && !saved.season ? saved.position : 0, ...trackPrefs(saved && !saved.season ? saved : null) });
      }
    } catch (err) {
      toastError('Не удалось открыть: ' + err.message);
    }
  }

  function toastError(text) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  /* ---------------------------------------------------------------- router */

  function parseHash() {
    const raw = (location.hash || '#/home').slice(1);
    const [path, qs] = raw.split('?');
    return { path: path || '/home', params: new URLSearchParams(qs || '') };
  }

  function markNav(path) {
    nav.querySelectorAll('.nav-item').forEach((b) => {
      const route = (b.dataset.route || '').replace(/^#/, '');
      const active = path === route || (route !== '/home' && path.startsWith(route));
      b.classList.toggle('active', active);
    });
    const settingsBtn = document.querySelector('.nav-bottom .nav-item');
    if (settingsBtn) settingsBtn.classList.toggle('active', path === '/settings');
    moveNavPill();
  }

  function moveNavPill() {
    const pill = document.getElementById('nav-pill');
    if (!pill) return;
    const active = nav.querySelector('.nav-item.active');
    if (!active) {
      pill.style.opacity = '0';
      return;
    }
    pill.style.opacity = '1';
    pill.style.transform = 'translateY(' + active.offsetTop + 'px)';
  }

  /* Rebuilds the sidebar from the saved order and visibility. */
  function applyNav() {
    const items = visibleNavItems();
    nav.innerHTML = '<div id="nav-pill" class="nav-pill" aria-hidden="true"></div>' +
      items.map((it) => `<button class="nav-item" data-route="${it.route}" data-nav-key="${it.key}">` +
        `<span class="ico">${icon(it.icon)}</span><span>${esc(it.label)}</span></button>`).join('');
    const { path } = parseHash();
    nav.querySelectorAll('.nav-item').forEach((b) => {
      const route = (b.dataset.route || '').replace(/^#/, '');
      b.classList.toggle('active', path === route || (route !== '/home' && path.startsWith(route)));
    });
    moveNavPill();
  }

  let routeAnimTimer = 0;

  async function route() {
    const token = ++routeToken;
    /* A short enter animation for the new screen. Kept as a timed class so
       in-place re-renders (sliders, progress updates) do not re-animate. */
    if (viewEl) {
      document.body.classList.add('route-in');
      clearTimeout(routeAnimTimer);
      routeAnimTimer = setTimeout(() => document.body.classList.remove('route-in'), 380);
    }
    syncBgFx();
    const { path, params } = parseHash();
    markNav(path);
    saveActiveScroll();

    const key = location.hash || '#/home';
    const cached = viewCache.get(key);
    if (cached && !viewLooksPending(cached.el)) {
      activeViewKey = key;
      activeCacheEntry = { key, entry: cached };
      restoreView(cached);
      return;
    }
    if (cached) viewCache.delete(key);
    activeViewKey = key;
    activeCacheEntry = null;

    const parts = path.split('/').filter(Boolean);
    const head = parts[0] || 'home';

    if (head === 'home') return renderHome(token);
    if (head === 'catalog') return renderCatalog(parts[1] || 'films', params, token);
    if (head === 'search') return renderSearch(params, token);
    if (head === 'title') return renderTitle(parts[1], token);
    if (head === 'person') return renderPerson(parts[1], token);
    if (head === 'library') return renderLibrary(params.get('tab') || 'continue', token);
    if (head === 'settings') return renderSettings(params, token);
    location.hash = '#/home';
  }

  /* ---------------------------------------------------------------- events */

  document.addEventListener('click', () => closeDropdowns());

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;

    if (action === 'open') {
      if (e.target.closest('[data-action="fav"]')) return;
      location.hash = '#/title/' + el.dataset.id;
    } else if (action === 'forget') {
      e.stopPropagation();
      Store.forgetProgress(el.dataset.id);
      /* The view is cached, so drop the card from the DOM right away instead
         of waiting for the next navigation to rebuild the shelf. */
      const card = el.closest('.card');
      const row = card && card.closest('.row-block');
      if (card) {
        card.style.transition = 'opacity .16s var(--ease), transform .16s var(--ease)';
        card.style.opacity = '0';
        card.style.transform = 'scale(.96)';
        setTimeout(() => {
          card.remove();
          if (row && !row.querySelector('.card')) row.remove();
        }, 170);
      }
    } else if (action === 'forget-history') {
      e.stopPropagation();
      const id = String(el.dataset.id);
      state.history = (state.history || []).filter((h) => String(h.id) !== id);
      state.historyHidden = state.historyHidden || {};
      state.historyHidden[id] = Date.now();
      const hiddenKeys = Object.keys(state.historyHidden);
      if (hiddenKeys.length > 200) {
        hiddenKeys.sort((a, b) => (state.historyHidden[a] || 0) - (state.historyHidden[b] || 0));
        hiddenKeys.slice(0, hiddenKeys.length - 200).forEach((k) => delete state.historyHidden[k]);
      }
      saveState();
      invalidateViews((key) => key.startsWith('#/library') || key.startsWith('#/home'));
      const card = el.closest('.card');
      if (card) {
        card.style.transition = 'opacity .16s var(--ease), transform .16s var(--ease)';
        card.style.opacity = '0';
        card.style.transform = 'scale(.96)';
        setTimeout(() => card.remove(), 170);
      }
      const chip = document.querySelector('.lib-tabs [data-key="history"]');
      if (chip) chip.textContent = 'История (' + state.history.length + ')';
      if (!state.history.length) renderLibrary('history', routeToken);
    } else if (action === 'clear-history') {
      e.stopPropagation();
      state.history = [];
      state.historyHidden = {};
      state.historyClearedAt = Date.now();
      saveState();
      invalidateViews((key) => key.startsWith('#/library') || key.startsWith('#/home'));
      renderLibrary('history', routeToken);
    } else if (action === 'unfav') {
      e.stopPropagation();
      const id = String(el.dataset.id);
      const item = findItem(id);
      if (!item) return;
      if ((state.favorites || {})[id]) Store.toggleFavorite(item);
      const card = el.closest('.card');
      if (card) {
        card.style.transition = 'opacity .16s var(--ease), transform .16s var(--ease)';
        card.style.opacity = '0';
        card.style.transform = 'scale(.96)';
        setTimeout(() => card.remove(), 170);
      }
      const left = Object.keys(state.favorites || {}).length;
      const chip = document.querySelector('.lib-tabs [data-key="favorites"]');
      if (chip) chip.textContent = 'Избранное (' + left + ')';
      if (!left) renderLibrary('favorites', routeToken);
    } else if (action === 'fav') {
      e.stopPropagation();
      const item = findItem(el.dataset.id);
      if (!item) return;
      const on = Store.toggleFavorite(item);
      el.classList.toggle('on', on);
    } else if (action === 'play') {
      playById(el.dataset.id);
    } else if (action === 'more') {
      location.hash = el.dataset.href;
    } else if (action === 'category') {
      const params = new URLSearchParams(location.hash.split('?')[1] || '');
      location.hash = '#/catalog/' + el.dataset.key + (params.toString() ? '?' + params.toString() : '');
    } else if (action === 'masterpieces') {
      location.hash = '#/catalog/all?genre=' + encodeURIComponent(MASTERPIECE_GENRE);
    } else if (action === 'reset-filters') {
      const cat = (location.hash.match(/#\/catalog\/([^?]+)/) || [])[1] || 'films';
      location.hash = '#/catalog/' + cat;
    } else if (action === 'lib-tab') {
      location.hash = '#/library?tab=' + el.dataset.key;
    } else if (action === 'search-mode') {
      const q = document.getElementById('search-input')?.value.trim() || '';
      location.hash = '#/search?q=' + encodeURIComponent(q) + (el.dataset.key === 'actors' ? '&mode=actors' : '');
    } else if (action === 'person') {
      location.hash = '#/person/' + el.dataset.id;
    } else if (action === 'actor-search') {
      /* The source has no filmography endpoint, so a plain title search lands on
         films whose *name* contains the actor's name. Land on the actor instead. */
      location.hash = '#/search?q=' + encodeURIComponent(el.dataset.name) + '&mode=actors';
    } else if (action === 'trailer') {
      window.nitrate.openExternal(el.dataset.href);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (window.NitratePlayer && window.NitratePlayer.isOpen()) return;
    if (e.target && e.target.closest && e.target.closest('.dd')) return;
    const tag = (e.target && e.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (e.key === '/' && !typing) {
      e.preventDefault();
      location.hash = '#/search';
      setTimeout(() => document.getElementById('search-input')?.focus(), 60);
      return;
    }
    if (e.key === 'Escape' && typing) {
      e.target.blur();
      return;
    }
    if (typing) return;

    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      const moved = moveFocus(e.key);
      if (moved) e.preventDefault();
      return;
    }
    if (e.key === 'Enter') {
      const card = e.target.closest && e.target.closest('.card, .ep, .actor-card, .cast-card');
      if (card && !e.target.closest('button')) {
        e.preventDefault();
        card.click();
      }
    }
  });

  function navItems() {
    const scope = (document.activeElement && document.activeElement.closest('#nav')) ? '#nav' : '#view';
    return Array.from(document.querySelectorAll(scope + ' .card, ' + scope + ' .ep, ' + scope + ' .actor-card, ' + scope + ' .cast-card, ' + scope + ' .chip, ' + scope + ' .btn, ' + scope + ' .nav-item, ' + scope + ' .setting-row .btn'))
      .filter((el) => el.offsetParent !== null && !el.disabled);
  }

  function moveFocus(key) {
    const items = navItems();
    if (!items.length) return false;
    const active = document.activeElement;
    let current = items.includes(active) ? active : null;

    if (!current) {
      const preferred = items.find((el) => el.classList.contains('card')) || items[0];
      preferred.focus();
      preferred.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    }

    const cur = current.getBoundingClientRect();
    const cx = cur.left + cur.width / 2;
    const cy = cur.top + cur.height / 2;
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];

    let best = null;
    let bestScore = Infinity;
    for (const el of items) {
      if (el === current) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dx = x - cx;
      const dy = y - cy;
      const along = dx * dir[0] + dy * dir[1];
      if (along <= 8) continue;
      const across = Math.abs(dx * dir[1]) + Math.abs(dy * dir[0]);
      const score = along + across * 2.4;
      if (score < bestScore) { bestScore = score; best = el; }
    }

    if (best) {
      best.focus();
      best.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    }
    return false;
  }

  function findItem(id) {
    const el = Array.from(document.querySelectorAll('.card[data-id]')).find((c) => c.dataset.id === String(id));
    if (el && el.dataset.title) {
      return {
        id: el.dataset.id,
        name: el.dataset.title,
        title: el.dataset.title,
        poster: el.dataset.poster || '',
        year: el.dataset.year || '',
        type: Number(el.dataset.type) || 0
      };
    }
    const fromFav = (state.favorites || {})[String(id)];
    if (fromFav) return { ...fromFav, name: fromFav.title };
    const entry = Object.values(state.progress || {}).find((p) => String(p.id) === String(id));
    if (entry) return { id: entry.id, name: entry.title, title: entry.title, poster: entry.poster, year: entry.year, type: entry.type };
    const hist = (state.history || []).find((h) => String(h.id) === String(id));
    if (hist) return { id: hist.id, name: hist.title, title: hist.title, poster: hist.poster, year: hist.year, type: hist.type };
    return { id, name: '', title: '', poster: '', year: '', type: 0 };
  }

  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || img.dataset.failed) return;
    img.dataset.failed = '1';
    const parent = img.parentElement;
    if (parent && parent.classList.contains('card-poster')) {
      img.remove();
      parent.classList.add('img-fallback');
      return;
    }
    const ph = document.createElement('div');
    ph.className = (img.className ? img.className + ' ' : '') + 'img-ph';
    ph.setAttribute('role', 'img');
    ph.setAttribute('aria-label', img.alt || '');
    img.replaceWith(ph);
  }, true);

  /* Pointer spotlight on posters — a quiet React Bits-style hover. */
  view.addEventListener('pointermove', (e) => {
    const poster = e.target && e.target.closest ? e.target.closest('.card-poster') : null;
    if (!poster) return;
    const r = poster.getBoundingClientRect();
    poster.style.setProperty('--mx', (e.clientX - r.left) + 'px');
    poster.style.setProperty('--my', (e.clientY - r.top) + 'px');
  }, { passive: true });

  window.addEventListener('resize', () => {
    view.querySelectorAll('.row-scroll').forEach((s) => { if (s.__sync) s.__sync(); });
    moveNavPill();
  });

  /* ClickSpark (React Bits): a short monochrome spark on press. */
  const fx = document.getElementById('fx');
  const fxCtx = fx ? fx.getContext('2d') : null;
  let sparks = [];
  let fxRaf = 0;

  function sizeFx() {
    if (!fx || !fxCtx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    fx.width = Math.floor(window.innerWidth * dpr);
    fx.height = Math.floor(window.innerHeight * dpr);
    fx.style.width = window.innerWidth + 'px';
    fx.style.height = window.innerHeight + 'px';
    fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function tickFx() {
    if (!fxCtx) return;
    fxCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    sparks = sparks.filter((s) => s.life > 0.02);
    for (const s of sparks) {
      s.x += s.vx;
      s.y += s.vy;
      s.vx *= 0.93;
      s.vy *= 0.93;
      s.life *= 0.9;
      fxCtx.strokeStyle = 'rgba(255,255,255,' + (s.life * 0.55).toFixed(3) + ')';
      fxCtx.lineWidth = 1.4;
      fxCtx.beginPath();
      fxCtx.moveTo(s.x, s.y);
      fxCtx.lineTo(s.x - s.vx * 3, s.y - s.vy * 3);
      fxCtx.stroke();
    }
    if (sparks.length) fxRaf = requestAnimationFrame(tickFx);
    else { fxRaf = 0; fxCtx.clearRect(0, 0, window.innerWidth, window.innerHeight); }
  }

  if (fxCtx) {
    sizeFx();
    window.addEventListener('resize', sizeFx);
    document.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      for (let i = 0; i < 8; i++) {
        const a = (Math.PI * 2 * i) / 8 + Math.random() * 0.4;
        const speed = 1.6 + Math.random() * 1.6;
        sparks.push({ x: e.clientX, y: e.clientY, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, life: 1 });
      }
      if (!fxRaf) fxRaf = requestAnimationFrame(tickFx);
    }, { passive: true });
  }

  /* Delegated so the sidebar can be rebuilt after reordering without losing
     the click handler. The settings button lives outside #nav in .nav-bottom,
     so the whole sidebar is the delegation root. */
  const sidebar = document.getElementById('sidebar');
  if (sidebar) sidebar.addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-item[data-route]');
    if (btn) location.hash = btn.dataset.route;
  });

  const accountChip = document.getElementById('nav-account');
  if (accountChip) {
    accountChip.addEventListener('click', () => {
      const target = '#/settings?focus=account';
      if (location.hash === target) route();
      else location.hash = target;
    });
  }

  /* ----------------------------------------------------------- window chrome */

  const winMax = document.getElementById('win-max');
  if (window.nitrate && window.nitrate.win) {
    const winMin = document.getElementById('win-min');
    const winClose = document.getElementById('win-close');
    if (winMin) winMin.addEventListener('click', () => window.nitrate.win.minimize());
    if (winMax) winMax.addEventListener('click', () => window.nitrate.win.toggleMaximize());
    if (winClose) winClose.addEventListener('click', () => window.nitrate.win.close());
    window.nitrate.win.onState((s) => {
      document.body.classList.toggle('is-fullscreen', !!(s && s.fullscreen));
      if (!winMax) return;
      const use = winMax.querySelector('use');
      if (use) use.setAttribute('href', s && s.maximized ? '#i-win-restore' : '#i-win-max');
      winMax.title = s && s.maximized ? 'Восстановить' : 'Развернуть';
      winMax.setAttribute('aria-label', winMax.title);
    });
  }

  if (window.NitratePlayer) {
    window.NitratePlayer.onUpdate = () => {
      syncBgFx();
      if (window.NitratePlayer.isOpen && window.NitratePlayer.isOpen()) return;
      if ((location.hash || '').startsWith('#/library')) renderLibrary(new URLSearchParams(location.hash.split('?')[1] || '').get('tab') || 'continue', routeToken);
    };
  }

  /* ------------------------------------------------------------- backdrop */

  const THEMES = [
    ['graphite', 'Графит', '#15181d'],
    ['warm', 'Тёплый', '#1b1713'],
    ['cool', 'Холодный', '#131920'],
    ['contrast', 'Контраст', '#141414'],
    ['rose', 'Розовый', '#2a1522'],
    ['lilac', 'Лаванда', '#1e1629'],
    ['mint', 'Мята', '#0f211c'],
    ['ember', 'Терракота', '#2a1712']
  ];
  const BG_EFFECTS = [
    ['none', 'Без фона'],
    ['triangles', 'Геометрия'],
    ['grid', 'Сетка'],
    ['dots', 'Точки'],
    ['waves', 'Волны'],
    ['stars', 'Звёзды'],
    ['aurora', 'Сияние'],
    ['orbits', 'Орбиты'],
    ['scan', 'Скан']
  ];

  function applyTheme() {
    const t = settings().theme;
    const color = String(settings().themeColor || '');
    const custom = /^#[0-9a-f]{6}$/i.test(color);
    document.documentElement.setAttribute('data-theme', custom ? 'custom' : (THEMES.some(([k]) => k === t) ? t : 'graphite'));
    applyThemeColor(custom ? color : '');
  }

  function hexToHsl(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
    if (!m) return null;
    const r = parseInt(m[1], 16) / 255;
    const g = parseInt(m[2], 16) / 255;
    const b = parseInt(m[3], 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > .5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h * 360, s * 100, l * 100];
  }

  function hslToHex(h, s, l) {
    h = ((Number(h) % 360) + 360) % 360 / 360;
    s = Math.max(0, Math.min(100, Number(s))) / 100;
    l = Math.max(0, Math.min(100, Number(l))) / 100;
    if (!s) {
      const v = Math.round(l * 255);
      return '#' + [v, v, v].map((x) => x.toString(16).padStart(2, '0')).join('');
    }
    const q = l < .5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue = (t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return '#' + [hue(h + 1 / 3), hue(h), hue(h - 1 / 3)]
      .map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
  }

  /* A custom interface theme is the picked colour turned into a full dark
     palette: the colour sets the hue, the app keeps its own contrast ramp. */
  function applyThemeColor(hex) {
    const root = document.documentElement;
    const keys = ['--bg', '--bg-deep', '--surface', '--surface-2', '--surface-3', '--line', '--line-2', '--text', '--text-2', '--text-3'];
    if (!hex) { keys.forEach((k) => root.style.removeProperty(k)); return; }
    const hsl = hexToHsl(hex);
    if (!hsl) return;
    const depth = Math.max(60, Math.min(160, Number(settings().themeDepth ?? 100))) / 100;
    const h = hsl[0].toFixed(0);
    const sat = Math.min(26, Math.max(6, hsl[1] * 0.34));
    const hslStr = (s, l) => 'hsl(' + h + ', ' + s.toFixed(1) + '%, ' + (l * depth).toFixed(1) + '%)';
    root.style.setProperty('--bg', hslStr(sat * 0.55, 4.2));
    root.style.setProperty('--bg-deep', hslStr(sat * 0.55, 2.8));
    root.style.setProperty('--surface', hslStr(sat * 0.8, 6.6));
    root.style.setProperty('--surface-2', hslStr(sat, 8.8));
    root.style.setProperty('--surface-3', hslStr(sat, 12.2));
    root.style.setProperty('--line', 'hsla(' + h + ', ' + sat.toFixed(0) + '%, 92%, .07)');
    root.style.setProperty('--line-2', 'hsla(' + h + ', ' + sat.toFixed(0) + '%, 92%, .14)');
    root.style.setProperty('--text', hslStr(Math.min(10, sat * 0.3), 95));
    root.style.setProperty('--text-2', hslStr(Math.min(12, sat * 0.36), 66));
    root.style.setProperty('--text-3', hslStr(Math.min(12, sat * 0.36), 47));
  }

  const bgfx = document.getElementById('bgfx');
  const bgctx = bgfx ? bgfx.getContext('2d') : null;
  /* The player covers the global canvas, so the settings panel gets its own
     copy of the same effect drawn into this canvas. */
  const panelBg = document.getElementById('panel-bgfx');
  const panelCtx = panelBg ? panelBg.getContext('2d') : null;
  let bgRaf = 0;
  let bgLast = 0;
  let bgClock = 0;
  let bgMode = 'none';
  let bgAmp = 0;
  let bgOn = false;
  let bgDpr = 1;

  function playerVisible() {
    const el = document.getElementById('player');
    return !!el && !el.hidden;
  }

  function panelVisible() {
    const el = document.getElementById('player-panel');
    return !!el && !el.hidden;
  }

  function bgAllowed() {
    // Effects visible on all routes, not just home
    return true;
  }

  /* While a video is on screen the full-screen effect must not animate. A full
     canvas repaint on top of the (colour-graded) video kept the compositor busy
     and produced visible frame drops, so the pattern is painted once and then
     frozen. The settings panel keeps its live copy: it is small and the user is
     not watching the film while it is open. */
  function bgAnimating() {
    if (document.visibilityState === 'hidden') return false;
    if (playerVisible()) return panelVisible();
    return true;
  }

  function sizeBg() {
    if (!bgfx || !bgctx) return;
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    bgDpr = dpr;
    bgfx.width = Math.floor(window.innerWidth * dpr);
    bgfx.height = Math.floor(window.innerHeight * dpr);
    bgfx.style.width = window.innerWidth + 'px';
    bgfx.style.height = window.innerHeight + 'px';
    bgctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (panelBg && panelCtx && panelBg.clientWidth) {
      const pw = panelBg.clientWidth;
      const ph = panelBg.clientHeight;
      panelBg.width = Math.floor(pw * dpr);
      panelBg.height = Math.floor(ph * dpr);
      panelBg.style.width = pw + 'px';
      panelBg.style.height = ph + 'px';
      panelCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function drawTriangles(ctx, w, h, t) {
    /* Floating geometric shapes: a loose field of triangles, diamonds,
       hexagons and squares drifting on their own slow orbits instead of a
       wall-to-wall wire mesh. */
    const count = Math.round(10 + 8 * bgAmp);
    ctx.lineWidth = 1.4;
    for (let i = 0; i < count; i++) {
      const seed = i * 78.233;
      const baseX = ((Math.sin(seed * 1.7) * 0.5 + 0.5) * 1.16 - 0.08) * w;
      const baseY = ((Math.cos(seed * 2.3) * 0.5 + 0.5) * 1.16 - 0.08) * h;
      const driftX = Math.sin(t * (0.10 + (i % 5) * 0.035) + seed) * (46 + (i % 4) * 12);
      const driftY = Math.cos(t * (0.08 + (i % 3) * 0.04) + seed * 1.4) * (38 + (i % 5) * 10);
      const size = 18 + ((i * 37) % 54) + 14 * bgAmp;
      const sides = [3, 3, 3, 4, 6][i % 5];
      const spin = t * (0.10 + (i % 6) * 0.03) * (i % 2 ? -1 : 1) + seed;
      const pulse = 0.5 + 0.5 * Math.sin(t * 0.5 + seed);
      ctx.save();
      ctx.translate(baseX + driftX, baseY + driftY);
      ctx.rotate(spin);
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.10 + pulse * 0.22 * bgAmp).toFixed(3) + ')';
      if (i % 7 === 0) ctx.fillStyle = 'rgba(255,255,255,' + (0.018 + pulse * 0.035 * bgAmp).toFixed(3) + ')';
      ctx.beginPath();
      for (let k = 0; k <= sides; k++) {
        const a = (k / sides) * Math.PI * 2 - Math.PI / 2;
        const px = Math.cos(a) * size;
        const py = Math.sin(a) * size;
        if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      if (i % 7 === 0) ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawGrid(ctx, w, h, t) {
    const step = 68;
    const off = (t * 9) % step;
    ctx.lineWidth = 1;
    for (let x = -step + off; x < w + step; x += step) {
      const fade = 0.5 + 0.5 * Math.sin(x * 0.01 + t * 0.3);
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.055 + fade * 0.12 * bgAmp).toFixed(3) + ')';
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let y = -step + off; y < h + step; y += step) {
      const fade = 0.5 + 0.5 * Math.cos(y * 0.012 + t * 0.26);
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.05 + fade * 0.10 * bgAmp).toFixed(3) + ')';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
  }

  function drawDots(ctx, w, h, t) {
    const step = 40;
    const cx = w * 0.5, cy = h * 0.42;
    for (let y = step / 2; y < h; y += step) {
      for (let x = step / 2; x < w; x += step) {
        const d = Math.hypot(x - cx, y - cy);
        const pulse = 0.5 + 0.5 * Math.sin(t * 1.1 - d * 0.012);
        const r = 0.7 + pulse * 1.5 * bgAmp;
        ctx.fillStyle = 'rgba(255,255,255,' + (0.09 + pulse * 0.18 * bgAmp).toFixed(3) + ')';
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  function drawWaves(ctx, w, h, t) {
    ctx.lineWidth = 1.2;
    for (let i = 0; i < 5; i++) {
      const base = h * (0.24 + i * 0.15);
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.07 + (0.12 - i * 0.014) * bgAmp).toFixed(3) + ')';
      ctx.beginPath();
      for (let x = -20; x <= w + 20; x += 14) {
        const y = base + Math.sin(x * 0.0052 + t * 0.5 + i * 0.9) * (26 + i * 7)
          + Math.sin(x * 0.0017 - t * 0.32 + i) * 18;
        if (x === -20) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }

  function fxHash(n) {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return x - Math.floor(x);
  }

  function drawStars(ctx, w, h, t) {
    const count = Math.max(36, Math.min(220, Math.floor(w * h / 9000)));
    for (let i = 0; i < count; i++) {
      const seed = i + 1;
      const speed = 5 + fxHash(seed * 2.1) * 16;
      const x = ((fxHash(seed) * w + t * speed) % (w + 60)) - 30;
      const y = ((fxHash(seed * 3.7) * h + t * speed * 0.22) % (h + 60)) - 30;
      const twinkle = 0.5 + 0.5 * Math.sin(t * (1.1 + fxHash(seed * 5.3)) + i * 0.7);
      const alpha = 0.08 + twinkle * 0.3 * bgAmp;
      const r = 0.5 + twinkle * 1.1 * bgAmp;
      ctx.fillStyle = 'rgba(255,255,255,' + alpha.toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      if (i % 19 === 0) {
        ctx.strokeStyle = 'rgba(255,255,255,' + (alpha * 0.55).toFixed(3) + ')';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - speed * 1.8, y - speed * 0.4); ctx.stroke();
      }
    }
  }

  function drawAurora(ctx, w, h, t) {
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    for (let b = 0; b < 4; b++) {
      const base = h * (0.16 + b * 0.19);
      const amplitude = 26 + b * 12;
      const alpha = (0.045 + 0.085 * bgAmp) * (1 - b * 0.12);
      const grad = ctx.createLinearGradient(0, base - amplitude, 0, base + amplitude * 2.6);
      grad.addColorStop(0, 'rgba(255,255,255,0)');
      grad.addColorStop(0.45, 'rgba(255,255,255,' + alpha.toFixed(3) + ')');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      for (let x = -20; x <= w + 20; x += 12) {
        const y = base
          + Math.sin(x * 0.0045 + t * 0.42 + b * 1.3) * amplitude
          + Math.sin(x * 0.011 - t * 0.27 + b * 2.1) * amplitude * 0.36;
        if (x === -20) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      for (let x = w + 20; x >= -20; x -= 12) {
        const y = base + amplitude * 1.7
          + Math.sin(x * 0.0045 + t * 0.42 + b * 1.3 + 0.6) * amplitude * 0.7;
        ctx.lineTo(x, y);
      }
      ctx.closePath(); ctx.fill();
    }
    ctx.restore();
  }

  function drawOrbits(ctx, w, h, t) {
    const cx = w * 0.5;
    const cy = h * 0.48;
    const max = Math.min(w, h) * 0.47;
    for (let i = 0; i < 5; i++) {
      const rx = max * (0.3 + i * 0.17);
      const ry = rx * (0.42 + (i % 2) * 0.12);
      const rot = t * 0.16 * (i % 2 ? -1 : 1) + i * 0.5;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rot);
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.06 + 0.14 * bgAmp * (1 - i * 0.1)).toFixed(3) + ')';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
      const a = t * (0.42 + i * 0.06) + i * 1.7;
      ctx.fillStyle = 'rgba(255,255,255,' + (0.18 + 0.35 * bgAmp).toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(Math.cos(a) * rx, Math.sin(a) * ry, 1.6 + bgAmp * 1.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawScan(ctx, w, h, t) {
    const step = 9;
    for (let y = ((t * 26) % step) - step; y < h; y += step) {
      ctx.fillStyle = 'rgba(255,255,255,' + (0.018 + 0.035 * bgAmp).toFixed(3) + ')';
      ctx.fillRect(0, y, w, 1);
    }
    for (let i = 0; i < 3; i++) {
      ctx.strokeStyle = 'rgba(255,255,255,' + (0.05 + 0.12 * bgAmp * (1 - i * 0.2)).toFixed(3) + ')';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let x = -10; x <= w + 10; x += 10) {
        const y = h * (0.3 + i * 0.2)
          + Math.sin(x * 0.014 + t * (0.6 + i * 0.12) + i) * 18
          + Math.sin(x * 0.004 - t * 0.3) * 10;
        if (x === -10) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    const sx = ((t * 90) % (w + 220)) - 110;
    const sweep = ctx.createLinearGradient(sx - 90, 0, sx + 90, 0);
    sweep.addColorStop(0, 'rgba(255,255,255,0)');
    sweep.addColorStop(0.5, 'rgba(255,255,255,' + (0.05 + 0.08 * bgAmp).toFixed(3) + ')');
    sweep.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sweep;
    ctx.fillRect(sx - 90, 0, 180, h);
  }

  let extraFxSurfaces = [];

  function collectFxSurfaces() {
    extraFxSurfaces = [];
    document.querySelectorAll('[data-fx-surface]').forEach((host) => {
      if (panelBg && host === panelBg.parentElement) return;
      let canvas = host.querySelector(':scope > .fx-surface');
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.className = 'fx-surface';
        canvas.setAttribute('aria-hidden', 'true');
        host.insertBefore(canvas, host.firstChild);
      }
      const ctx = canvas.getContext('2d');
      if (ctx) extraFxSurfaces.push({ host, canvas, ctx, w: 0, h: 0 });
    });
    sizeExtraSurfaces();
    applyExtraFxVisibility();
    /* A freshly created or resized canvas starts blank. Paint it right away
       instead of leaving a gap until the next animation tick, which would show
       as a short flash of the pattern disappearing after a navigation. */
    repaintSurfaces();
  }

  function sizeExtraSurfaces() {
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    extraFxSurfaces.forEach((s) => {
      const w = Math.floor(s.host.clientWidth);
      const h = Math.floor(s.host.clientHeight);
      if (!w || !h) return;
      if (s.w === w && s.h === h && s.canvas.width) return;
      s.w = w;
      s.h = h;
      s.canvas.width = Math.floor(w * dpr);
      s.canvas.height = Math.floor(h * dpr);
      s.canvas.style.width = w + 'px';
      s.canvas.style.height = h + 'px';
      s.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
  }

  function applyExtraFxVisibility() {
    extraFxSurfaces.forEach((s) => {
      const visible = bgOn && s.w > 0 && s.h > 0;
      s.host.classList.toggle('fx-on', visible);
      if (!visible && s.canvas.width) s.ctx.clearRect(0, 0, s.w, s.h);
    });
  }

  function drawBgPattern(ctx, w, h) {
    if (!ctx) return;
    if (bgMode === 'triangles') drawTriangles(ctx, w, h, bgClock);
    else if (bgMode === 'grid') drawGrid(ctx, w, h, bgClock);
    else if (bgMode === 'dots') drawDots(ctx, w, h, bgClock);
    else if (bgMode === 'waves') drawWaves(ctx, w, h, bgClock);
    else if (bgMode === 'stars') drawStars(ctx, w, h, bgClock);
    else if (bgMode === 'aurora') drawAurora(ctx, w, h, bgClock);
    else if (bgMode === 'orbits') drawOrbits(ctx, w, h, bgClock);
    else if (bgMode === 'scan') drawScan(ctx, w, h, bgClock);
  }

  function drawBgTo(ctx, w, h) {
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    drawBgPattern(ctx, w, h);
  }

  function bgTick(ts) {
    if (!bgOn || !bgAnimating()) { bgRaf = 0; return; }
    /* Small surfaces do not need 60 FPS; the global canvas stays smooth
       enough at 30 and the whole effect engine gets cheaper. Over a playing
       video only the small settings panel needs the pattern, so 20 FPS is
       plenty and leaves the GPU to the film. */
    const step = playerVisible() ? 50 : 32;
    if (bgLast && ts - bgLast < step) {
      bgRaf = requestAnimationFrame(bgTick);
      return;
    }
    if (!bgLast) bgLast = ts;
    bgClock += Math.min(60, ts - bgLast) / 1000;
    bgLast = ts;
    drawBgTo(bgctx, window.innerWidth, window.innerHeight);
    paintSurfaces();
    bgRaf = requestAnimationFrame(bgTick);
  }

  /* Surfaces do not run their own copy of the animation: they sample the same
     bitmap at their own place on screen, so the pattern is continuous from the
     wall into a hero or the player panel instead of repeating at random. */
  function blitRegion(ctx, w, h, left, top) {
    if (!ctx || !bgfx || !bgDpr) return;
    ctx.clearRect(0, 0, w, h);
    const sx = Math.round(left * bgDpr);
    const sy = Math.round(top * bgDpr);
    const sw = Math.max(1, Math.round(w * bgDpr));
    const sh = Math.max(1, Math.round(h * bgDpr));
    if (sx + sw <= 0 || sy + sh <= 0 || sx >= bgfx.width || sy >= bgfx.height) return;
    ctx.drawImage(bgfx, sx, sy, sw, sh, 0, 0, w, h);
  }

  function paintSurfaces() {
    sizeExtraSurfaces();
    applyExtraFxVisibility();
    repaintSurfaces();
  }

  /* Blit-only pass: used by the animation clock and by the scroll handler,
     which must not trigger layout invalidation while the page is moving. */
  function repaintSurfaces() {
    extraFxSurfaces.forEach((s) => {
      if (!s.w || !s.h || !s.host.isConnected || !s.host.classList.contains('fx-on')) return;
      /* Use the canvas rect, not the host: cards have a border, and sampling
         from the border box would shift the pattern by that border width. */
      const rect = s.canvas.getBoundingClientRect();
      blitRegion(s.ctx, s.w, s.h, rect.left, rect.top);
    });
    if (panelCtx && panelBg && panelBg.clientWidth && panelBg.parentElement &&
        panelBg.parentElement.classList.contains('bgfx-on')) {
      const rect = panelBg.getBoundingClientRect();
      blitRegion(panelCtx, panelBg.clientWidth, panelBg.clientHeight, rect.left, rect.top);
    }
  }

  /* Player mode: the global canvas is hidden behind an opaque #player, so it is
     not worth painting. Only the small visible surfaces (player bar, settings
     panel) are drawn, directly at their own size and screen position. Same
     clock and coordinates as the full-screen wallpaper, so the pattern still
     lines up, but the GPU only touches a couple of thin strips. */
  function paintDirect(ctx, canvas, w, h) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(-rect.left, -rect.top);
    drawBgPattern(ctx, window.innerWidth, window.innerHeight);
    ctx.restore();
  }

  let surfRaf = 0;
  let surfLast = 0;

  function surfTick(ts) {
    if (!bgOn || bgAnimating()) { surfRaf = 0; return; }
    if (surfLast && ts - surfLast < 32) {
      surfRaf = requestAnimationFrame(surfTick);
      return;
    }
    if (!surfLast) surfLast = ts;
    bgClock += Math.min(60, ts - surfLast) / 1000;
    surfLast = ts;
    extraFxSurfaces.forEach((s) => {
      if (!s.w || !s.h || !s.host.isConnected || !s.host.classList.contains('fx-on')) return;
      paintDirect(s.ctx, s.canvas, s.w, s.h);
    });
    if (panelCtx && panelBg && panelBg.clientWidth && panelBg.parentElement &&
        panelBg.parentElement.classList.contains('bgfx-on')) {
      paintDirect(panelCtx, panelBg, panelBg.clientWidth, panelBg.clientHeight);
    }
    surfRaf = requestAnimationFrame(surfTick);
  }

  function syncBgFx() {
    if (!bgfx || !bgctx) return;
    const s = settings();
    bgMode = BG_EFFECTS.some(([k]) => k === s.bgEffect) ? s.bgEffect : 'none';
    bgAmp = Math.max(0, Math.min(100, Number(s.bgIntensity ?? 45))) / 100;
    bgOn = bgMode !== 'none' && bgAmp > 0.02 && bgAllowed();
    collectFxSurfaces();
    bgfx.classList.toggle('on', bgOn && bgAnimating());
    if (panelBg && panelBg.parentElement) panelBg.parentElement.classList.toggle('bgfx-on', bgOn);
    applyExtraFxVisibility();
    if (bgOn && bgAnimating()) {
      if (!bgRaf) { bgLast = 0; bgRaf = requestAnimationFrame(bgTick); }
      if (surfRaf) { cancelAnimationFrame(surfRaf); surfRaf = 0; }
    } else if (bgOn) {
      if (bgRaf) { cancelAnimationFrame(bgRaf); bgRaf = 0; }
      if (!surfRaf) { surfLast = 0; surfRaf = requestAnimationFrame(surfTick); }
    }
    if (!bgOn) {
      if (bgRaf) { cancelAnimationFrame(bgRaf); bgRaf = 0; }
      if (surfRaf) { cancelAnimationFrame(surfRaf); surfRaf = 0; }
      bgctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      if (panelCtx && panelBg && panelBg.clientWidth) panelCtx.clearRect(0, 0, panelBg.clientWidth, panelBg.clientHeight);
    }
  }

  if (bgctx) {
    sizeBg();
    window.addEventListener('resize', () => { sizeBg(); sizeExtraSurfaces(); });
  }
  /* The panel has no box while hidden, so player.js asks us to re-size when
     it opens and again whenever settings change. */
  window.addEventListener('nitrate:panel-bgfx', () => { sizeBg(); syncBgFx(); });
  /* Opening/closing the player changes whether the wallpaper may animate. */
  window.addEventListener('nitrate:player-visibility', () => { sizeBg(); syncBgFx(); });

  /* Local surfaces show the same screen-space pattern as the wall, so they must
     follow the page while it scrolls. The animation clock alone refreshes them
     at 30 FPS, which makes the copies lag and snap during a scroll. Scroll
     events are dispatched before paint in the same frame, so a blit-only pass
     here lands in the frame that is about to be shown — no extra rAF lag. */
  function followScroll() {
    if (!bgOn) return;
    repaintSurfaces();
  }
  const viewEl = document.getElementById('view');
  if (viewEl) viewEl.addEventListener('scroll', followScroll, { passive: true });
  window.addEventListener('scroll', followScroll, { passive: true });

  /* ------------------------------------------------------------------ boot */

  /* The shell asks for this explicitly before it closes the window (Tauri has
     no synchronous store write), so the last progress and watched marks are on
     disk before the process goes away. */
  function flushState() {
    try {
      if (window.NitratePlayer && window.NitratePlayer.flush) window.NitratePlayer.flush();
      flushOfficialProgress();
      mirrorAccount();
      window.nitrate.store.setSync(state);
    } catch {
      /* closing anyway */
    }
  }
  window.__nitrateFlush = flushState;

  window.addEventListener('beforeunload', flushState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && window.NitratePlayer && window.NitratePlayer.flush) {
      window.NitratePlayer.flush();
      flushOfficialProgress();
    }
  });

  async function boot() {
    try {
      const stored = await window.nitrate.store.get();
      state = {
        settings: { ...DEFAULT_SETTINGS, ...(stored.settings || {}) },
        progress: stored.progress || {},
        favorites: stored.favorites || {},
        history: stored.history || [],
        historyHidden: stored.historyHidden || {},
        historyClearedAt: stored.historyClearedAt || 0,
        hiddenContinue: stored.hiddenContinue || {},
        watched: stored.watched || {},
        account: stored.account || null,
        accounts: stored.accounts || {},
        guest: stored.guest || emptyLibrary(),
        official: stored.official || null
      };
      if (state.account) {
        const acc = state.accounts[state.account.email];
        if (!acc) {
          state.account = null;
        } else {
          state.account = { email: acc.email, name: acc.name };
          state.favorites = acc.favorites || state.favorites || {};
          state.progress = acc.progress || state.progress || {};
          state.history = acc.history || state.history || [];
          state.watched = acc.watched || state.watched || {};
          state.historyHidden = acc.historyHidden || state.historyHidden || {};
          state.historyClearedAt = acc.historyClearedAt || state.historyClearedAt || 0;
        }
      }
      const hideHistory = state.historyHidden || {};
      const clearedHistory = Number(state.historyClearedAt || 0);
      state.history = (state.history || []).filter((h) => {
        if (!h) return false;
        const at = Number(h.at || 0);
        if (clearedHistory && at && at <= clearedHistory) return false;
        const hideAt = Number(hideHistory[String(h.id)] || 0);
        if (hideAt && at && at <= hideAt) return false;
        return true;
      });
    } catch {
      /* defaults */
    }
    if (window.NitratePlayer) {
      window.NitratePlayer.init();
      window.NitratePlayer.setSettings(settings());
    }
    applyTheme();
    applyNav();
    syncBgFx();
    renderAccountChip();
    if (officialSession()) officialPullAccount().catch(() => {});
    if (!location.hash) location.hash = '#/home';
    window.addEventListener('hashchange', route);
    route();
    /* The curated shelf needs ~60 catalogue lookups the first time. Resolve
       them in the background so the «Шедевр» tab opens already full. */
    setTimeout(() => { masterpieceItems().catch(() => {}); }, 2500);
  }

  boot();
})();

