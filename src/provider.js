/* Renderer-side content source router.
 *
 * Lift calls go straight to the preload bridge. Zona calls are translated
 * into the Zona endpoints that the main process exposes, and their answers
 * are shaped like the Lift responses the UI already knows how to render.
 * This keeps pages source-agnostic: they always ask `api('/search?...')`.
 */
(function () {
  'use strict';

  const TAB_LABEL = 'Настройки → Интеграции';
  const LOGIN_REQUIRED = 'Войдите в аккаунт Zona в разделе ' + TAB_LABEL + ', чтобы пользоваться источником Zona';

  function ctx() {
    return window.NitrateProviderContext || null;
  }

  function source() {
    const c = ctx();
    try {
      return c && c.source && c.source() === 'zona' ? 'zona' : 'lift';
    } catch {
      return 'lift';
    }
  }

  function isZona() {
    return source() === 'zona';
  }

  function zonaSession() {
    const c = ctx();
    try {
      const session = c && c.zona ? c.zona() : null;
      return session && session.token ? session : null;
    } catch {
      return null;
    }
  }

  function zonaGuid() {
    const c = ctx();
    try {
      return c && c.zonaGuid ? c.zonaGuid() : '';
    } catch {
      return '';
    }
  }

  function zonaAuth() {
    const z = zonaSession();
    return {
      token: z ? z.token : '',
      email: z ? (z.email || '') : '',
      guid: zonaGuid()
    };
  }

  function errorText(res, fallback) {
    if (!res) return fallback || 'Сервис недоступен';
    if (typeof res === 'string') return res;
    if (res.error) return String(res.error);
    const data = res.data;
    if (data && typeof data === 'object' && data.error) return String(data.error);
    if (res.message) return String(res.message);
    if (res.status) return 'Сервер ответил ошибкой ' + res.status;
    return fallback || 'Сервис недоступен';
  }

  function failure(error, status) {
    const message = error && error.message ? error.message : String(error || 'Сервис Zona недоступен');
    return { ok: false, status: status || (error && error.status) || 0, error: message, data: null };
  }

  async function zonaCall(method, payload) {
    const bridge = window.nitrate && window.nitrate.zona;
    if (!bridge || typeof bridge[method] !== 'function') {
      return { ok: false, status: 0, error: 'Мост к сервису Zona недоступен', data: null };
    }
    try {
      const res = await bridge[method](payload || {});
      if (!res || typeof res !== 'object') {
        return { ok: false, status: 0, error: 'Сервис Zona вернул пустой ответ', data: null };
      }
      return res;
    } catch (error) {
      return failure(error);
    }
  }

  function requireZona() {
    if (zonaSession()) return null;
    return { ok: false, status: 401, error: LOGIN_REQUIRED, data: null };
  }

  function badge(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : value == null ? '' : String(value);
  }

  async function zonaHome(input) {
    const denied = requireZona();
    if (denied) return denied;
    return zonaCall('home', { ...zonaAuth(), ...(input || {}) });
  }

  async function resolveStream(input) {
    const z = zonaSession();
    if (!z) throw new Error(LOGIN_REQUIRED);
    const res = await zonaCall('resolveStream', { ...zonaAuth(), ...(input || {}) });
    if (!res.ok || !res.data || !res.data.url) {
      throw new Error(errorText(res, 'Zona не вернула рабочий поток'));
    }
    return res.data;
  }

  async function zonaTitle(ids) {
    const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
    const out = new Array(list.length).fill(null);
    let cursor = 0;
    const lanes = Math.min(6, list.length);
    const worker = async () => {
      while (cursor < list.length) {
        const i = cursor++;
        const res = await zonaCall('title', { ...zonaAuth(), id: list[i] });
        out[i] = res && res.ok ? res.data : null;
      }
    };
    await Promise.all(Array.from({ length: lanes }, worker));
    return out.filter(Boolean);
  }

  async function zonaCatalogQuery(query) {
    const category = query.get('category');
    const page = Math.max(1, Math.trunc(Number(query.get('page') || 1)) || 1);
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(query.get('limit') || 30)) || 30));
    const offset = (page - 1) * limit;
    const auth = zonaAuth();
    const kind = query.get('type') === 'serial' ? 'serial' : 'film';

    if (category != null) {
      if (category === 'all' || category === 'films' || category === 'series') {
        if (category === 'all') {
          const [films, serials] = await Promise.all([
            zonaCall('catalog', { ...auth, kind: 'film', limit, offset }),
            zonaCall('catalog', { ...auth, kind: 'serial', limit, offset })
          ]);
          if (!films.ok && !serials.ok) return films;
          const left = films.ok && films.data && Array.isArray(films.data.items) ? films.data.items : [];
          const right = serials.ok && serials.data && Array.isArray(serials.data.items) ? serials.data.items : [];
          const merged = [];
          for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
            if (left[i]) merged.push(left[i]);
            if (right[i]) merged.push(right[i]);
          }
          return { ok: true, status: 200, data: merged };
        }
        const res = await zonaCall('catalog', {
          ...auth,
          kind: category === 'series' ? 'serial' : 'film',
          limit,
          offset
        });
        if (!res.ok) return res;
        return { ok: true, status: 200, data: (res.data && Array.isArray(res.data.items)) ? res.data.items : [] };
      }
      /* Zona's catalogue has films and serials only. Collections for
         cartoons/anime/TV are not exposed by its public API. */
      return { ok: true, status: 200, data: [] };
    }

    const res = await zonaCall('catalog', { ...auth, kind, limit, offset });
    if (!res.ok) return res;
    return { ok: true, status: 200, data: (res.data && Array.isArray(res.data.items)) ? res.data.items : [] };
  }

  async function zonaApi(path, options) {
    try {
      const parsed = new URL(String(path || '/'), 'https://nitrate.local');
      const route = parsed.pathname;
      const query = parsed.searchParams;

      if (route === '/genre' || route === '/country') {
        return { ok: true, status: 200, data: [] };
      }

      const denied = requireZona();
      if (denied) return denied;
      const auth = zonaAuth();

      if (route === '/info/batch') {
        const body = options && options.body && typeof options.body === 'object' ? options.body : {};
        const ids = Array.isArray(body.ids) ? body.ids : [];
        const items = await zonaTitle(ids);
        return { ok: true, status: 200, data: { items } };
      }

      if (route.startsWith('/info/')) {
        const id = decodeURIComponent(route.slice('/info/'.length));
        return zonaCall('title', { ...auth, id });
      }

      if (route === '/playlist') {
        const id = query.get('id') || '';
        return zonaCall('playlist', { ...auth, id });
      }

      if (route === '/list' || route === '/list/categories') {
        return await zonaCatalogQuery(query);
      }

      if (route === '/search') {
        if (query.get('type') === 'actors') {
          return { ok: true, status: 200, data: { actors: [], items: [], totalCount: 0 } };
        }
        const text = query.get('q') || query.get('query') || '';
        const res = await zonaCall('search', { ...auth, query: text, limit: 30, offset: 0 });
        if (!res.ok) return res;
        const payload = res.data && typeof res.data === 'object' ? res.data : {};
        const items = Array.isArray(payload.items) ? payload.items : [];
        const total = Number(payload.total) || items.length;
        return { ok: true, status: 200, data: { items, total, totalCount: total } };
      }

      if (route.startsWith('/person/')) {
        return { ok: false, status: 404, error: 'Страницы актёров недоступны для источника Zona', data: null };
      }

      return { ok: false, status: 404, error: 'Источник Zona не поддерживает запрос ' + route, data: null };
    } catch (error) {
      return failure(error);
    }
  }

  function api(path, options) {
    if (!isZona()) return window.nitrate.api(path, options);
    return zonaApi(path, options || {});
  }

  window.NitrateProvider = {
    source,
    isZona,
    auth: zonaAuth,
    errorText,
    api,
    home: zonaHome,
    resolveStream
  };
})();
