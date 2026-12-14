/* Nitrate desktop player: HLS (hls.js) + DASH (dash.js) fallback. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const player = $('player');
  const video = $('video');
  /* Chromium's own PiP window keeps the aspect ratio and shows its own chrome;
     the compact Nitrate window replaced it. */
  video.disablePictureInPicture = true;
  const subsLayer = $('subs-layer');
  const subsBox = $('subs-box');
  const ui = $('player-ui');
  const loading = $('player-loading');
  const errorBox = $('player-error');
  const errorText = errorBox.querySelector('.player-error-text');
  const panel = $('player-panel');
  const panelTitle = $('panel-title');
  const panelTabs = $('panel-tabs');
  const panelBody = $('panel-body');
  const seek = $('seek');
  const seekPlayed = $('seek-played');
  const seekBuffer = $('seek-buffer');
  const seekThumb = $('seek-thumb');
  const timeCurrent = $('time-current');
  const timeTotal = $('time-total');
  const toastEl = $('toast');

  let hls = null;
  let dash = null;
  let current = null; // { meta, playlist, season, episode, episodeObj, audioName }
  let hideTimer = null;
  let cursorTimer = null;
  let subRaf = 0;
  let subDelay = 0;
  let lastCueSig = '';
  let toastTimer = null;
  let saveTimer = null;
  let lastSave = 0;
  let settings = {};
  let panelOpen = false;
  let panelTab = 'video';
  let panelSource = '';
  let escArmedAt = 0;
  let subtitles = [];
  let subTrackEl = null;
  let activeSubKey = '';
  let seriesEpisodes = []; // flattened [{season, episode, obj}]
  let currentIndex = -1;
  let castExpanded = false;
  /* Per-episode billing block: idle -> loading -> ready|failed. */
  let castState = { key: '', phase: 'idle', items: null };
  let pendingSeek = 0;
  let destroyed = false;
  let lastHlsError = null;
  let suppressSave = false;
  let fallbackTried = false;
  let activeKind = '';
  let volumeTimer = null;
  let chromeHover = false;
  let lastKeyAt = 0;
  let lastFocus = null;
  let panelTrigger = null;
  let networkRetries = 0;
  let preferredDomain = null;
  let triedDomains = new Set();
  let failedHosts = new Set();
  let activeUrl = '';
  let lastProbeAt = 0;
  let stallTimer = null;
  let waitingTimer = null;

  const api = (path, opts) => window.nitrate.api(path, opts);

  /* --------------------------------------------------------------- utils */

  function setIcon(btn, name) {
    const use = btn && btn.querySelector('use');
    if (use) use.setAttribute('href', '#i-' + name);
  }

  function setPill(btn, text) {
    if (!btn) return;
    const span = btn.querySelector('span');
    if (span) span.textContent = text;
    else btn.textContent = text;
  }

  function fmt(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const s = Math.floor(seconds % 60);
    const m = Math.floor((seconds / 60) % 60);
    const h = Math.floor(seconds / 3600);
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  function toast(text, ms = 2200) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms);
  }

  function showError(message) {
    clearStallWatchdog();
    errorText.textContent = message || 'Неизвестная ошибка';
    errorBox.hidden = false;
    loading.hidden = true;
    if (panelOpen) closePanel();
  }

  /* A CDN can accept the manifest but never deliver media. Without this the
     spinner would run forever, so surface an error after a short grace period. */
  function clearStallWatchdog() {
    clearTimeout(stallTimer);
    stallTimer = null;
  }

  function armStallWatchdog(startAt) {
    clearStallWatchdog();
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (player.hidden || !current) return;
      if (video.readyState >= 2) return;
      /* A dead CDN can accept the manifest and then never deliver a segment.
         There may be no fatal hls.js error to trigger the mirror switch, so
         try every untried mirror before giving up on the transport. */
      if (tryNextDomain(startAt)) return;
      if (tryFallback(startAt)) return;
      setLoading(false);
      showError('Видео не загружается: сервер видео не отвечает. Попробуйте ещё раз.');
    }, 22000);
  }

  function hideError() {
    errorBox.hidden = true;
  }

  function setLoading(on) {
    loading.hidden = !on;
  }

  function armUiHide(ms) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      /* A control under the pointer must not fade out mid-click. */
      if (!video.paused && !panelOpen && !chromeHover && errorBox.hidden) player.classList.add('idle');
    }, ms || 3200);
  }

  function showUi() {
    escArmedAt = 0;
    player.classList.remove('idle');
    armUiHide(3200);
  }

  function hideUi() {
    clearTimeout(hideTimer);
    player.classList.add('idle');
  }

  /* The cursor has its own timer, completely separate from the chrome. Mouse
     movement wakes the pointer only — it never brings back the player menu. */
  function armCursorHide() {
    clearTimeout(cursorTimer);
    if (video.paused || panelOpen || player.hidden) {
      player.classList.remove('cursor-hidden');
      return;
    }
    cursorTimer = setTimeout(() => player.classList.add('cursor-hidden'), 2800);
  }

  function showCursor() {
    player.classList.remove('cursor-hidden');
    armCursorHide();
  }

  function keepCursor() {
    clearTimeout(cursorTimer);
    player.classList.remove('cursor-hidden');
  }

  /* Play/pause can come from a key press. Keys must not wake the controls, so
     the media events only reveal the chrome when the mouse did it. */
  function revealForMedia() {
    if (Date.now() - lastKeyAt < 400) return;
    showUi();
  }

  /* ------------------------------------------------------------- playlist */

  function flatten(seasons) {
    const out = [];
    (seasons || []).forEach((s) => {
      (s.episodes || []).forEach((e) => out.push({ season: s.season, episode: e.episode, obj: e }));
    });
    out.sort((a, b) => Number(a.season) - Number(b.season) || Number(a.episode) - Number(b.episode));
    return out;
  }

  function findEpisode(playlist, season, episode) {
    const list = flatten(playlist.seasons);
    if (!list.length) return null;
    if (season == null) return list[0];
    const exact = list.find((x) => Number(x.season) === Number(season) && Number(x.episode) === Number(episode));
    if (exact) return exact;
    const bySeason = list.find((x) => Number(x.season) === Number(season));
    return bySeason || list[0];
  }

  function episodeLabel(item) {
    if (!item) return '';
    return 'Сезон ' + item.season + ' · Серия ' + (item.obj.episode_label || item.episode);
  }

  function episodeTitle(item) {
    if (!item) return '';
    const o = item.obj || {};
    /* "name" is the real episode title ("1. The Crimson Ticket"), while
       "title" is the generic "Менталист (5 сезон) - 1 серия". Try the name
       first, strip the numeric prefix, and only then fall back. */
    const strip = (v) => String(v || '').replace(/^\s*\d+\s*[.)\-–—]\s*/, '').trim();
    const candidates = [strip(o.name), String(o.title || '').trim()];
    for (const raw of candidates) {
      if (!raw) continue;
      if (/сезон/i.test(raw) && /серия|эпизод/i.test(raw)) continue;
      if (/^сезон\s+\d+/i.test(raw)) continue;
      if (/^\d+\s*(сезон|серия|эпизод)/i.test(raw)) continue;
      return raw;
    }
    return '';
  }

  function episodeWatched(item) {
    if (current && window.NitrateStore && typeof window.NitrateStore.watchedFlag === 'function') {
      const flag = window.NitrateStore.watchedFlag(current.meta.id, item.season, item.episode);
      if (flag !== null && flag !== undefined) return flag;
    }
    const p = storedEpisodeProgress(item);
    if (!p) return false;
    const position = Number(p.position) || 0;
    const duration = Number(p.duration) || 0;
    return position > 20 || (duration > 0 && position / duration >= 0.05);
  }

  /* -------------------------------------------------------------- loading */

  async function open(opts) {
    destroyed = false;
    const wasOpen = !player.hidden;
    if (wasOpen) saveProgress(true);
    current = {
      meta: opts.meta || opts,
      playlist: null,
      season: opts.season ?? null,
      episode: opts.episode ?? null,
      episodeObj: null,
      /* Title-level cast, already ranked by screen time in app.js. The API
         has no per-episode cast, so this is the same list the title page
         shows under "В ролях". */
      cast: Array.isArray(opts.cast) ? opts.cast : [],
      /* Track choice the phone stored for this title, so the desktop resumes
         with the same audio and subtitles instead of resetting them. */
      prefs: {
        audioTitle: opts.audioTitle || '',
        subtitleLabel: opts.subtitleLabel || '',
        subtitlesDisabled: opts.subtitlesDisabled !== false
      }
    };
    settings = (window.NitrateStore && window.NitrateStore.settings()) || {};
    panelOpen = false;
    panel.hidden = true;
    ui.classList.remove('panel-open');
    panelTab = 'video';
    panelSource = '';
    castExpanded = false;
    castState = { key: '', phase: 'idle', items: null };
    episodeSeason = null;
    panelBody.dataset.tab = '';
    panelBody.scrollTop = 0;
    escArmedAt = 0;
    applyColorGrade();
    applyEqualizer();
    applySubtitleStyle();
    applyVideoFit();
    applyPlayerOpacity();
    fallbackTried = false;
    activeKind = '';
    activeUrl = '';
    triedDomains = new Set();
    networkRetries = 0;
    player.hidden = false;
    document.body.style.overflow = 'hidden';
    /* app.js stops the wallpaper animation while a video is on screen. */
    window.dispatchEvent(new Event('nitrate:player-visibility'));
    /* Keep keyboard focus inside the player: otherwise Tab walks the page
       behind it and the back button looks dead. */
    if (!wasOpen) {
      lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    [$('titlebar'), $('app')].forEach((el) => { if (el) el.inert = true; });
    player.focus({ preventScroll: true });
    hideError();
    setLoading(true);
    pendingSeek = opts.position || 0;
    resetMedia();
    applyVolume();
    video.defaultPlaybackRate = settings.speed || 1;
    video.playbackRate = normalizeSpeed(settings.speed || 1);
    clearTimeout(toastTimer);
    toastEl.hidden = true;
    $('player-title').textContent = opts.meta?.title || opts.title || '';
    $('player-subtitle').textContent = '';
    $('btn-episodes').hidden = true;
    $('btn-prev').hidden = true;
    $('btn-next').hidden = true;
    showUi();
    showCursor();
    pendingSeek = opts.position || 0;

    try {
      /* The title page already fetched the playlist to decide which episode to
         resume. Reusing it saves a round trip before the first frame. */
      let pl = opts.playlist && typeof opts.playlist === 'object' ? opts.playlist : null;
      if (!pl) {
        const res = await api('/playlist?id=' + encodeURIComponent(opts.id));
        if (!res.ok || !res.data || typeof res.data !== 'object') {
          throw new Error('Не удалось получить плейлист (' + res.status + ')');
        }
        pl = res.data;
      }
      current.playlist = pl;
      current.meta = { ...current.meta, title: pl.title || current.meta.title, playlistId: opts.id };

      if (Array.isArray(pl.seasons) && pl.seasons.length) {
        seriesEpisodes = flatten(pl.seasons);
        const chosen = findEpisode(pl, current.season, current.episode);
        /* findEpisode builds a fresh record, so indexOf never matches it.
           Match by season/episode instead, otherwise prev/next stay dead. */
        currentIndex = chosen
          ? seriesEpisodes.findIndex((x) => Number(x.season) === Number(chosen.season) && Number(x.episode) === Number(chosen.episode))
          : -1;
        current.season = chosen ? chosen.season : null;
        current.episode = chosen ? chosen.episode : null;
        current.episodeObj = chosen ? chosen.obj : null;
        $('btn-episodes').hidden = false;
        $('btn-prev').hidden = false;
        $('btn-next').hidden = false;
        updateEpisodeUi();
      }

      ensureEpisodeCast();
      await attachSource(pl, current.episodeObj, pendingSeek);
      applyPreferredSubtitle();
      startSaving();
      notify();
    } catch (err) {
      setLoading(false);
      showError(String(err && err.message ? err.message : err));
    }
  }

  function updateEpisodeUi() {
    const item = current.episodeObj ? { season: current.season, episode: current.episode, obj: current.episodeObj } : null;
    const label = episodeLabel(item);
    const t = episodeTitle(item);
    const cleanTitle = t && !/сезон|серия/i.test(t) ? t : '';
    $('player-subtitle').textContent = [label, cleanTitle].filter(Boolean).join(' · ');
    $('btn-prev').disabled = currentIndex <= 0;
    $('btn-next').disabled = currentIndex < 0 || currentIndex >= seriesEpisodes.length - 1;
    $('btn-prev').style.opacity = $('btn-prev').disabled ? '.35' : '1';
    $('btn-next').style.opacity = $('btn-next').disabled ? '.35' : '1';
  }

  function resetMedia() {
    clearTimeout(waitingTimer);
    waitingTimer = null;
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    if (dash) { try { dash.reset(); } catch {} dash = null; }
    if (subTrackEl) { try { video.removeChild(subTrackEl); } catch {} subTrackEl = null; }
    if (subsBox) subsBox.textContent = '';
    /* Without clearing this, reopening the same episode with identical cues
       makes renderCues() think the box is already painted and returns early,
       leaving subtitles blank until the next cue change. */
    lastCueSig = '';
    if (subRaf) { cancelAnimationFrame(subRaf); subRaf = 0; }
    subtitles = [];
    activeSubKey = '';
    activeKind = '';
    suppressSave = true;
    try { video.pause(); } catch {}
    video.removeAttribute('src');
    try { video.load(); } catch {}
    /* The previous episode's timeline must not linger over the new one. */
    seekPlayed.style.width = '0%';
    seekBuffer.style.width = '0%';
    seekThumb.style.left = '0%';
    timeCurrent.textContent = '0:00';
    timeTotal.textContent = '0:00';
    setTimeout(() => { suppressSave = false; }, 120);
  }

  /* CDN mirrors: the playlist lists the same signed path on several hosts.
     When one host stops answering, switch to the next one before giving up. */

  function hostOf(url) {
    try { return new URL(url, location.href).host; } catch { return ''; }
  }

  function withHost(url, host) {
    if (!url || !host) return url;
    try {
      const u = new URL(url, location.href);
      if (u.host === host) return url;
      u.host = host;
      return u.toString();
    } catch {
      return url;
    }
  }

  function domainList(pl, url) {
    const out = [];
    const add = (value) => {
      String(value || '').split(',').forEach((raw) => {
        const host = raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        if (host && !out.includes(host)) out.push(host);
      });
    };
    add(hostOf(url));
    add(pl && pl.video_domains);
    add(pl && pl.video_domains_reserve);
    return out;
  }

  function chooseDomain(pl, url) {
    const hosts = domainList(pl, url);
    if (hosts.length < 2) return '';
    const fresh = hosts.filter((h) => !triedDomains.has(h) && !failedHosts.has(h));
    const pool = fresh.length ? fresh : hosts.filter((h) => !triedDomains.has(h));
    if (!pool.length) return '';
    if (preferredDomain && pool.includes(preferredDomain)) return preferredDomain;
    return pool[0];
  }

  function streamSource(pl, ep, kind) {
    const streams = (ep && ep.streams) || pl.streams || {};
    if (kind === 'dash') return streams.dash_vp9 || streams.dash_av1 || '';
    return streams.hls || '';
  }

  function nextDomain(pl, ep, kind) {
    const source = streamSource(pl, ep, kind);
    const currentHost = hostOf(activeUrl || source);
    return domainList(pl, source).find((h) => h !== currentHost && !triedDomains.has(h) && !failedHosts.has(h)) || '';
  }

  function markDomainFailed(host) {
    if (!host) return;
    triedDomains.add(host);
    failedHosts.add(host);
    if (preferredDomain === host) preferredDomain = null;
  }

  function tryNextDomain(startAt) {
    if (!current || !current.playlist) return false;
    const pl = current.playlist;
    const ep = current.episodeObj;
    const kind = activeKind || 'hls';
    markDomainFailed(hostOf(activeUrl || streamSource(pl, ep, kind)));
    const next = nextDomain(pl, ep, kind);
    if (!next) return false;
    preferredDomain = next;
    toast('Сервер видео не отвечает — пробуем зеркало…');
    resetMedia();
    setLoading(true);
    attachSource(pl, ep, startAt, kind === 'dash' ? 'dash' : 'hls').then(() => {
      startSaving();
      notify();
    }).catch((err) => {
      setLoading(false);
      showError(String(err && err.message ? err.message : err));
    });
    return true;
  }

  /* Ask the main process which mirror answers, so a dead host does not cost
     a full network timeout before the first frame. */
  async function resolveDomain(pl, url) {
    const hosts = domainList(pl, url);
    if (hosts.length < 2) return '';
    if (preferredDomain && hosts.includes(preferredDomain) && !failedHosts.has(preferredDomain)) return preferredDomain;
    const probe = window.nitrate && window.nitrate.probeStreams;
    /* Probing the mirrors costs about a second on a cold start. The stream's
       own host is tried first anyway and a dead one is caught by the network
       error handler, so the probe only primes the choice for the next open. */
    if (probe && Date.now() - lastProbeAt >= 120000) {
      lastProbeAt = Date.now();
      const candidates = hosts.filter((h) => !failedHosts.has(h));
      if (candidates.length >= 2) {
        probe(candidates.map((h) => withHost(url, h))).then((results) => {
          const working = (results || [])
            .filter((r) => r && r.ok)
            .sort((a, b) => (a.ms || 0) - (b.ms || 0));
          const host = working.length ? hostOf(working[0].url) : '';
          if (host) preferredDomain = host;
        }).catch(() => {});
      }
    }
    return chooseDomain(pl, url);
  }

  async function attachSource(pl, ep, startAt, forceKind) {
    armStallWatchdog(startAt);
    const streams = (ep && ep.streams) || pl.streams || {};
    const preferDash = forceKind ? forceKind === 'dash' : !!settings.preferDash;
    const sourceHls = streams.hls;
    const sourceDash = streams.dash_vp9 || streams.dash_av1;
    const domain = await resolveDomain(pl, sourceHls || sourceDash || '');
    const hlsUrl = withHost(sourceHls, domain);
    const dashUrl = withHost(sourceDash, domain);

    subtitles = (ep && ep.cc) || pl.cc || [];
    buildAudioNames((ep && ep.audio) || pl.audio);

    const canHls = window.Hls && window.Hls.isSupported();
    const canNativeHls = video.canPlayType('application/vnd.apple.mpegurl');
    const canDash = window.dashjs && window.MediaSource;

    if (preferDash && dashUrl && canDash) {
      return playDash(dashUrl, startAt);
    }
    if (hlsUrl && (canHls || canNativeHls)) {
      if (canHls) return playHls(hlsUrl, startAt);
      activeKind = 'hls';
      activeUrl = hlsUrl;
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', () => seekTo(startAt), { once: true });
      video.play().catch(() => {});
      setLoading(false);
      return;
    }
    if (dashUrl && canDash) return playDash(dashUrl, startAt);
    if (hlsUrl) {
      activeKind = 'hls';
      activeUrl = hlsUrl;
      video.src = hlsUrl;
      video.play().catch(() => {});
      setLoading(false);
      return;
    }
    throw new Error('В плейлисте нет доступных потоков');
  }

  /* If one transport fails, try the other one once before surfacing an error. */
  function tryFallback(startAt) {
    if (fallbackTried || !current || !current.playlist) return false;
    fallbackTried = true;
    const pl = current.playlist;
    const ep = current.episodeObj;
    const streams = (ep && ep.streams) || pl.streams || {};
    const canHls = (window.Hls && window.Hls.isSupported()) || video.canPlayType('application/vnd.apple.mpegurl');
    const canDash = window.dashjs && window.MediaSource;
    let next = null;
    if (activeKind === 'dash') next = streams.hls && canHls ? 'hls' : null;
    else if (activeKind === 'hls') next = (streams.dash_vp9 || streams.dash_av1) && canDash ? 'dash' : null;
    if (!next) return false;
    toast('Поток не отвечает — пробуем другой…');
    resetMedia();
    setLoading(true);
    attachSource(pl, ep, startAt, next).then(() => {
      startSaving();
      notify();
    }).catch((err) => {
      setLoading(false);
      showError(String(err && err.message ? err.message : err));
    });
    return true;
  }

  function seekTo(pos) {
    if (!pos || !Number.isFinite(pos)) return;
    try { video.currentTime = pos; } catch {}
  }

  function playHls(url, startAt) {
    setLoading(true);
    activeKind = 'hls';
    activeUrl = url;
    networkRetries = 0;
    let mediaRetries = 0;
    return new Promise((resolve) => {
      hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        /* Every playlist on this CDN carries only 360p and 720p. hls.js starts
           from a conservative 500 kbps estimate, so it downloads a 360p
           segment first and visibly upshifts a couple of seconds later. The
           real link is ~9 Mbps and the top rendition is ~1.1 Mbps, so starting
           at the top removes a wasted segment and the quality jump. */
        abrEwmaDefaultEstimate: 6 * 1000 * 1000,
        testBandwidth: false,
        startLevel: -1,
        /* Resuming at 26:00 must not download the first segment and then throw
           the buffer away: tell hls.js where the playhead actually starts. */
        startPosition: startAt > 0 ? startAt : -1,
        capLevelToPlayerSize: false,
        /* Ride out CDN hiccups with a deeper forward buffer instead of
           stalling in the middle of a scene. */
        maxBufferLength: 60,
        maxMaxBufferLength: 60,
        maxBufferSize: 60 * 1000 * 1000,
        backBufferLength: 30,
        maxBufferHole: 0.5,
        startFragPrefetch: true,
        manifestLoadingMaxRetry: 6,
        levelLoadingMaxRetry: 6,
        fragLoadingMaxRetry: 8,
        fragLoadingRetryDelay: 500,
        highBufferWatchdogPeriod: 2,
        nudgeMaxRetry: 8,
        /* Adaptive bitrate: prefer stability over chasing every bandwidth blip,
           and let the forward buffer absorb a slow segment without stalling. */
        abrBandWidthFactor: 0.92,
        abrBandWidthUpFactor: 0.7,
        maxStarvationDelay: 4,
        maxLoadingDelay: 4
      });
      hls.subtitleDisplay = false;
      let resolved = false;
      const done = () => { if (!resolved) { resolved = true; setLoading(false); resolve(); } };

      hls.on(window.Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        networkRetries = 0;
        /* Attaching a MediaSource resets the element to its default rate, so
           the saved speed has to be applied again here. */
        video.defaultPlaybackRate = settings.speed || 1;
        video.playbackRate = normalizeSpeed(settings.speed || 1);
        applyPreferredLevel();
        applyPreferredAudio();
        seekTo(startAt);
        video.play().catch(() => {});
        done();
        renderQualityLabel();
        renderAudioLabel();
      });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, renderQualityLabel);
      hls.on(window.Hls.Events.AUDIO_TRACK_SWITCHED, renderAudioLabel);
      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        if (activeKind !== 'hls') return;
        lastHlsError = (data.type || '') + '/' + (data.details || '') + ' fatal=' + !!data.fatal;
        if (!data.fatal) return;
        const at = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : startAt;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && current && nextDomain(current.playlist, current.episodeObj, 'hls')) {
          done();
          if (tryNextDomain(at)) return;
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 1) {
          networkRetries += 1;
          toast('Ошибка сети, пробуем восстановить…');
          try { hls.startLoad(); } catch {}
          return;
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 1) {
          mediaRetries += 1;
          try { hls.recoverMediaError(); } catch {}
          return;
        }
        done();
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && tryNextDomain(at)) return;
        if (!tryFallback(at)) {
          setLoading(false);
          showError('HLS: ' + (data.details || 'ошибка воспроизведения'));
        }
      });
      hls.attachMedia(video);
    });
  }

  function playDash(url, startAt) {
    setLoading(true);
    activeKind = 'dash';
    activeUrl = url;
    try {
      dash = window.dashjs.MediaPlayer().create();
      dash.updateSettings({ streaming: { buffer: { fastSwitchEnabled: true } } });
      dash.on(window.dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => {
        seekTo(startAt);
        video.play().catch(() => {});
        setLoading(false);
      });
      dash.on(window.dashjs.MediaPlayer.events.ERROR, (e) => {
        if (activeKind !== 'dash') return;
        const at = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : startAt;
        if (tryNextDomain(at)) return;
        if (!tryFallback(at)) {
          setLoading(false);
          showError('DASH: ' + ((e.error && (e.error.message || e.error.code)) || 'ошибка воспроизведения'));
        }
      });
      dash.initialize(video, url, false);
    } catch (err) {
      setLoading(false);
      showError('DASH: ' + String(err));
    }
    return Promise.resolve();
  }

  /* ---------------------------------------------------------- audio/level */

  let audioNames = [];

  function buildAudioNames(audio) {
    audioNames = (audio && audio.names) || [];
    if (!audioNames.length) audioNames = [];
  }

  function audioTracks() {
    if (hls && hls.audioTracks) return hls.audioTracks;
    return [];
  }

  function renderAudioLabel() {
    const btn = $('btn-audio');
    if (!btn) return;
    const idx = hls ? hls.audioTrack : -1;
    const tracks = audioTracks();
    let name = '';
    if (idx >= 0) name = audioNames[idx] || (tracks[idx] && (tracks[idx].name || tracks[idx].lang)) || '';
    if (!name && audioNames.length) name = audioNames[0];
    setPill(btn, name ? 'Звук: ' + name : 'Звук');
    btn.title = 'Аудиодорожка: ' + (name || 'по умолчанию');
  }

  function audioLabelAt(index) {
    const tracks = audioTracks();
    const track = tracks[index];
    return audioNames[index] || (track && (track.name || track.lang)) || '';
  }

  function currentAudioLabel() {
    const idx = hls ? hls.audioTrack : -1;
    if (idx < 0) return '';
    return audioLabelAt(idx);
  }

  function applyPreferredAudio() {
    const tracks = audioTracks();
    if (!tracks.length) return;
    /* The account remembers the track per title; the local preference is the
       fallback when that title does not have it. */
    const wants = [];
    if (current && current.prefs && current.prefs.audioTitle) wants.push(current.prefs.audioTitle);
    if (settings.audioName) wants.push(settings.audioName);
    for (const want of wants) {
      const needle = String(want).toLowerCase();
      const idx = tracks.findIndex((t, i) => (audioLabelAt(i) || '').toLowerCase().includes(needle));
      if (idx >= 0) { hls.audioTrack = idx; return; }
    }
  }

  function applyPreferredSubtitle() {
    const prefs = (current && current.prefs) || {};
    if (prefs.subtitlesDisabled !== false) return;
    const want = String(prefs.subtitleLabel || '').trim().toLowerCase();
    if (!want) return;
    const hit = subtitles.find((sub) => String(sub.name || '').toLowerCase().includes(want));
    if (hit) setSubtitle(hit.url, hit.name);
  }

  function renderQualityLabel() {
    const btn = $('btn-quality');
    if (!hls) { setPill(btn, 'Авто'); return; }
    const lvl = hls.levels && hls.levels[hls.currentLevel];
    if (hls.autoLevelEnabled || !lvl) setPill(btn, 'Авто');
    else setPill(btn, lvl.height ? lvl.height + 'p' : Math.round(lvl.bitrate / 1000) + ' kbps');
  }

  function applyPreferredLevel() {
    if (!hls || !hls.levels) return;
    const pref = settings.quality;
    if (!pref || pref === 'auto') { hls.currentLevel = -1; return; }
    const target = Number(pref);
    const sorted = hls.levels.map((l, i) => ({ i, h: l.height || 0 })).sort((a, b) => b.h - a.h);
    const pick = sorted.find((l) => l.h && l.h <= target) || sorted[sorted.length - 1];
    if (pick) hls.currentLevel = pick.i;
  }

  /* ---------------------------------------------------------------- volume */

  function syncVolumeUi() {
    const btn = $('btn-mute');
    const off = video.muted || video.volume === 0;
    setIcon(btn, off ? 'mute' : 'volume');
    btn.title = off ? 'Включить звук (M)' : 'Звук (M)';
  }

  function persistVolume() {
    clearTimeout(volumeTimer);
    volumeTimer = setTimeout(() => {
      if (window.NitrateStore) window.NitrateStore.patchSettings({ volume: video.volume, muted: video.muted });
    }, 250);
  }

  function applyVolume() {
    const s = settings || {};
    const v = typeof s.volume === 'number' ? Math.max(0, Math.min(1, s.volume)) : 1;
    video.volume = v;
    video.muted = !!s.muted || v === 0;
    $('volume').value = v;
    syncVolumeUi();
  }

  function setVolume(next) {
    const v = Math.max(0, Math.min(1, next));
    video.volume = v;
    video.muted = v === 0;
    $('volume').value = v;
    syncVolumeUi();
    persistVolume();
  }

  function toggleMute() {
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) {
        video.volume = 0.6;
        $('volume').value = 0.6;
      }
    } else {
      video.muted = true;
    }
    syncVolumeUi();
    persistVolume();
  }

  /* ---------------------------------------------------- color & equalizer */

  /* Picture modes follow the sets used by TVs and monitors: a neutral base,
     cinema, warm, cool, soft and night. "Мягкий" keeps the curve the app had
     before 0.5.6, so the familiar look is back. */
  const COLOR_PRESETS = [
    ['off', 'Выкл', { brightness: 1, contrast: 1, saturation: 1, hue: 0 }],
    ['cinema', 'Кино', { brightness: 1.04, contrast: 1.12, saturation: 1.08, hue: -4 }],
    ['warm', 'Тёплый', { brightness: 1.05, contrast: 1.04, saturation: 1.14, hue: 6 }],
    ['cool', 'Холодный', { brightness: 1.02, contrast: 1.06, saturation: .94, hue: -9 }],
    ['soft', 'Мягкий', { brightness: 1.05, contrast: .94, saturation: 1.02, hue: 0 }],
    ['night', 'Ночь', { brightness: .84, contrast: 1.1, saturation: .9, hue: -2 }]
  ];

  const COLOR_KEYS = [
    ['brightness', 'Яркость', .6, 1.5, .01, (v) => Math.round(v * 100) + '%'],
    ['contrast', 'Контраст', .6, 1.5, .01, (v) => Math.round(v * 100) + '%'],
    ['saturation', 'Насыщенность', 0, 2, .01, (v) => Math.round(v * 100) + '%'],
    ['hue', 'Оттенок', -180, 180, 1, (v) => Math.round(v) + '°']
  ];

  const EQ_BANDS = [60, 230, 910, 3600, 14000];
  const EQ_LABELS = ['60', '230', '910', '3.6k', '14k'];
  /* Rock, pop, live, classical and club are the published VLC equalizer
     curves mapped from its ten bands onto the five filters used here.
     "Мягкий" and "Ночь" are the curves the app already had. */
  const EQ_PRESETS = [
    ['off', 'Выкл', [0, 0, 0, 0, 0]],
    ['soft', 'Мягкий', [2, 1, 0, -1, -2]],
    ['night', 'Ночь', [3, 2, 0, -3, -5]],
    ['rock', 'Рок', [8, 0, -6, 5, 11]],
    ['pop', 'Поп', [-2, 6, 7, 0, -2]],
    ['classical', 'Классика', [0, 0, 0, -7, -10]],
    ['live', 'Живой', [-5, 2, 6, 4, 2]],
    ['club', 'Клуб', [0, 4, 6, 5, 0]]
  ];

  let audioCtx = null;
  let eqSource = null;
  let eqNodes = [];
  let colorSaveTimer = null;
  let eqSaveTimer = null;
  let subSaveTimer = null;
  let speedSaveTimer = null;
  let scaleSaveTimer = null;

  /* Subtitle styling. The native cue renderer ignores almost everything, so the
     cues are read from a hidden track and painted into .subs-box ourselves. */
  const SUB_FONTS = {
    sans: '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    serif: 'Georgia, "Times New Roman", serif',
    mono: 'Consolas, "Courier New", monospace',
    condensed: '"Arial Narrow", "Segoe UI", sans-serif'
  };
  const SUB_COLORS = [
    ['#ffffff', 'Белый'],
    ['#f4e6c8', 'Тёплый'],
    ['#ffd76a', 'Жёлтый'],
    ['#b9f6ca', 'Зелёный'],
    ['#a7e8ff', 'Голубой']
  ];
  const SUB_BG_COLORS = [
    ['#080a0c', 'Чёрный'],
    ['#1b1e23', 'Графит'],
    ['#2e3238', 'Дым'],
    ['#4a4f57', 'Серый'],
    ['#ffffff', 'Белый']
  ];
  const SUB_DEFAULTS = {
    subtitleSize: 22,
    subtitleFont: 'sans',
    subtitleWeight: 600,
    subtitleColor: '#ffffff',
    subtitleBg: 55,
    subtitleBgColor: '#080a0c',
    subtitlePad: 12,
    subtitleSat: 100,
    subtitleOutline: 55,
    subtitlePos: 'bottom',
    subtitlePosPct: 8,
    subtitleLine: 1.35,
    subtitleWidth: 76,
    subtitleDelay: 0
  };

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function numOr(value, fallback) {
    return Number.isFinite(Number(value)) ? Number(value) : fallback;
  }

  function colorGrade() {
    const cg = settings.colorGrade || {};
    return {
      preset: cg.preset || 'off',
      brightness: numOr(cg.brightness, 1),
      contrast: numOr(cg.contrast, 1),
      saturation: numOr(cg.saturation, 1),
      hue: numOr(cg.hue, 0)
    };
  }

  function applyColorGrade() {
    const cg = colorGrade();
    /* Exactly neutral means "no filter" (an element filter forces an extra
       compositing pass). Anything else must apply continuously: snapping to
       neutral near the middle made 93% and 92% look like different presets. */
    const neutral = cg.brightness === 1 && cg.contrast === 1 && cg.saturation === 1 && cg.hue === 0;
    video.style.filter = neutral ? '' : 'brightness(' + cg.brightness + ') contrast(' + cg.contrast + ') saturate(' + cg.saturation + ') hue-rotate(' + cg.hue + 'deg)';
  }

  function persistColorSoon(cg) {
    clearTimeout(colorSaveTimer);
    colorSaveTimer = setTimeout(() => {
      if (window.NitrateStore) window.NitrateStore.patchSettings({ colorGrade: cg });
    }, 220);
  }

  function equalizer() {
    const eq = settings.equalizer || {};
    const gains = Array.isArray(eq.gains) ? eq.gains.slice(0, EQ_BANDS.length).map((g) => numOr(g, 0)) : [];
    while (gains.length < EQ_BANDS.length) gains.push(0);
    return { preset: eq.preset || 'off', gains };
  }

  /* The graph is created only once, and only when the user actually moves a
     band. A MediaElementSource reroutes the element's audio, so we never create
     it for the flat preset. */
  function ensureAudioGraph() {
    if (audioCtx) return true;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    try {
      audioCtx = new Ctx();
      eqSource = audioCtx.createMediaElementSource(video);
      eqNodes = EQ_BANDS.map((freq) => {
        const node = audioCtx.createBiquadFilter();
        node.type = 'peaking';
        node.frequency.value = freq;
        node.Q.value = 1.1;
        node.gain.value = 0;
        return node;
      });
      let node = eqSource;
      eqNodes.forEach((band) => { node.connect(band); node = band; });
      node.connect(audioCtx.destination);
      return true;
    } catch {
      audioCtx = null;
      eqSource = null;
      eqNodes = [];
      return false;
    }
  }

  function applyEqualizer() {
    const eq = equalizer();
    if (!eq.gains.some((g) => Math.abs(g) > .05)) {
      eqNodes.forEach((node) => { node.gain.value = 0; });
      return;
    }
    if (!ensureAudioGraph()) return;
    eqNodes.forEach((node, i) => { node.gain.value = eq.gains[i]; });
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  }

  function persistEqSoon(eq) {
    clearTimeout(eqSaveTimer);
    eqSaveTimer = setTimeout(() => {
      if (window.NitrateStore) window.NitrateStore.patchSettings({ equalizer: eq });
    }, 220);
  }

  /* The picture can be stretched on each axis on its own, on top of the fit
     mode. The sliders show an offset, not an absolute size: 0 % is the
     untouched frame of the current fit, +25 % stretches, −20 % squeezes. */
  const SCALE_MIN = 50;
  const SCALE_MAX = 200;
  const SCALE_OFFSET_MIN = SCALE_MIN - 100;
  const SCALE_OFFSET_MAX = SCALE_MAX - 100;
  function clampScale(value) {
    const n = Number(value);
    if (!isFinite(n) || n <= 0) return 100;
    return Math.max(SCALE_MIN, Math.min(SCALE_MAX, Math.round(n)));
  }
  function scaleOffset(absolute) {
    return clampScale(absolute) - 100;
  }
  function clampOffset(value) {
    const n = Number(value);
    if (!isFinite(n)) return 0;
    return Math.max(SCALE_OFFSET_MIN, Math.min(SCALE_OFFSET_MAX, Math.round(n)));
  }
  function fmtOffset(offset) {
    return (offset > 0 ? '+' : offset < 0 ? '−' : '') + Math.abs(offset) + '%';
  }
  /* Any non-zero offset is a mode of its own: the chosen fit stays the base,
     but the chips show «Своё» because the picture no longer matches it. */
  function hasCustomScale() {
    return clampScale(settings.videoScaleX) !== 100 || clampScale(settings.videoScaleY) !== 100;
  }

  function applyVideoFit() {
    const fit = String(settings.videoFit || 'contain');
    video.style.objectFit = fit === 'cover' ? 'cover' : fit === 'fill' ? 'fill' : 'contain';
    const sx = clampScale(settings.videoScaleX) / 100;
    const sy = clampScale(settings.videoScaleY) / 100;
    video.style.transform = sx === 1 && sy === 1 ? '' : 'scale(' + sx + ', ' + sy + ')';
  }

  /* Dragging a scale slider flips the visible mode to «Своё» at once, without
     rebuilding the drawer under the pointer. */
  function syncScaleChips() {
    if (!panelOpen) return;
    const anchor = panelBody.querySelector('[data-fit="contain"]');
    const box = anchor ? anchor.parentElement : null;
    if (!box) return;
    const custom = hasCustomScale();
    let chip = box.querySelector('[data-fit="custom"]');
    if (custom) {
      if (!chip) {
        chip = document.createElement('button');
        chip.className = 'chip';
        chip.dataset.fit = 'custom';
        chip.textContent = 'Своё';
        box.appendChild(chip);
      }
      box.querySelectorAll('[data-fit]').forEach((b) => b.classList.toggle('active', b === chip));
      return;
    }
    if (chip) chip.remove();
    const fit = String(settings.videoFit || 'contain');
    box.querySelectorAll('[data-fit]').forEach((b) => b.classList.toggle('active', b.dataset.fit === fit));
  }

  /* The player menu and its buttons share one alpha so the live backdrop stays
     visible through the whole surface, not only the panel behind them. */
  function applyPlayerOpacity() {
    const value = Math.max(0, Math.min(100, numOr(settings.playerMenuOpacity, 0)));
    player.style.setProperty('--ui-a', String(1 - value / 100 * 0.58));
  }

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
    if (!m) return '8, 10, 12';
    return parseInt(m[1], 16) + ', ' + parseInt(m[2], 16) + ', ' + parseInt(m[3], 16);
  }

  function hexToRgba(hex, a) {
    const m = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return 'rgba(255,255,255,' + a + ')';
    return 'rgba(' + parseInt(m[1].slice(0, 2), 16) + ', ' +
      parseInt(m[1].slice(2, 4), 16) + ', ' +
      parseInt(m[1].slice(4, 6), 16) + ', ' + a + ')';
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
    let sat = 0;
    if (max !== min) {
      const d = max - min;
      sat = l > .5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h * 360, sat * 100, l * 100];
  }

  function hexToHsv(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
    if (!m) return { h: 0, s: 0, v: 1 };
    const r = parseInt(m[1], 16) / 255;
    const g = parseInt(m[2], 16) / 255;
    const b = parseInt(m[3], 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d) {
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h, s: max ? d / max : 0, v: max };
  }

  function hsvToHex(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    return '#' + [r, g, b].map((n) => {
      return Math.round((n + m) * 255).toString(16).padStart(2, '0');
    }).join('');
  }

  let colorPop = null;

  function closeColorPicker() {
    if (!colorPop) return;
    const { pop, onKey, onDown } = colorPop;
    if (onKey) document.removeEventListener('keydown', onKey, true);
    if (onDown) document.removeEventListener('pointerdown', onDown, true);
    if (pop && pop.isConnected) pop.remove();
    colorPop = null;
  }

  /* A themed HSV picker in the spirit of the ReactBits colour popover: a
     saturation/value square, a hue rail, a hex field and preset swatches.
     It never opens the white native Windows dialog. */
  function openColorPicker(anchor, initial, onPick) {
    closeColorPicker();
    const pop = document.createElement('div');
    pop.className = 'cp-pop';
    pop.innerHTML =
      '<div class="cp-area" role="slider" tabindex="0" aria-label="Насыщенность и яркость"><span class="cp-thumb"></span></div>' +
      '<div class="cp-hue" role="slider" tabindex="0" aria-label="Оттенок"><span class="cp-thumb"></span></div>' +
      '<div class="cp-foot">' +
        '<span class="cp-preview"></span>' +
        '<input class="cp-hex" maxlength="7" spellcheck="false" aria-label="Цвет в HEX" value="' + esc(initial) + '">' +
        '<button class="cp-done" type="button">Готово</button>' +
      '</div>' +
      '<div class="cp-swatches">' +
        SUB_COLORS.map(([hex, label]) =>
          '<button class="cp-swatch" type="button" data-cp-hex="' + hex + '" title="' + label + '" aria-label="' + label + '" style="background:' + hex + '"></button>'
        ).join('') +
      '</div>';
    document.body.appendChild(pop);

    const rect = anchor.getBoundingClientRect();
    const width = pop.offsetWidth || 240;
    const height = pop.offsetHeight || 300;
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
    const below = rect.bottom + 8;
    const top = below + height > window.innerHeight - 8
      ? Math.max(8, rect.top - height - 8)
      : below;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';

    const area = pop.querySelector('.cp-area');
    const hue = pop.querySelector('.cp-hue');
    const thumb = area.querySelector('.cp-thumb');
    const hueThumb = hue.querySelector('.cp-thumb');
    const preview = pop.querySelector('.cp-preview');
    const hexInput = pop.querySelector('.cp-hex');
    let hsv = hexToHsv(initial);

    const emit = (commit) => {
      const hex = hsvToHex(hsv.h, hsv.s, hsv.v);
      const pure = hsvToHex(hsv.h, 1, 1);
      area.style.setProperty('--cp-hue', pure);
      thumb.style.left = (hsv.s * 100).toFixed(1) + '%';
      thumb.style.top = ((1 - hsv.v) * 100).toFixed(1) + '%';
      hueThumb.style.left = (hsv.h / 360 * 100).toFixed(1) + '%';
      preview.style.background = hex;
      if (document.activeElement !== hexInput) hexInput.value = hex;
      if (commit) onPick(hex);
    };

    const drag = (el, read) => {
      let active = false;
      const move = (event) => {
        const box = el.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (event.clientX - box.left) / Math.max(box.width, 1)));
        const y = Math.max(0, Math.min(1, (event.clientY - box.top) / Math.max(box.height, 1)));
        read(x, y);
        emit(true);
      };
      el.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        active = true;
        try { el.setPointerCapture(event.pointerId); } catch { active = true; }
        move(event);
      });
      el.addEventListener('pointermove', (event) => { if (active) move(event); });
      const end = () => { active = false; };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('lostpointercapture', end);
    };

    drag(area, (x, y) => { hsv.s = x; hsv.v = 1 - y; });
    drag(hue, (x) => { hsv.h = Math.min(359.9, x * 360); });

    hexInput.addEventListener('input', () => {
      const raw = hexInput.value.trim();
      const hex = raw.startsWith('#') ? raw : '#' + raw;
      if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
      hsv = hexToHsv(hex);
      emit(true);
    });
    hexInput.addEventListener('blur', () => { hexInput.value = hsvToHex(hsv.h, hsv.s, hsv.v); });
    pop.querySelectorAll('[data-cp-hex]').forEach((swatch) => {
      swatch.onclick = () => {
        hsv = hexToHsv(swatch.dataset.cpHex);
        emit(true);
      };
    });
    pop.querySelector('.cp-done').onclick = closeColorPicker;

    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeColorPicker();
    };
    const onDown = (event) => {
      if (pop.contains(event.target) || anchor.contains(event.target)) return;
      closeColorPicker();
    };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => document.addEventListener('pointerdown', onDown, true), 0);
    colorPop = { pop, onKey, onDown };
    emit(false);
  }

  /* Saturation applies to the chosen text colour, not to the whole layer, so
     the background plate and the outline keep their own values. */
  function tintColor(hex, satPct) {
    if (!satPct || satPct === 100) return hex;
    const hsl = hexToHsl(hex);
    if (!hsl) return hex;
    const s = Math.max(0, Math.min(100, hsl[1] * satPct / 100));
    return 'hsl(' + hsl[0].toFixed(0) + ', ' + s.toFixed(0) + '%, ' + hsl[2].toFixed(0) + '%)';
  }

  function colorWithAlpha(hex, satPct, alpha) {
    if (!satPct || satPct === 100) return hexToRgba(hex, alpha);
    const hsl = hexToHsl(hex);
    if (!hsl) return hexToRgba(hex, alpha);
    const s = Math.max(0, Math.min(100, hsl[1] * satPct / 100));
    return 'hsla(' + hsl[0].toFixed(0) + ', ' + s.toFixed(0) + '%, ' + hsl[2].toFixed(0) + '%, ' + alpha + ')';
  }

  function subtitleStyle() {
    const size = Math.max(12, Math.min(48, numOr(settings.subtitleSize, SUB_DEFAULTS.subtitleSize)));
    const font = SUB_FONTS[settings.subtitleFont] ? settings.subtitleFont : SUB_DEFAULTS.subtitleFont;
    const weight = Math.max(400, Math.min(700, Math.round(numOr(settings.subtitleWeight, SUB_DEFAULTS.subtitleWeight) / 100) * 100));
    const rawColor = String(settings.subtitleColor || '');
    const rawBgColor = String(settings.subtitleBgColor || '');
    const color = /^#[0-9a-f]{6}$/i.test(rawColor) ? rawColor.toLowerCase() : SUB_DEFAULTS.subtitleColor;
    const bgColor = /^#[0-9a-f]{6}$/i.test(rawBgColor) ? rawBgColor.toLowerCase() : SUB_DEFAULTS.subtitleBgColor;
    const bg = Math.max(0, Math.min(100, numOr(settings.subtitleBg, SUB_DEFAULTS.subtitleBg)));
    const pad = Math.max(0, Math.min(30, numOr(settings.subtitlePad, SUB_DEFAULTS.subtitlePad)));
    const sat = Math.max(0, Math.min(200, numOr(settings.subtitleSat, SUB_DEFAULTS.subtitleSat)));
    const outline = Math.max(0, Math.min(100, numOr(settings.subtitleOutline, SUB_DEFAULTS.subtitleOutline)));
    const pos = ['bottom', 'center', 'top'].includes(settings.subtitlePos) ? settings.subtitlePos : SUB_DEFAULTS.subtitlePos;
    const legacyPos = pos === 'top' ? 90 : pos === 'center' ? 50 : 8;
    const posPct = Math.max(0, Math.min(100, numOr(settings.subtitlePosPct, legacyPos)));
    const line = Math.max(1, Math.min(2, numOr(settings.subtitleLine, SUB_DEFAULTS.subtitleLine)));
    const width = Math.max(35, Math.min(100, numOr(settings.subtitleWidth, SUB_DEFAULTS.subtitleWidth)));
    const delay = Math.max(-10, Math.min(10, numOr(settings.subtitleDelay, SUB_DEFAULTS.subtitleDelay)));
    return { size, font, weight, color, bg, bgColor, pad, sat, outline, pos, posPct, line, width, delay };
  }

  function paintSubtitleBox(el, s, scale) {
    const bg = s.bg / 100;
    const outline = s.outline / 100;
    const color = tintColor(s.color, s.sat);
    el.style.fontFamily = SUB_FONTS[s.font];
    el.style.fontSize = Math.round(s.size * (scale || 1)) + 'px';
    el.style.fontWeight = String(s.weight);
    el.style.color = color;
    el.style.lineHeight = String(s.line);
    el.style.background = bg > 0 ? 'rgba(' + hexToRgb(s.bgColor) + ', ' + bg.toFixed(2) + ')' : 'transparent';
    el.style.maxWidth = s.width + '%';
    el.style.setProperty('--sub-pad', String(s.pad));
    el.style.textShadow = outline > 0
      ? '0 1px 2px rgba(0,0,0,' + (0.5 + outline * 0.4).toFixed(2) + '), ' +
        '0 0 ' + Math.round(2 + outline * 9) + 'px rgba(0,0,0,' + (0.3 + outline * 0.55).toFixed(2) + '), ' +
        '0 0 1px rgba(0,0,0,' + (0.4 + outline * 0.6).toFixed(2) + ')'
      : 'none';
    /* Karaoke words use these two stops: full colour for the sung half and a
       translucent tint of the SAME colour for the unsung half. Both are real
       text colours (never background-clip:text), so the chosen hue is exact
       and the inherited text-shadow outline still works. */
    el.style.setProperty('--sub-hi', color);
    el.style.setProperty('--sub-lo', colorWithAlpha(s.color, s.sat, 0.62));
  }

  function applySubtitleStyle() {
    if (!subsLayer || !subsBox) return;
    const s = subtitleStyle();
    subsLayer.classList.remove('pos-top', 'pos-center');
    subsLayer.classList.add('pos-free');
    subsLayer.style.setProperty('--sub-pos', String(s.posPct));
    subDelay = s.delay;
    paintSubtitleBox(subsBox, s, 1);
    document.querySelectorAll('.subs-preview-text').forEach((el) => paintSubtitleBox(el, s, 0.78));
    /* A changed subtitle delay moves the active cue, so redraw immediately. */
    renderCues();
    paintSubFills();
  }

  function cueText(cue) {
    return String((cue && cue.text) || '')
      .replace(/\r/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* Music-player style lyrics: the active cue is split into words and each
     word fills left-to-right over its slice of the cue. WebVTT has no per-word
     timings here, so the cue duration is distributed by character count. */
  function buildKaraoke(cues) {
    const frag = document.createDocumentFragment();
    cues.forEach((cue, idx) => {
      const line = document.createElement('span');
      line.className = 'sub-line' + (idx < cues.length - 1 ? ' dim' : '');
      const start = Number(cue.startTime) || 0;
      const dur = Math.max(0.12, (Number(cue.endTime) || start + 1) - start);
      String(cueText(cue) || '').split('\n').forEach((seg, si) => {
        if (si) line.appendChild(document.createElement('br'));
        const tokens = seg.split(/(\s+)/);
        const letters = seg.replace(/\s/g, '').length || 1;
        let consumed = 0;
        tokens.forEach((tok) => {
          if (!tok) return;
          if (/^\s+$/.test(tok)) { line.appendChild(document.createTextNode(tok)); return; }
          const word = document.createElement('span');
          word.className = 'sub-word';
          const base = document.createElement('span');
          base.className = 'sub-base';
          base.textContent = tok;
          /* The sung half is a clipped copy driven by --fill. A real text
             colour (not background-clip:text) is essential: Chromium renders
             gradient-clipped glyphs dimmed in this Electron build, which made
             every subtitle colour look white/grey. */
          const fillSpan = document.createElement('span');
          fillSpan.className = 'sub-fill';
          fillSpan.dataset.text = tok;
          word.appendChild(base);
          word.appendChild(fillSpan);
          const from = consumed / letters;
          consumed += tok.replace(/\s/g, '').length;
          const to = consumed / letters;
          word.dataset.s = (start + dur * from).toFixed(3);
          word.dataset.e = (start + dur * to).toFixed(3);
          line.appendChild(word);
        });
      });
      frag.appendChild(line);
    });
    return frag;
  }

  function paintSubFills() {
    if (!subsBox) return false;
    const words = subsBox.querySelectorAll('.sub-word');
    if (!words.length) return false;
    const at = (Number(video.currentTime) || 0) - subDelay;
    words.forEach((el) => {
      const s = Number(el.dataset.s) || 0;
      const e = Number(el.dataset.e) || s;
      const fill = e > s ? Math.max(0, Math.min(1, (at - s) / (e - s))) : (at >= s ? 1 : 0);
      /* Update in 1% steps only. A style write and a paint for every word on
         every frame is real work on top of a playing video, and the eye cannot
         see the difference. */
      const key = fill.toFixed(2);
      if (el.dataset.fill === key) return;
      el.dataset.fill = key;
      el.style.setProperty('--fill', key);
      const singing = fill > 0.01 && fill < 0.995;
      if (el.classList.contains('singing') !== singing) el.classList.toggle('singing', singing);
    });
    return true;
  }

  let subPaintAt = 0;
  function subTick(ts) {
    /* No need to repaint fills while paused — the frozen frame keeps the last
       computed values and the loop would just burn a frame every 16 ms. */
    if (!activeSubKey || player.hidden || video.paused || !subsBox) { subRaf = 0; return; }
    /* 30 FPS is enough for a character-count fill and halves the style work. */
    if (ts && subPaintAt && ts - subPaintAt < 30) { subRaf = requestAnimationFrame(subTick); return; }
    subPaintAt = ts || 0;
    if (!paintSubFills()) { subRaf = 0; return; }
    subRaf = requestAnimationFrame(subTick);
  }

  function renderCues() {
    if (!subsBox) return;
    const track = subTrackEl && subTrackEl.track;
    let cues = [];
    if (track && activeSubKey) {
      /* Cue timings come from the file; the user can shift them when the
         subtitles were ripped from a different dub and drift. */
      const at = (Number(video.currentTime) || 0) - subDelay;
      try {
        if (track.cues && track.cues.length) {
          cues = Array.from(track.cues)
            .filter((c) => at >= c.startTime - 0.04 && at <= c.endTime && cueText(c));
        } else {
          cues = Array.from(track.activeCues || []).filter((c) => cueText(c));
        }
      } catch { cues = []; }
    }
    const sig = cues.map((c) => c.startTime + ':' + c.endTime + ':' + cueText(c)).join('|');
    if (sig === lastCueSig) return;
    lastCueSig = sig;
    subsBox.replaceChildren(buildKaraoke(cues));
    /* Paint immediately: cuechange also fires while paused/seeking, when the
       rAF loop is stopped, so the freshly built words need their fill now. */
    paintSubFills();
    if (cues.length) {
      if (!subRaf) subRaf = requestAnimationFrame(subTick);
    } else if (subRaf) {
      cancelAnimationFrame(subRaf);
      subRaf = 0;
    }
  }

  /* "hidden" keeps cue timings alive without letting the browser draw them. */
  function bindCueTrack(trackEl) {
    const track = trackEl && trackEl.track;
    if (!track) return;
    try { track.mode = 'hidden'; } catch {}
    track.addEventListener('cuechange', renderCues);
    trackEl.addEventListener('cuechange', renderCues);
    renderCues();
  }

  /* Some titles ship a subtitle track per dub ("ТВ3", "Universal Russia").
     When the user switches the audio, follow it if such a track exists. */
  function matchSubtitleToAudio(label) {
    const needle = String(label || '').toLowerCase().trim();
    if (!needle || !activeSubKey) return;
    const hit = subtitles.find((s) => String(s.name || '').toLowerCase().includes(needle));
    if (!hit || hit.url === activeSubKey) return;
    setSubtitle(hit.url, hit.name);
  }

  function persistSubSoon(patch) {
    clearTimeout(subSaveTimer);
    subSaveTimer = setTimeout(() => {
      if (window.NitrateStore) window.NitrateStore.patchSettings(patch);
    }, 180);
  }

  function setSubSetting(patch) {
    Object.assign(settings, patch);
    applySubtitleStyle();
    if (window.NitrateStore) window.NitrateStore.patchSettings(patch);
  }

  function eqPoints(gains) {
    const w = 280;
    const mid = 31;
    const amp = 26;
    return gains.map((g, i) => {
      const x = (i / (EQ_BANDS.length - 1)) * w;
      const y = mid - (g / 12) * amp;
      return x.toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');
  }

  function eqCurve(gains) {
    return '<svg class="eq-curve" viewBox="0 0 280 62" preserveAspectRatio="none" aria-hidden="true">' +
      '<line class="eq-grid" x1="0" y1="15.5" x2="280" y2="15.5"/>' +
      '<line class="eq-grid" x1="0" y1="46.5" x2="280" y2="46.5"/>' +
      '<line class="eq-zero" x1="0" y1="31" x2="280" y2="31"/>' +
      '<polyline class="eq-line" points="' + eqPoints(gains) + '"/>' +
      '</svg>';
  }

  /* --------------------------------------------------------------- panel */

  function panelTabsList() {
    const tabs = [['video', 'Видео'], ['audio', 'Звук'], ['subs', 'Субтитры']];
    if (current && Array.isArray(current.cast) && current.cast.length) tabs.push(['cast', 'Актёры']);
    if (seriesEpisodes.length) tabs.push(['episodes', 'Серии']);
    return tabs;
  }

  /* Speed is shown as whole numbers and quarters — ¼×, ½×, 1×, 1½×, 3× —
     so the readout is a concrete value without a decimal point. */
  const SPEED_MIN = 0.25;
  const SPEED_MAX = 3;
  const speedToPct = (v) => {
    const x = Math.max(SPEED_MIN, Math.min(SPEED_MAX, v));
    return x <= 1
      ? ((x - SPEED_MIN) / (1 - SPEED_MIN)) * 50
      : 50 + ((x - 1) / (SPEED_MAX - 1)) * 50;
  };
  const pctToSpeed = (p) => {
    const x = Math.max(0, Math.min(100, p));
    const raw = x <= 50
      ? SPEED_MIN + (x / 50) * (1 - SPEED_MIN)
      : 1 + ((x - 50) / 50) * (SPEED_MAX - 1);
    return Math.max(SPEED_MIN, Math.min(SPEED_MAX, Math.round(raw * 4) / 4));
  };
  const fmtSpeed = (v) => {
    const speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, Number(v) || 1));
    /* Multiplier readout: 1×, 1,25×, 0,5× — no percent, no trailing zeros. */
    const text = String(Math.round(speed * 100) / 100).replace(/\.?0+$/, '');
    return text.replace('.', ',') + '×';
  };
  const normalizeSpeed = (v) => {
    const n = Number(v);
    if (!n || !isFinite(n)) return 1;
    return Math.max(SPEED_MIN, Math.min(SPEED_MAX, Math.round(n * 4) / 4));
  };

  function openPanel(tab, source) {
    if (!current && !seriesEpisodes.length) return;
    /* The compact window is too small for the drawer: it would cover the whole
       player. Settings stay available in the normal window. */
    if (pipMode) return;
    if (panelOpen && panelSource === source && source) { closePanel(); return; }
    panelTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelTab = tab || panelTab || 'video';
    panelSource = source || '';
    panelOpen = true;
    panel.hidden = false;
    ui.classList.add('panel-open');
    player.classList.remove('idle');
    clearTimeout(hideTimer);
    keepCursor();
    renderPanel();
    /* The panel draws its own backdrop layer — let app.js size it now that it
       is visible (it has no layout box while hidden). */
    window.dispatchEvent(new Event('nitrate:panel-bgfx'));
  }

  function closePanel() {
    if (!panelOpen) return;
    closeColorPicker();
    panelOpen = false;
    panelSource = '';
    panel.hidden = true;
    ui.classList.remove('panel-open');
    /* Give the keyboard back to whatever opened the panel. */
    if (panelTrigger && panelTrigger.isConnected) panelTrigger.focus({ preventScroll: true });
    panelTrigger = null;
    showUi();
    showCursor();
  }

  function renderPanel() {
    if (!panelOpen) return;
    closeColorPicker();
    const tabs = panelTabsList();
    const currentTab = tabs.find((t) => t[0] === panelTab) ? panelTab : 'video';
    panelTab = currentTab;
    panelTitle.textContent = (tabs.find((t) => t[0] === currentTab) || tabs[0])[1];
    panelTabs.innerHTML = tabs.map(([id, label]) =>
      '<button class="panel-tab' + (id === currentTab ? ' active' : '') + '" role="tab" aria-selected="' + (id === currentTab) + '" data-tab="' + id + '">' + label + '</button>'
    ).join('');
    panelTabs.querySelectorAll('.panel-tab').forEach((btn) => {
      btn.onclick = () => { panelTab = btn.dataset.tab; panelSource = 'tab'; renderPanel(); };
    });

    const sameTab = panelBody.dataset.tab === currentTab;
    const scroll = sameTab ? panelBody.scrollTop : 0;
    if (currentTab === 'video') renderVideoTab();
    else if (currentTab === 'audio') renderAudioTab();
    else if (currentTab === 'subs') renderSubsTab();
    else if (currentTab === 'cast') renderCastTab();
    else if (currentTab === 'episodes') renderEpisodesTab();
    panelBody.dataset.tab = currentTab;
    if (sameTab) panelBody.scrollTop = scroll;
  }

  function renderVideoTab() {
    const cg = colorGrade();
    const levels = hls && hls.levels
      ? hls.levels.map((l, i) => ({ l, i })).sort((a, b) => (b.l.height || 0) - (a.l.height || 0))
      : [];
    const autoActive = !hls || hls.autoLevelEnabled;
    const qualityChips = '<button class="chip' + (autoActive ? ' active' : '') + '" data-q="auto">Авто</button>' +
      levels.map(({ l, i }) => {
        const label = l.height ? l.height + 'p' : Math.round(l.bitrate / 1000) + ' kbps';
        const active = hls && !hls.autoLevelEnabled && hls.currentLevel === i;
        return '<button class="chip' + (active ? ' active' : '') + '" data-q="' + i + '">' + label + '</button>';
      }).join('');

    const speed = normalizeSpeed(video.playbackRate || 1);

    const fit = String(settings.videoFit || 'contain');
    const customScale = hasCustomScale();
    const FIT_MODES = [
      ['contain', 'По размеру'],
      ['cover', 'Убрать полосы'],
      ['fill', 'Растянуть']
    ];
    const fitChips = FIT_MODES.map(([id, label]) =>
      '<button class="chip' + (!customScale && fit === id ? ' active' : '') + '" data-fit="' + id + '">' + label + '</button>'
    ).join('') + (customScale ? '<button class="chip active" data-fit="custom">Своё</button>' : '');
    const offsetX = scaleOffset(settings.videoScaleX);
    const offsetY = scaleOffset(settings.videoScaleY);

    const presetChips = COLOR_PRESETS.map(([id, label]) =>
      '<button class="chip' + (cg.preset === id ? ' active' : '') + '" data-color="' + id + '">' + label + '</button>'
    ).join('') + (cg.preset === 'custom' ? '<button class="chip active" data-color="custom">Свои</button>' : '');

    const sliders = COLOR_KEYS.map(([key, label, min, max, step, fmt]) => {
      const value = cg[key];
      return '<div class="panel-slider">' +
        '<label for="cg-' + key + '">' + label + '</label>' +
        '<output id="cg-' + key + '-val">' + fmt(value) + '</output>' +
        '<input id="cg-' + key + '" type="range" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '" data-color-key="' + key + '" />' +
        '</div>';
    }).join('');

    panelBody.innerHTML =
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Качество</span><em>' + (autoActive ? 'авто' : 'выбрано') + '</em></div>' +
        '<div class="chips">' + qualityChips + '</div>' +
      '</div>' +
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Скорость</span><em id="speed-val">' + fmtSpeed(speed) + '</em></div>' +
        '<div class="panel-slider speed-slider">' +
          '<input id="speed-range" type="range" min="0" max="100" step="1" value="' + speedToPct(speed) + '" aria-label="Скорость воспроизведения" />' +
          '<div class="speed-marks">' +
            '<span style="left:0%">0,25×</span><span style="left:50%">1×</span><span style="left:100%">3×</span>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Масштаб</span></div>' +
        '<div class="chips">' + fitChips + '</div>' +
        '<div class="panel-slider">' +
          '<label for="scale-x">Ширина</label>' +
          '<output id="scale-x-val">' + fmtOffset(offsetX) + '</output>' +
          '<input id="scale-x" type="range" min="' + SCALE_OFFSET_MIN + '" max="' + SCALE_OFFSET_MAX + '" step="1" value="' + offsetX + '" aria-label="Растяжение по ширине" />' +
        '</div>' +
        '<div class="panel-slider">' +
          '<label for="scale-y">Высота</label>' +
          '<output id="scale-y-val">' + fmtOffset(offsetY) + '</output>' +
          '<input id="scale-y" type="range" min="' + SCALE_OFFSET_MIN + '" max="' + SCALE_OFFSET_MAX + '" step="1" value="' + offsetY + '" aria-label="Растяжение по высоте" />' +
        '</div>' +
      '</div>' +
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Цветокоррекция</span><button class="panel-link" data-color-reset>Сбросить</button></div>' +
        '<div class="chips">' + presetChips + '</div>' +
        sliders +
      '</div>';

    panelBody.querySelectorAll('[data-q]').forEach((btn) => {
      btn.onclick = () => {
        if (!hls) return;
        const q = btn.dataset.q;
        let saved = 'auto';
        if (q === 'auto') {
          hls.nextLevel = -1;
        } else {
          const target = Number(q);
          const cur = hls.levels && hls.levels[hls.currentLevel];
          const next = hls.levels && hls.levels[target];
          /* Dropping quality takes effect at once; raising it waits for the
             next fragment so the current one is never flushed mid-scene. */
          if (cur && next && next.height && cur.height && next.height < cur.height) hls.currentLevel = target;
          else hls.nextLevel = target;
          if (next && next.height) saved = next.height;
        }
        /* The choice survives the next episode and the next launch, instead of
           silently falling back to Auto on every manifest. */
        settings.quality = saved;
        if (window.NitrateStore) window.NitrateStore.patchSettings({ quality: saved });
        panelBody.querySelectorAll('[data-q]').forEach((c) => c.classList.toggle('active', c === btn));
        renderQualityLabel();
      };
    });

    const speedRange = panelBody.querySelector('#speed-range');
    if (speedRange) {
      const out = panelBody.querySelector('#speed-val');
      speedRange.oninput = () => {
        const value = pctToSpeed(Number(speedRange.value));
        video.playbackRate = value;
        settings.speed = value;
        if (out) out.textContent = fmtSpeed(value);
        clearTimeout(speedSaveTimer);
        speedSaveTimer = setTimeout(() => {
          if (window.NitrateStore) window.NitrateStore.patchSettings({ speed: value });
        }, 160);
      };
    }

    panelBody.querySelectorAll('[data-fit]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.fit;
        if (id === 'custom') return;
        /* A delayed slider save must not write the old offset back over the
           reset that this click is doing. */
        clearTimeout(scaleSaveTimer);
        settings.videoFit = id;
        /* A fit mode starts clean: offsets belong to the «Своё» mode. */
        settings.videoScaleX = 100;
        settings.videoScaleY = 100;
        applyVideoFit();
        if (window.NitrateStore) {
          window.NitrateStore.patchSettings({ videoFit: id, videoScaleX: 100, videoScaleY: 100 });
        }
        renderPanel();
      };
    });

    ['x', 'y'].forEach((axis) => {
      const range = panelBody.querySelector('#scale-' + axis);
      const out = panelBody.querySelector('#scale-' + axis + '-val');
      if (!range) return;
      const key = axis === 'x' ? 'videoScaleX' : 'videoScaleY';
      range.oninput = () => {
        const offset = clampOffset(range.value);
        const value = 100 + offset;
        settings[key] = value;
        if (out) out.textContent = fmtOffset(offset);
        applyVideoFit();
        syncScaleChips();
        clearTimeout(scaleSaveTimer);
        scaleSaveTimer = setTimeout(() => {
          if (window.NitrateStore) window.NitrateStore.patchSettings({ [key]: value });
        }, 180);
      };
    });

    panelBody.querySelectorAll('[data-color]').forEach((btn) => {
      btn.onclick = () => {
        const preset = COLOR_PRESETS.find((p) => p[0] === btn.dataset.color);
        if (!preset) return;
        settings.colorGrade = { preset: preset[0], ...preset[2] };
        applyColorGrade();
        if (window.NitrateStore) window.NitrateStore.patchSettings({ colorGrade: settings.colorGrade });
        renderPanel();
      };
    });

    const reset = panelBody.querySelector('[data-color-reset]');
    if (reset) reset.onclick = () => {
      settings.colorGrade = { preset: 'off', brightness: 1, contrast: 1, saturation: 1, hue: 0 };
      applyColorGrade();
      if (window.NitrateStore) window.NitrateStore.patchSettings({ colorGrade: settings.colorGrade });
      renderPanel();
    };

    panelBody.querySelectorAll('[data-color-key]').forEach((input) => {
      input.oninput = () => {
        const key = input.dataset.colorKey;
        const value = Number(input.value);
        const next = colorGrade();
        next[key] = value;
        next.preset = 'custom';
        settings.colorGrade = next;
        const meta = COLOR_KEYS.find((c) => c[0] === key);
        const out = panelBody.querySelector('#cg-' + key + '-val');
        if (out && meta) out.textContent = meta[5](value);
        panelBody.querySelectorAll('[data-color]').forEach((chip) => chip.classList.remove('active'));
        applyColorGrade();
        persistColorSoon(next);
      };
    });
  }

  function renderAudioTab() {
    const tracks = audioTracks();
    const rows = tracks.length
      ? tracks.map((track, i) => {
          const label = audioNames[i] || track.name || track.lang || ('Дорожка ' + (i + 1));
          const active = !!hls && hls.audioTrack === i;
          return '<button class="panel-row' + (active ? ' active' : '') + '" data-audio="' + i + '">' +
            '<span class="row-main"><span>' + esc(label) + '</span>' + (track.lang ? '<small>' + esc(track.lang) + '</small>' : '') + '</span>' +
            (active ? '<svg class="icon sm"><use href="#i-check"/></svg>' : '') +
            '</button>';
        }).join('')
      : '<div class="panel-hint">В этом потоке одна аудиодорожка.</div>';

    const eq = equalizer();
    const presetChips = EQ_PRESETS.map(([id, label]) =>
      '<button class="chip' + (eq.preset === id ? ' active' : '') + '" data-eq="' + id + '">' + label + '</button>'
    ).join('');

    const bands = EQ_BANDS.map((freq, i) =>
      '<div class="eq-band">' +
        '<span>' + EQ_LABELS[i] + ' Гц</span>' +
        '<input type="range" min="-12" max="12" step="1" value="' + eq.gains[i] + '" data-eq-band="' + i + '" aria-label="' + EQ_LABELS[i] + ' Гц" />' +
        '<output id="eq-val-' + i + '">' + (eq.gains[i] > 0 ? '+' : '') + eq.gains[i] + ' дБ</output>' +
      '</div>'
    ).join('');

    panelBody.innerHTML =
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Аудиодорожка</span><em>' + (tracks.length || 1) + '</em></div>' +
        '<div class="panel-list">' + rows + '</div>' +
      '</div>' +
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Эквалайзер</span><button class="panel-link" data-eq-reset>Сбросить</button></div>' +
        '<div class="chips">' + presetChips + '</div>' +
        eqCurve(eq.gains) +
        '<div class="eq-bands">' + bands + '</div>' +
      '</div>';

    panelBody.querySelectorAll('[data-audio]').forEach((btn) => {
      btn.onclick = () => {
        const index = Number(btn.dataset.audio);
        if (!hls) return;
        hls.audioTrack = index;
        const track = tracks[index];
        const label = audioNames[index] || (track && (track.name || track.lang)) || ('Дорожка ' + (index + 1));
        settings.audioName = label;
        if (current && current.prefs) current.prefs.audioTitle = label;
        if (window.NitrateStore) window.NitrateStore.patchSettings({ audioName: label });
        renderAudioLabel();
        matchSubtitleToAudio(label);
        renderPanel();
      };
    });

    panelBody.querySelectorAll('[data-eq]').forEach((btn) => {
      btn.onclick = () => {
        const preset = EQ_PRESETS.find((p) => p[0] === btn.dataset.eq);
        if (!preset) return;
        settings.equalizer = { preset: preset[0], gains: preset[2].slice() };
        applyEqualizer();
        if (window.NitrateStore) window.NitrateStore.patchSettings({ equalizer: settings.equalizer });
        renderPanel();
      };
    });

    const reset = panelBody.querySelector('[data-eq-reset]');
    if (reset) reset.onclick = () => {
      settings.equalizer = { preset: 'off', gains: [0, 0, 0, 0, 0] };
      applyEqualizer();
      if (window.NitrateStore) window.NitrateStore.patchSettings({ equalizer: settings.equalizer });
      renderPanel();
    };

    panelBody.querySelectorAll('[data-eq-band]').forEach((input) => {
      input.oninput = () => {
        const index = Number(input.dataset.eqBand);
        const value = Number(input.value);
        const next = equalizer();
        next.gains[index] = value;
        next.preset = 'custom';
        settings.equalizer = next;
        applyEqualizer();
        const out = panelBody.querySelector('#eq-val-' + index);
        if (out) out.textContent = (value > 0 ? '+' : '') + value + ' дБ';
        const line = panelBody.querySelector('.eq-line');
        if (line) line.setAttribute('points', eqPoints(next.gains));
        panelBody.querySelectorAll('[data-eq]').forEach((chip) => chip.classList.remove('active'));
        persistEqSoon(next);
      };
    });
  }

  function renderSubsTab() {
    const s = subtitleStyle();
    const dub = currentAudioLabel().toLowerCase().trim();
    const rows = '<button class="panel-row' + (!activeSubKey ? ' active' : '') + '" data-sub="">' +
        '<span class="row-main"><span>Выключены</span></span>' +
        (!activeSubKey ? '<svg class="icon sm"><use href="#i-check"/></svg>' : '') +
      '</button>' +
      subtitles.map((sub) => {
        const active = activeSubKey === sub.url;
        const forDub = !!dub && String(sub.name || '').toLowerCase().includes(dub);
        const note = forDub ? 'эта озвучка' : (sub.lang || '');
        return '<button class="panel-row' + (active ? ' active' : '') + '" data-sub="' + esc(sub.url) + '">' +
          '<span class="row-main"><span>' + esc(sub.name || 'Субтитры') + '</span>' + (note ? '<small>' + esc(note) + '</small>' : '') + '</span>' +
          (active ? '<svg class="icon sm"><use href="#i-check"/></svg>' : '') +
          '</button>';
      }).join('');

    const section = (title, value, body) =>
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>' + title + '</span>' + (value ? '<em>' + value + '</em>' : '') + '</div>' +
        body +
      '</div>';
    const chips = (attr, list) => '<div class="chips">' + list.map(([value, label, active]) =>
      '<button class="chip' + (active ? ' active' : '') + '" data-' + attr + '="' + value + '">' + label + '</button>'
    ).join('') + '</div>';
    const slider = (label, key, value, min, max, step, fmt) =>
      '<div class="panel-slider">' +
        '<label for="sub-' + key + '">' + label + '</label>' +
        '<output id="sub-' + key + '-val">' + fmt(value) + '</output>' +
        '<input id="sub-' + key + '" type="range" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '" data-subrange="' + key + '">' +
      '</div>';
    const SUB_FMT = {
      subtitleBg: (v) => v + '%',
      subtitlePad: (v) => v + ' px',
      subtitleSize: (v) => v + ' px',
      subtitleSat: (v) => v + '%',
      subtitleOutline: (v) => v + '%',
      subtitleWidth: (v) => v + '%',
      subtitlePosPct: (v) => v + '%',
      subtitleLine: (v) => Math.round(Number(v) * 100) + '%',
      subtitleDelay: (v) => (v > 0 ? '+' : '') + Math.round(Number(v) * 1000) + ' мс'
    };
    const audioName = currentAudioLabel();
    const dubMatched = !!dub && subtitles.some((sub) => String(sub.name || '').toLowerCase().includes(dub));
    const dubHint = !audioName ? '' : (dubMatched
      ? 'Озвучка: <b>' + esc(audioName) + '</b>. Субтитры этой озвучки выбраны автоматически.'
      : 'Озвучка: <b>' + esc(audioName) + '</b>. В базе один файл субтитров, снятый с другой озвучки: если текст расходится, поправьте время в «Синхронизации».');
    const swatches = (attr, list, active) => '<div class="subs-swatches">' + list.map(([hex, label]) =>
      '<button class="subs-swatch' + (String(active).toLowerCase() === hex ? ' active' : '') +
        '" data-' + attr + '="' + hex + '" title="' + label + '" aria-label="' + label + '">' +
        '<i style="background:' + hex + '"></i></button>'
    ).join('') + '</div>';

    panelBody.innerHTML =
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Дорожка</span><em>' + subtitles.length + '</em></div>' +
        '<div class="panel-list">' + rows + '</div>' +
        (subtitles.length ? '' : '<div class="panel-hint" style="margin-top:10px">Для этого видео субтитры не добавлены.</div>') +
        (audioName
          ? '<div class="panel-hint" style="margin-top:10px">' + dubHint + '</div>'
          : '') +
      '</div>' +
      section('Синхронизация', '', slider('Сдвиг', 'subtitleDelay', s.delay, -5, 5, 0.1, SUB_FMT.subtitleDelay)) +
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Оформление</span><em>предпросмотр</em></div>' +
        '<div class="subs-preview"><div class="subs-preview-text">Так будут выглядеть субтитры</div></div>' +
      '</div>' +
      section('Фон', '', 
        '<div class="panel-hint" style="margin:0 0 6px">Цвет плашки</div>' +
        swatches('subbgcolor', SUB_BG_COLORS, s.bgColor) +
        slider('Прозрачность плашки', 'subtitleBg', s.bg, 0, 100, 1, SUB_FMT.subtitleBg) +
        slider('Размер плашки', 'subtitlePad', s.pad, 0, 30, 1, SUB_FMT.subtitlePad)) +
      section('Цвет текста', '', swatches('subcolor', SUB_COLORS, s.color) +
        '<button class="subs-custom" id="sub-color-trigger" type="button" aria-label="Свой цвет текста">' +
          '<i class="subs-custom-dot" id="sub-color-dot" style="background:' + s.color + '"></i>' +
          '<span>Свой цвет</span>' +
          '<em id="sub-color-hex">' + esc(s.color) + '</em>' +
        '</button>' +
        slider('Насыщенность', 'subtitleSat', s.sat, 0, 200, 5, SUB_FMT.subtitleSat)) +
      section('Размер', '', slider('Кегль', 'subtitleSize', s.size, 12, 48, 1, SUB_FMT.subtitleSize)) +
      section('Шрифт', '', chips('subfont', [
        ['sans', 'Системный', s.font === 'sans'], ['serif', 'С засечками', s.font === 'serif'],
        ['mono', 'Моно', s.font === 'mono'], ['condensed', 'Узкий', s.font === 'condensed']
      ])) +
      section('Жирность', '', slider('Вес', 'subtitleWeight', s.weight, 400, 700, 100, (v) => String(v))) +
      section('Обводка', '', slider('Чёткость', 'subtitleOutline', s.outline, 0, 100, 1, SUB_FMT.subtitleOutline)) +
      section('Положение', '', slider('Высота', 'subtitlePosPct', s.posPct, 0, 100, 1, SUB_FMT.subtitlePosPct)) +
      section('Ширина', '', slider('Ширина блока', 'subtitleWidth', s.width, 35, 100, 1, SUB_FMT.subtitleWidth)) +
      section('Интервал', '', slider('Межстрочный', 'subtitleLine', s.line, 1, 2, 0.05, SUB_FMT.subtitleLine)) +
      '<div class="panel-section"><button class="panel-link" data-subreset>Сбросить оформление</button></div>';

    const refresh = () => {
      const top = panelBody.scrollTop;
      renderPanel();
      panelBody.scrollTop = top;
    };

    panelBody.querySelectorAll('[data-sub]').forEach((btn) => {
      btn.onclick = () => {
        const url = btn.dataset.sub;
        const sub = subtitles.find((x) => x.url === url);
        setSubtitle(url, sub ? sub.name : '');
        refresh();
      };
    });

    panelBody.querySelectorAll('[data-subfont]').forEach((btn) => {
      btn.onclick = () => { setSubSetting({ subtitleFont: btn.dataset.subfont }); refresh(); };
    });
    panelBody.querySelectorAll('[data-subcolor]').forEach((btn) => {
      btn.onclick = () => { setSubSetting({ subtitleColor: btn.dataset.subcolor }); refresh(); };
    });
    panelBody.querySelectorAll('[data-subbgcolor]').forEach((btn) => {
      btn.onclick = () => { setSubSetting({ subtitleBgColor: btn.dataset.subbgcolor }); refresh(); };
    });
    const customColor = panelBody.querySelector('#sub-color-trigger');
    if (customColor) {
      customColor.onclick = () => {
        openColorPicker(customColor, s.color, (hex) => {
          setSubSetting({ subtitleColor: hex });
          const dot = panelBody.querySelector('#sub-color-dot');
          const out = panelBody.querySelector('#sub-color-hex');
          if (dot) dot.style.background = hex;
          if (out) out.textContent = hex;
        });
      };
    }
    panelBody.querySelectorAll('[data-subrange]').forEach((input) => {
      input.oninput = () => {
        const key = input.dataset.subrange;
        const value = Number(input.value);
        settings[key] = value;
        applySubtitleStyle();
        const out = panelBody.querySelector('#sub-' + key + '-val');
        const fmt = SUB_FMT[key];
        if (out && fmt) out.textContent = fmt(value);
        persistSubSoon({ [key]: value });
      };
    });
    const reset = panelBody.querySelector('[data-subreset]');
    if (reset) reset.onclick = () => { setSubSetting({ ...SUB_DEFAULTS }); refresh(); };

    applySubtitleStyle();
  }

  let episodeSeason = null;

  /* Who actually played a role in the open episode. The catalogue only has a
     title-wide list, so app.js bridges to the IMDb billing block (per-episode
     character names) and hands the result back. Until it arrives — or if it
     cannot be fetched at all — the ranked title cast stays as a fallback. */
  function castKey() {
    if (!current) return '';
    const isSeries = seriesEpisodes.length > 0 ||
      !!(current.playlist && Array.isArray(current.playlist.seasons) && current.playlist.seasons.length);
    return String(current.meta.id) + ':' + (isSeries ? current.season + ':' + current.episode : 'feature');
  }

  function ensureEpisodeCast() {
    const mod = window.NitrateCast;
    if (!current || !mod || typeof mod.episodeCast !== 'function') return;
    if (!Array.isArray(current.cast) || !current.cast.length) return;
    const key = castKey();
    if (castState.key === key && castState.phase !== 'idle') return;
    const isSeries = seriesEpisodes.length > 0 ||
      !!(current.playlist && Array.isArray(current.playlist.seasons) && current.playlist.seasons.length);
    castState = { key, phase: 'loading', items: null };
    mod.episodeCast({
      id: current.meta.id,
      title: current.meta.title,
      originName: current.meta.originName || '',
      year: current.meta.year,
      isSeries,
      season: current.season,
      episode: current.episode,
      actors: current.cast
    }).then((items) => {
      if (!current || castKey() !== key) return;
      castState = { key, phase: 'ready', items: Array.isArray(items) && items.length ? items : null };
      if (panelOpen && panelTab === 'cast') renderCastTab();
    }).catch(() => {
      if (!current || castKey() !== key) return;
      castState = { key, phase: 'failed', items: null };
      if (panelOpen && panelTab === 'cast') renderCastTab();
    });
  }

  function renderCastTab() {
    ensureEpisodeCast();
    const titleCast = (current && Array.isArray(current.cast)) ? current.cast : [];
    const episodeCast = castState.phase === 'ready' && Array.isArray(castState.items) ? castState.items : null;
    const isEpisode = !!(episodeCast && episodeCast.length);
    const cast = isEpisode ? episodeCast : titleCast;
    const isSeries = seriesEpisodes.length > 0;
    const counts = !isEpisode && cast.some((a) => (Number(a.episode_count) || 0) > 0);
    const PAGE = 60;
    const shown = !isEpisode && castExpanded ? cast.length : Math.min(PAGE, cast.length);
    const list = cast.slice(0, shown);

    /* «Джон де Ланси» must read as «ДЛ», not «ДД»: lowercase particles are
       skipped the way IMDb itself abbreviates them. */
    const initials = (name) => String(name || '?').trim().split(/\s+/)
      .filter((word) => word && !/^(?:де|да|ди|ла|ле|ван|фон|дер|дель|аль|эль|of|the|de|da|di|la|le|van|von|der|al)$/i.test(word))
      .slice(0, 2)
      .map((word) => (word[0] || '')).join('').toUpperCase() || '?';

    const rows = list.map((a) => {
      const name = a.name || 'Без имени';
      /* In episode mode the role is the name the character goes by in that
         very episode, so it is already the current one. */
      const role = isEpisode ? (a.role || '') : (Array.isArray(a.characters) ? a.characters[0] : '');
      const alias = isEpisode && a.alias ? ' <em class="panel-cast-alias">' + esc(a.alias) + '</em>' : '';
      const eps = isEpisode ? 0 : (Number(a.episode_count) || 0);
      const photo = isEpisode ? (a.photo || '') : (a.avatar_url || a.photo_url || '');
      /* A clickable card means a real person page exists; without a catalogue
         id the card must not pretend to be a link. */
      const personId = a.id ? String(a.id) : '';
      return '<div class="panel-cast-item' + (personId ? ' is-link' : '') + '"' +
        (isEpisode && a.key ? ' data-cast-key="' + esc(a.key) + '"' : '') +
        (personId ? ' data-person="' + esc(personId) + '" role="button" tabindex="0"' : '') + '>' +
        '<span class="panel-cast-photo">' +
          '<span class="panel-cast-initials" aria-hidden="true">' + esc(initials(name)) + '</span>' +
          (photo ? '<img src="' + esc(photo) + '" alt="" loading="lazy" decoding="async" draggable="false">' : '') +
        '</span>' +
        '<span class="panel-cast-body">' +
          '<span class="panel-cast-name">' + esc(name) + '</span>' +
          (role ? '<span class="panel-cast-role">' + esc(role) + alias + '</span>' : '') +
        '</span>' +
        (eps > 1 ? '<span class="panel-cast-eps" title="Серий: ' + eps + '">' + eps + '</span>' : '') +
        '</div>';
    }).join('');

    let head;
    let hint;
    if (isEpisode) {
      head = '<span>' + (isSeries ? 'В серии' : 'В фильме') + '</span><em>' +
        (isSeries && current ? 'S' + current.season + ' · E' + current.episode : cast.length) + '</em>';
      hint = isSeries
        ? 'Все, кто указан в титрах этой серии. Роль — как в титрах.'
        : 'Все, кто указан в титрах фильма. Роль — как в титрах.';
    } else {
      head = '<span>В ролях</span><em>' + cast.length + '</em>';
      if (!cast.length) hint = 'Для этого тайтла состав не указан.';
      else if (castState.phase === 'loading') hint = 'Собираем состав серии…';
      else if (castState.phase === 'failed') hint = 'Состав серии недоступен — показан весь сериал.';
      else if (castState.phase === 'ready') hint = 'Состав серии не найден — показан весь сериал.';
      else if (isSeries && counts) hint = 'Цифра справа — число серий с этим актёром.';
      else hint = 'Порядок — как в титрах.';
    }

    const hidden = cast.length - shown;
    const more = !isEpisode && cast.length > PAGE
      ? '<button class="panel-link panel-cast-more" data-cast-more>' +
          (castExpanded ? 'Свернуть' : 'Показать всех — ещё ' + hidden) +
        '</button>'
      : '';

    panelBody.innerHTML =
      '<div class="panel-section">' +
        '<div class="panel-section-head">' + head + '</div>' +
        '<div class="panel-hint">' + hint + '</div>' +
        (rows ? '<div class="panel-cast">' + rows + '</div>' : '') +
        more +
      '</div>';

    const moreBtn = panelBody.querySelector('[data-cast-more]');
    if (moreBtn) moreBtn.onclick = () => {
      castExpanded = !castExpanded;
      renderPanel();
    };

    /* A broken portrait must not leave an empty circle: the initials sit
       underneath, so removing the failed image reveals them. */
    panelBody.querySelectorAll('.panel-cast-photo img').forEach((img) => {
      img.addEventListener('error', () => img.remove(), { once: true });
    });

    /* The card lifts on hover, so it must also act: opening the actor page is
       the only honest destination. Cards without a catalogue id never lift. */
    panelBody.querySelectorAll('[data-person]').forEach((card) => {
      const openPerson = () => {
        const id = card.getAttribute('data-person');
        if (!id) return;
        close();
        location.hash = '#/person/' + encodeURIComponent(id);
      };
      card.addEventListener('click', openPerson);
      card.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openPerson();
      });
    });
  }

  function renderEpisodesTab() {
    const seasons = [...new Set(seriesEpisodes.map((x) => Number(x.season)))].sort((a, b) => a - b);
    const season = seasons.includes(Number(episodeSeason)) ? Number(episodeSeason)
      : (seasons.includes(Number(current?.season)) ? Number(current.season) : seasons[0]);
    episodeSeason = season;
    const list = seriesEpisodes
      .map((item, i) => ({ item, i }))
      .filter(({ item }) => Number(item.season) === season);

    const rows = list.map(({ item, i }) => {
      const active = i === currentIndex;
      const watched = episodeWatched(item);
      const title = episodeTitle(item);
      const label = item.obj.episode_label || item.episode;
      return '<div class="panel-row' + (active ? ' active' : '') + (watched ? ' watched' : '') + '" data-ep="' + i + '" role="button" tabindex="0">' +
        '<span class="row-main"><span>' + esc(title || 'Серия ' + label) + '</span>' +
          '<small>Серия ' + esc(label) + (item.obj.duration ? ' · ' + Math.round(item.obj.duration / 60) + ' мин' : '') + '</small>' +
        '</span>' +
        '<span class="ep-mark' + (watched ? ' on' : '') + '" data-ep-mark="' + i + '" role="button" tabindex="0" ' +
          'title="' + (watched ? 'Отметить непросмотренной' : 'Отметить просмотренной') + '" ' +
          'aria-label="' + (watched ? 'Отметить непросмотренной' : 'Отметить просмотренной') + '">' +
          '<svg class="icon sm"><use href="#i-check"/></svg>' +
        '</span>' +
        '</div>';
    }).join('');

    const seasonChips = '<div class="chips">' + seasons.map((n) =>
      '<button class="chip' + (n === season ? ' active' : '') + '" data-season="' + n + '">' +
        (seasons.length > 1 ? 'Сезон ' + n : 'Все серии') +
      '</button>'
    ).join('') + '</div>';

    panelBody.innerHTML =
      (seasons.length > 1
        ? '<div class="panel-section">' +
            '<div class="panel-section-head"><span>Сезоны</span><em>' + seasons.length + '</em></div>' +
            seasonChips +
          '</div>'
        : '') +
      '<div class="panel-section">' +
        '<div class="panel-section-head"><span>Серии</span><em>' + list.length + '</em></div>' +
        '<div class="panel-list">' + rows + '</div>' +
      '</div>' +
      '<div class="panel-section">' +
        '<button class="panel-toggle" data-autonext>' +
          '<span>Следующая серия автоматически</span>' +
          '<span class="switch' + (settings.autoNext !== false ? ' on' : '') + '"></span>' +
        '</button>' +
      '</div>';

    panelBody.querySelectorAll('[data-season]').forEach((btn) => {
      btn.onclick = () => { episodeSeason = Number(btn.dataset.season); renderEpisodesTab(); };
    });

    panelBody.querySelectorAll('[data-ep]').forEach((btn) => {
      const play = () => {
        const item = seriesEpisodes[Number(btn.dataset.ep)];
        closePanel();
        playEpisode(item);
      };
      btn.onclick = play;
      btn.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); }
      };
    });

    panelBody.querySelectorAll('[data-ep-mark]').forEach((mark) => {
      mark.onclick = (e) => {
        e.stopPropagation();
        const item = seriesEpisodes[Number(mark.dataset.epMark)];
        if (!item || !current || !window.NitrateStore) return;
        const next = !episodeWatched(item);
        window.NitrateStore.setEpisodeWatched(current.meta.id, item.season, item.episode, next);
        renderEpisodesTab();
      };
      mark.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); mark.click(); }
      };
    });

    const autoNext = panelBody.querySelector('[data-autonext]');
    if (autoNext) autoNext.onclick = () => {
      const next = settings.autoNext === false;
      settings.autoNext = next;
      if (window.NitrateStore) window.NitrateStore.patchSettings({ autoNext: next });
      autoNext.querySelector('.switch').classList.toggle('on', next);
    };

    const activeEl = panelBody.querySelector('.panel-row.active');
    if (activeEl) activeEl.scrollIntoView({ block: 'center' });
  }

  function setSubtitle(url, name) {
    if (subTrackEl) {
      try { video.removeChild(subTrackEl); } catch {}
      subTrackEl = null;
    }
    activeSubKey = url || '';
    if (current && current.prefs) {
      current.prefs.subtitleLabel = url ? (name || '') : '';
      current.prefs.subtitlesDisabled = !url;
    }
    if (!url) {
      if (subsBox) subsBox.textContent = '';
      setPill($('btn-subs'), 'Субтитры');
      return;
    }
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = name || 'Субтитры';
    track.srclang = /rus|рус/i.test(name || '') ? 'ru' : 'en';
    track.src = url;
    track.default = true;
    track.onload = () => bindCueTrack(track);
    subTrackEl = track;
    video.appendChild(track);
    bindCueTrack(track);
    setPill($('btn-subs'), 'Субтитры: ' + (name || 'вкл'));
  }

  /* ------------------------------------------------------------- episodes */

  function playEpisode(item, startAt = 0) {
    if (!item) return;
    /* Leave a checkpoint before the media is torn down. A switch made while
       the next stream is still loading must not erase the last good position. */
    if (!player.hidden && current && current.episodeObj) saveProgress(true);
    const saved = storedEpisodeProgress(item);
    const savedPosition = Number(saved?.position) || 0;
    const savedDuration = Number(saved?.duration) || 0;
    const nearEnd = savedDuration > 0 && savedPosition >= savedDuration - 15;
    const resumeAt = savedPosition > 0 && !nearEnd
      ? savedPosition
      : (Number.isFinite(startAt) ? startAt : 0);
    current.season = item.season;
    current.episode = item.episode;
    current.episodeObj = item.obj;
    currentIndex = seriesEpisodes.findIndex((x) => Number(x.season) === Number(item.season) && Number(x.episode) === Number(item.episode));
    updateEpisodeUi();
    ensureEpisodeCast();
    fallbackTried = false;
    networkRetries = 0;
    setLoading(true);
    hideError();
    pendingSeek = resumeAt;
    resetMedia();
    applyVolume();
    video.playbackRate = normalizeSpeed(settings.speed || 1);
    attachSource(current.playlist, item.obj, resumeAt).then(() => {
      startSaving();
      notify();
    }).catch((err) => {
      setLoading(false);
      showError(String(err && err.message ? err.message : err));
    });
  }

  function nextEpisode(auto = false) {
    if (currentIndex < 0 || currentIndex >= seriesEpisodes.length - 1) return false;
    playEpisode(seriesEpisodes[currentIndex + 1], 0);
    if (auto) toast('Следующая серия');
    return true;
  }

  function prevEpisode() {
    if (currentIndex <= 0) return false;
    playEpisode(seriesEpisodes[currentIndex - 1], 0);
    return true;
  }

  /* ------------------------------------------------------------- progress */

  function storedEpisodeProgress(item) {
    if (!current || !window.NitrateStore || typeof window.NitrateStore.progressForEpisode !== 'function') return null;
    return window.NitrateStore.progressForEpisode(current.meta.id, item.season, item.episode) || null;
  }

  function progressKey() {
    const id = current?.meta?.id;
    if (!id) return null;
    return id + ':' + (current.season ?? 0) + ':' + (current.episode ?? 0);
  }

  function progressDuration(prev) {
    if (video.duration && Number.isFinite(video.duration) && video.duration > 1) return video.duration;
    const meta = Number(current?.episodeObj?.duration);
    if (Number.isFinite(meta) && meta > 1) return meta;
    const stored = Number(prev && prev.duration);
    return Number.isFinite(stored) && stored > 1 ? stored : 0;
  }

  function saveProgress(force = false) {
    if (!current) return;
    const prev = storedEpisodeProgress({ season: current.season, episode: current.episode });
    const duration = progressDuration(prev);
    if (!duration) return;
    const now = Date.now();
    if (!force && now - lastSave < 4000) return;
    lastSave = now;
    const id = current.meta.id;
    const prefs = current.prefs || {};
    /* Switching while the next stream is still loading leaves no decoded
       media. Keep the last real moment instead of writing a false 0:00. */
    const hasMedia = video.readyState >= 1 && Number.isFinite(video.currentTime);
    const position = hasMedia ? video.currentTime : (Number(prev && prev.position) || 0);
    /* Opening an episode and leaving before it starts must not create a
       phantom "continue watching" entry at 0:00. */
    if (!(position > 0) && !(prev && Number(prev.position) > 0)) return;
    const entry = {
      id,
      title: current.meta.title,
      poster: current.meta.poster,
      year: current.meta.year,
      type: current.meta.type,
      season: current.season,
      episode: current.episode,
      episodeTitle: episodeTitle(current.episodeObj ? { obj: current.episodeObj } : null),
      position,
      duration,
      subtitlesDisabled: hasMedia ? !activeSubKey : (prev ? !!prev.subtitlesDisabled : true),
      audioTitle: currentAudioLabel() || prefs.audioTitle || (prev && prev.audioTitle) || '',
      subtitleLabel: activeSubKey
        ? (prefs.subtitleLabel || (prev && prev.subtitleLabel) || '')
        : ((prev && prev.subtitleLabel) || ''),
      updatedAt: now
    };
    window.NitrateStore.saveProgress(progressKey(), entry);
    /* The open «Серии» tab must not keep showing the current episode as
       unwatched while it is already being watched. */
    if (panelOpen && panelTab === 'episodes' && current) {
      const row = panelBody.querySelector('.panel-row[data-ep="' + currentIndex + '"]');
      if (row) {
        const watchedNow = episodeWatched({ season: current.season, episode: current.episode });
        if (row.classList.contains('watched') !== watchedNow) {
          row.classList.toggle('watched', watchedNow);
          const mark = row.querySelector('.ep-mark');
          if (mark) {
            mark.classList.toggle('on', watchedNow);
            mark.title = watchedNow ? 'Отметить непросмотренной' : 'Отметить просмотренной';
            mark.setAttribute('aria-label', mark.title);
          }
        }
      }
    }
    notify();
  }

  function startSaving() {
    clearInterval(saveTimer);
    saveTimer = setInterval(() => {
      if (!video.paused && !video.ended) saveProgress();
    }, 5000);
  }

  function notify() {
    if (typeof window.NitratePlayer.onUpdate === 'function') window.NitratePlayer.onUpdate();
  }

  /* ------------------------------------------------------------- controls */

  function togglePlay() {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }

  function seekBy(delta) {
    const d = Number(settings.seekStep) || 10;
    video.currentTime = Math.max(0, Math.min(video.duration || 0, video.currentTime + delta * d));
  }

  function updateTimeline() {
    const dur = video.duration || 0;
    const cur = video.currentTime || 0;
    const pct = dur ? (cur / dur) * 100 : 0;
    seekPlayed.style.width = pct + '%';
    seekThumb.style.left = pct + '%';
    timeCurrent.textContent = fmt(cur);
    timeTotal.textContent = dur ? fmt(dur) : '0:00';
    seek.setAttribute('aria-valuenow', String(dur ? Math.round((cur / dur) * 100) : 0));
    seek.setAttribute('aria-valuetext', fmt(cur) + ' из ' + (dur ? fmt(dur) : '0:00'));
    try {
      let end = 0;
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= cur + 0.5 && ranges.end(i) >= cur) end = Math.max(end, ranges.end(i));
      }
      /* The green tail is the downloaded window; it never shrinks behind the
         playhead, because the white fill is drawn on top of it. */
      seekBuffer.style.width = dur && end > cur ? Math.max(pct, (end / dur) * 100) + '%' : pct + '%';
    } catch {}
  }

  let dragging = false;
  function seekFromEvent(e) {
    const rect = seek.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    if (video.duration) video.currentTime = ratio * video.duration;
  }

  /* ---------------------------------------------------------------- events */

  video.addEventListener('timeupdate', updateTimeline);
  video.addEventListener('timeupdate', renderCues);
  video.addEventListener('seeked', renderCues);
  video.addEventListener('emptied', renderCues);
  video.addEventListener('progress', updateTimeline);
  video.addEventListener('durationchange', updateTimeline);
  video.addEventListener('play', () => {
    setIcon($('btn-play'), 'pause');
    revealForMedia();
    showCursor();
    /* Resume the karaoke fill loop after a pause (renderCues bails out early
       when the cue signature has not changed). */
    if (!subRaf && activeSubKey && subsBox && subsBox.querySelector('.sub-word')) {
      subRaf = requestAnimationFrame(subTick);
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  });
  video.addEventListener('pause', () => {
    setIcon($('btn-play'), 'play');
    revealForMedia();
    keepCursor();
    if (!suppressSave) saveProgress(true);
  });
  video.addEventListener('waiting', () => {
    /* A one-frame buffer gap is normal; only show the spinner when the wait
       is long enough to be visible, otherwise it flickers over the picture. */
    clearTimeout(waitingTimer);
    waitingTimer = setTimeout(() => {
      if (video.readyState < 3 && !video.paused) setLoading(true);
    }, 600);
  });
  video.addEventListener('playing', () => { clearTimeout(waitingTimer); clearStallWatchdog(); setLoading(false); });
  video.addEventListener('canplay', () => { clearTimeout(waitingTimer); clearStallWatchdog(); setLoading(false); });
  video.addEventListener('error', () => {
    if (player.hidden) return;
    setLoading(false);
    const err = video.error;
    if (!err || !err.code) return;
    const at = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : pendingSeek;
    if ((err.code === 2 || err.code === 4) && tryNextDomain(at)) return;
    if (!tryFallback(at)) {
      showError('Ошибка видео: код ' + err.code + (err.message ? ' — ' + err.message : ''));
    }
  });
  video.addEventListener('ended', () => {
    saveProgress(true);
    const auto = settings.autoNext !== false;
    if (auto && nextEpisode(true)) return;
    showUi();
  });

  /* Panel buttons re-render their own subtree, so the clicked node may already
     be detached when the event bubbles. Use the dispatch path, not closest(). */
  function isPlayerChrome(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    return path.some((node) => node && node.nodeType === 1 && (
      node.id === 'player-panel' ||
      node.id === 'player-error' ||
      node.classList.contains('player-top') ||
      node.classList.contains('player-bottom')
    ));
  }

  /* Left click only toggles the chrome — it never pauses. Mouse movement is
     deliberately kept out of showUi(): moving the pointer must wake the cursor
     only, never the player menu. A double click must not change the screen
     mode either, so the two clicks that make it up simply toggle the chrome
     twice and leave it as it was; fullscreen stays on the button and F. */
  player.addEventListener('click', (e) => {
    if (isPlayerChrome(e)) return;
    showCursor();
    if (panelOpen) { closePanel(); return; }
    if (player.classList.contains('idle')) showUi();
    else hideUi();
  });

  /* Pointer motion only wakes the cursor. It never brings the bar back, in the
     compact window too: the dock appears on a click and hides on its own. */
  player.addEventListener('mousemove', showCursor);

  /* Keep the bar alive while the pointer rests on it; when it leaves, shorten
     the hide delay without ever revealing chrome that was already hidden. */
  ui.addEventListener('pointerenter', () => {
    chromeHover = true;
    clearTimeout(hideTimer);
  });
  ui.addEventListener('pointerleave', () => {
    chromeHover = false;
    armUiHide(900);
  });
  player.addEventListener('focusin', (e) => {
    if (e.target !== player) showUi();
  });

  $('btn-play').onclick = togglePlay;
  $('btn-back10').onclick = () => seekBy(-1);
  $('btn-fwd10').onclick = () => seekBy(1);
  $('btn-prev').onclick = () => prevEpisode();
  $('btn-next').onclick = () => nextEpisode();
  $('btn-mute').onclick = toggleMute;
  $('volume').oninput = (e) => setVolume(Number(e.target.value));
  $('btn-episodes').onclick = () => openPanel('episodes', 'episodes');
  $('btn-settings').onclick = () => { if (panelOpen) closePanel(); else openPanel(panelTab || 'video', 'settings'); };
  $('btn-pip').onclick = enterPip;
  $('btn-pin').onclick = togglePipTop;
  $('opacity').addEventListener('input', (e) => {
    if (!pipMode || !pipSupported()) return;
    const value = clampOpacity(Number(e.target.value) / 100);
    window.nitrate.pip.opacity(value).catch(() => {});
  });
  $('panel-close').onclick = closePanel;
  $('player-back').onclick = close;
  $('player-retry').onclick = () => {
    hideError();
    if (!current || !current.playlist) return;
    const at = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : pendingSeek;
    fallbackTried = false;
    networkRetries = 0;
    triedDomains = new Set();
    failedHosts = new Set();
    preferredDomain = null;
    lastProbeAt = 0;
    resetMedia();
    setLoading(true);
    applyVolume();
    video.playbackRate = normalizeSpeed(settings.speed || 1);
    attachSource(current.playlist, current.episodeObj, at).then(() => {
      startSaving();
      notify();
    }).catch((e) => {
      setLoading(false);
      showError(String(e && e.message ? e.message : e));
    });
  };
  $('player-close-error').onclick = close;

  const endDrag = (e) => {
    dragging = false;
    try {
      if (e && e.pointerId !== undefined && seek.hasPointerCapture(e.pointerId)) {
        seek.releasePointerCapture(e.pointerId);
      }
    } catch {}
  };
  seek.addEventListener('pointerdown', (e) => { dragging = true; seek.setPointerCapture(e.pointerId); seekFromEvent(e); });
  seek.addEventListener('pointermove', (e) => { if (dragging) seekFromEvent(e); });
  seek.addEventListener('pointerup', endDrag);
  /* A cancelled drag (Esc, focus loss, touch abort) must not leave the bar in
     drag mode: the next hover would scrub the video. */
  seek.addEventListener('pointercancel', endDrag);
  seek.addEventListener('lostpointercapture', () => { dragging = false; });

  /* One fullscreen for the whole app: F and F11 go through the main process,
     which leaves the compact window first. A DOM-only fullscreen on top of a
     window fullscreen used to swallow the first keypress. */
  function toggleWindowFullscreen() {
    if (player.hidden) return;
    const on = document.body.classList.contains('is-fullscreen');
    window.nitrate.win.fullscreen(!on);
  }

  /* An incoming DOM fullscreen (shortcut, devtools) must not stack on the
     compact window. */
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement && pipMode) dropPip();
  });

  /* ------------------------------------------------------ picture in picture */

  /* The compact mode shrinks the one window into a small always-on-top player.
     It is the same <video> and the same hls.js session, so there is no second
     stream, no extra buffering and no drift. The window is resized freely on
     both axes by the OS frame, and the pin button detaches the topmost flag. */

  let pipMode = false;
  let pipTop = false;

  function clampOpacity(value) {
    if (!Number.isFinite(value)) return 1;
    return Math.min(1, Math.max(0.3, Math.round(value * 100) / 100));
  }

  function updateOpacityUi(value) {
    const input = $('opacity');
    if (!input) return;
    input.value = String(Math.round(clampOpacity(value) * 100));
  }

  function pipSupported() {
    return !!(window.nitrate && window.nitrate.pip);
  }

  function updatePipUi() {
    const pipBtn = $('btn-pip');
    const pinBtn = $('btn-pin');
    if (pipBtn) {
      pipBtn.classList.toggle('active', pipMode);
      pipBtn.title = pipMode ? 'Вернуть большое окно' : 'Картинка в картинке — маленькое окно поверх всех';
      pipBtn.setAttribute('aria-label', pipBtn.title);
    }
    if (pinBtn) {
      pinBtn.classList.toggle('active', pipMode && pipTop);
      pinBtn.title = pipTop ? 'Не держать поверх окон' : 'Держать поверх окон';
      pinBtn.setAttribute('aria-label', pinBtn.title);
    }
    document.body.classList.toggle('pip-mode', pipMode);
  }

  async function enterPip() {
    if (player.hidden || !current) return;
    if (!pipSupported()) { toast('Маленькое окно недоступно'); return; }
    if (pipMode) { await exitPip(); return; }
    /* Entering the compact window leaves every fullscreen mode behind. */
    if (document.fullscreenElement) {
      try { await document.exitFullscreen(); } catch {}
    }
    let res = null;
    try { res = await window.nitrate.pip.enter(); } catch {}
    if (!res || !res.active) { toast('Не удалось открыть маленькое окно'); return; }
    pipMode = true;
    pipTop = !!res.alwaysOnTop;
    updateOpacityUi(res.opacity);
    closePanel();
    updatePipUi();
    showUi();
  }

  async function exitPip() {
    if (!pipMode) return;
    pipMode = false;
    let res = null;
    try { res = await window.nitrate.pip.exit(); } catch {}
    pipTop = !!(res && res.alwaysOnTop);
    updatePipUi();
    if (!player.hidden) {
      showUi();
      showCursor();
    }
  }

  async function togglePipTop() {
    if (!pipSupported()) return;
    let actual = false;
    try { actual = await window.nitrate.pip.top(!pipTop); } catch {}
    pipTop = !!actual;
    updatePipUi();
    toast(pipTop ? 'Окно поверх всех программ' : 'Окно больше не поверх всех');
  }

  function dropPip() {
    if (!pipMode) return;
    pipMode = false;
    pipTop = false;
    updatePipUi();
    if (pipSupported()) {
      try { window.nitrate.pip.exit(); } catch {}
    }
  }

  /* The main process leaves the compact mode on its own when F11 goes
     fullscreen; the player only has to drop its compact chrome on the news. */
  if (pipSupported() && window.nitrate.pip.onChange) {
    window.nitrate.pip.onChange((state) => {
      if (!state || state.active || !pipMode) return;
      pipMode = false;
      pipTop = false;
      updatePipUi();
      if (!player.hidden) {
        showUi();
        showCursor();
      }
    });
  }

  function close() {
    saveProgress(true);
    dropPip();
    clearInterval(saveTimer);
    clearTimeout(hideTimer);
    clearTimeout(cursorTimer);
    clearTimeout(toastTimer);
    clearStallWatchdog();
    escArmedAt = 0;
    toastEl.hidden = true;
    closePanel();
    clearTimeout(hideTimer);
    resetMedia();
    player.hidden = true;
    window.dispatchEvent(new Event('nitrate:player-visibility'));
    player.classList.remove('idle');
    player.classList.remove('cursor-hidden');
    chromeHover = false;
    errorBox.hidden = true;
    document.body.style.overflow = '';
    [$('titlebar'), $('app')].forEach((el) => { if (el) el.inert = false; });
    if (lastFocus && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
    lastFocus = null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    current = null;
    seriesEpisodes = [];
    currentIndex = -1;
    pendingSeek = 0;
    fallbackTried = false;
    networkRetries = 0;
    activeUrl = '';
    triedDomains = new Set();
    notify();
    if (typeof window.NitratePlayer.onClose === 'function') window.NitratePlayer.onClose();
  }

  /* Esc never drops straight to the catalog: it closes the panel, then hides
     the controls. A second Esc within a second leaves the player. */
  function handleEscape() {
    if (!errorBox.hidden) { close(); return; }
    if (panelOpen) { closePanel(); escArmedAt = Date.now(); return; }
    const now = Date.now();
    if (escArmedAt && now - escArmedAt < 900) { escArmedAt = 0; close(); return; }
    escArmedAt = now;
    hideUi();
  }

  function isTypingTarget(target) {
    if (!target || target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = String(target.type || 'text').toLowerCase();
      return !['range', 'checkbox', 'radio', 'button', 'color'].includes(type);
    }
    return false;
  }

  document.addEventListener('keydown', (e) => {
    if (player.hidden) return;
    lastKeyAt = Date.now();
    const k = e.key;
    if (k === 'Escape') { e.preventDefault(); handleEscape(); return; }
    const target = e.target;
    if (isTypingTarget(target)) return;
    if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
      /* Space belongs to playback, even when the last click left a control
         focused. Preventing the default stops that button from activating. */
      e.preventDefault();
      e.stopPropagation();
      if (target && target.tagName === 'BUTTON') target.blur();
      togglePlay();
    }
    else if (k === 'ArrowLeft') { e.preventDefault(); seekBy(-1); }
    else if (k === 'ArrowRight') { e.preventDefault(); seekBy(1); }
    else if (k === 'ArrowUp') { e.preventDefault(); setVolume(video.volume + 0.05); }
    else if (k === 'ArrowDown') { e.preventDefault(); setVolume(video.volume - 0.05); }
    else if (k === 'm' || k === 'M') { toggleMute(); }
    else if (k === 'f' || k === 'F') { toggleWindowFullscreen(); }
    else if (k === 'c' || k === 'C') { openPanel('subs', 'key-c'); }
    else if (k === 'n' && e.shiftKey) { nextEpisode(); }
    else if (k === 'p' && e.shiftKey) { prevEpisode(); }
    /* Keys act on playback only. They must never wake the controls: while the
       chrome is hidden it stays hidden until a click or a pointer on it. */
  });

  /* Some browsers activate a focused button on keyup. Keeping the keyup
     default suppressed guarantees Space can never double as a button press. */
  document.addEventListener('keyup', (e) => {
    if (player.hidden || isTypingTarget(e.target)) return;
    if (e.key === ' ' || e.key === 'Spacebar') e.preventDefault();
  });

  /* ----------------------------------------------------------------- init */

  function init() {
    const s = (window.NitrateStore && window.NitrateStore.settings()) || {};
    settings = s;
    applyVolume();
    applyColorGrade();
    applyEqualizer();
    applySubtitleStyle();
    applyVideoFit();
    applyPlayerOpacity();
    video.playbackRate = normalizeSpeed(s.speed || 1);
    setPill($('btn-speed'), fmtSpeed(normalizeSpeed(s.speed || 1)));
    toastEl.hidden = true;
  }

  function flush() {
    if (!player.hidden) saveProgress(true);
  }

  window.addEventListener('pagehide', flush);

  /* The credits list appears at once with its placeholder portrait; the main
     process then sends a cropped, year-matched photo one row at a time. The
     swap happens in place so playback and scrolling are never interrupted. */
  window.addEventListener('nitrate:cast-photo', (event) => {
    const detail = (event && event.detail) || {};
    const key = String(detail.key || '');
    const photo = String(detail.photo || '');
    if (!key || !photo || player.hidden) return;
    const items = castState.phase === 'ready' && Array.isArray(castState.items) ? castState.items : [];
    const item = items.find((entry) => entry && entry.key === key);
    if (item) item.photo = photo;
    let node = null;
    panelBody.querySelectorAll('[data-cast-key]').forEach((el) => {
      if (!node && el.getAttribute('data-cast-key') === key) node = el;
    });
    if (!node) return;
    const host = node.querySelector('.panel-cast-photo');
    if (!host) return;
    let img = host.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.draggable = false;
      img.addEventListener('error', () => img.remove(), { once: true });
      host.appendChild(img);
    }
    if (img.getAttribute('src') !== photo) img.src = photo;
  });

  window.NitratePlayer = {
    open,
    close,
    init,
    flush,
    isOpen: () => !player.hidden,
    setSettings: (s) => {
      settings = s;
      applyColorGrade();
      applyEqualizer();
      applySubtitleStyle();
      applyVideoFit();
      applyPlayerOpacity();
    },
    debug: () => ({
      current: current ? { id: current.meta.id, season: current.season, episode: current.episode } : null,
      video: { paused: video.paused, ct: video.currentTime, dur: video.duration, w: video.videoWidth, h: video.videoHeight, ready: video.readyState, net: video.networkState, err: video.error && video.error.code },
      hls: hls ? { url: hls.url, levels: (hls.levels || []).length, audio: (hls.audioTracks || []).length, media: !!hls.media, lastError: lastHlsError } : null,
      dash: !!dash,
      subtitles: subtitles.length
    }),
    onUpdate: null,
    onClose: null
  };
})();
