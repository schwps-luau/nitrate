'use strict';

/* Tauri bridge.
 *
 * The UI only ever talks to `window.nitrate`, the object Electron exposed from
 * `preload.js`. This file builds the same object on top of Tauri commands when
 * the app runs inside the Tauri shell, and does nothing at all under Electron
 * (the preload already defined `window.nitrate`).
 *
 * Every command takes one `payload` argument, so the calls below stay a mirror
 * of `preload.js` instead of growing their own conventions.
 */
(() => {
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || typeof tauri.core.invoke !== 'function') return;
  if (window.nitrate) return;

  const invoke = tauri.core.invoke;
  const call = (name, payload) => invoke(name, { payload });
  const fire = (name, payload) => {
    try {
      const result = call(name, payload);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* a command that is not there must not break the caller */
    }
  };

  const nitrate = {
    api: (path, options = {}) =>
      call('api_request', {
        path,
        method: options.method || 'GET',
        body: options.body ?? null,
        base: options.base || null
      }),
    base: () => invoke('api_base'),
    setBase: (value) => call('api_set_base', value),
    official: (path, options = {}) =>
      call('official_request', {
        path,
        method: options.method || 'GET',
        body: options.body ?? null,
        token: options.token || ''
      }),
    json: (url, timeoutMs) => call('json_get', { url, timeoutMs }),
    portrait: (request) => call('cast_portrait', request),
    castEpisode: (request) => call('cast_episode', request),
    probeStreams: (urls) => call('stream_probe', { urls }),
    store: {
      get: () => invoke('store_get'),
      set: (state) => call('store_set', state),
      /* Electron used a synchronous IPC so the write landed before the
         renderer died. Tauri has no synchronous invoke; the Rust side owns the
         write and the window close is a two-step handshake (`app:before-close`
         below), so a plain invoke is enough here. */
      setSync: (state) => {
        fire('store_set', state);
        return true;
      },
      patch: (patch) => call('store_patch', patch)
    },
    openExternal: (url) => call('open_external', url),
    screenshot: (filePath) => call('dev_screenshot', { path: filePath }),
    info: () => invoke('app_info'),
    win: {
      minimize: () => call('window_control', { action: 'minimize' }),
      toggleMaximize: () => call('window_control', { action: 'maximize' }),
      close: () => call('window_control', { action: 'close' }),
      onState: (cb) => {
        let off = null;
        tauri.event
          .listen('window:state', (event) => {
            try {
              cb(event.payload);
            } catch {
              /* the UI must keep running even if a listener throws */
            }
          })
          .then((unlisten) => {
            off = unlisten;
          })
          .catch(() => {});
        return () => {
          if (off) off();
        };
      }
    },
    pip: {
      enter: (options = {}) =>
        call('pip_enter', {
          width: options.width ?? null,
          height: options.height ?? null
        }),
      exit: () => invoke('pip_exit'),
      top: (on) => call('pip_top', { on: !!on }),
      opacity: (value) => call('pip_opacity', { value }),
      state: () => invoke('pip_state')
    }
  };

  window.nitrate = nitrate;

  /* ---------------------------------------------------------------- window */

  /* F11 is handled by the shell in Electron (`before-input-event`); the web UI
     never sees it. Keep that behaviour native and out of the UI's hands. */
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'F11') return;
      event.preventDefault();
      event.stopPropagation();
      fire('window_toggle_fullscreen');
    },
    true
  );

  /* Drag regions. Electron used `-webkit-app-region: drag`; WebView2 ignores
     it, so the same surfaces get `data-tauri-drag-region` instead. Tauri reads
     the attribute on every mousedown, so adding and removing it at runtime is
     safe. `deep` covers the strip, `false` keeps its buttons clickable. */
  const DRAG = 'data-tauri-drag-region';

  function markDeep(element) {
    if (element && element.getAttribute(DRAG) !== 'deep') {
      element.setAttribute(DRAG, 'deep');
      element.querySelectorAll('button, a, input, select, textarea, .opacity-wrap').forEach((child) => {
        child.setAttribute(DRAG, 'false');
      });
    }
  }

  function clearDrag(element) {
    if (!element) return;
    element.removeAttribute(DRAG);
    element.querySelectorAll(`[${DRAG}]`).forEach((child) => child.removeAttribute(DRAG));
  }

  function syncDragRegions() {
    markDeep(document.getElementById('titlebar'));

    const strip = document.querySelector('#player .player-top');
    if (!strip) return;
    if (document.body.classList.contains('pip-mode')) markDeep(strip);
    else clearDrag(strip);
  }

  function watchPipMode() {
    syncDragRegions();
    const body = document.body;
    if (!body || typeof MutationObserver !== 'function') return;
    new MutationObserver(syncDragRegions).observe(body, {
      attributes: true,
      attributeFilter: ['class']
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', watchPipMode, { once: true });
  } else {
    watchPipMode();
  }

  /* The Rust side asks before it closes the window, so the renderer's final
     flush (progress, watched marks, account mirror) is written to disk. */
  tauri.event
    .listen('app:before-close', () => {
      try {
        if (typeof window.__nitrateFlush === 'function') window.__nitrateFlush();
      } catch {
        /* closing anyway */
      }
      fire('window_confirm_close');
    })
    .catch(() => {});
})();
