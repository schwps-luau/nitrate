'use strict';

/* Renderer-side handle for the Rust core (`rust/core`, built to `core.wasm`).
 *
 * Protocol — one JSON string in, one JSON string out:
 *
 *   nitrate_alloc(len) -> ptr          allocate the request buffer
 *   nitrate_call(ptr, len) -> u64      u64 = (out_ptr << 32) | out_len
 *   nitrate_free(ptr, len)             release either buffer
 *
 * The request is `{ "op": "<name>", "payload": <anything> }`; the answer is
 * `{ "ok": true, "data": <anything> }` or `{ "ok": false, "error": "..." }`.
 * Calls are synchronous on purpose: the ported functions replace plain JS
 * helpers (`normName`, filters, sorting, mappings) that are called from
 * template building and from event handlers, where a promise would leak into
 * every caller. The module is instantiated once at boot, before `app.js`.
 */
(() => {
  const source = typeof window.__NITRATE_CORE_WASM__ === 'string' ? window.__NITRATE_CORE_WASM__ : '';

  function decode(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  if (!source) {
    console.error('core: core-wasm.js is missing — run `npm run build:core`');
    window.nitrateCore = null;
    return;
  }

  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(decode(source)), {});
  } catch (error) {
    console.error('core: could not instantiate core.wasm', error);
    window.nitrateCore = null;
    return;
  }

  const { memory, nitrate_alloc, nitrate_free, nitrate_call, nitrate_abi } = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const abi = typeof nitrate_abi === 'function' ? nitrate_abi() : 0;

  function call(op, payload) {
    const request = encoder.encode(JSON.stringify({ op, payload: payload === undefined ? null : payload }));
    const inPtr = nitrate_alloc(request.length);
    if (!inPtr) throw new Error(`core: out of memory in ${op}`);
    new Uint8Array(memory.buffer, inPtr, request.length).set(request);

    let packed;
    try {
      packed = BigInt(nitrate_call(inPtr, request.length));
    } finally {
      nitrate_free(inPtr, request.length);
    }

    /* u64 = (out_ptr << 32) | out_len — high half is the pointer. */
    const outPtr = Number(packed >> 32n);
    const outLen = Number(packed & 0xffffffffn);
    if (!outPtr || outLen === 0) throw new Error(`core: empty answer from ${op}`);

    let text;
    try {
      text = decoder.decode(new Uint8Array(memory.buffer, outPtr, outLen));
    } finally {
      nitrate_free(outPtr, outLen);
    }

    const answer = JSON.parse(text);
    if (!answer || answer.ok !== true) {
      throw new Error(`core: ${op} failed: ${(answer && answer.error) || 'unknown error'}`);
    }
    return answer.data;
  }

  /* Fail loudly and early: a missing core must not turn into silently wrong UI. */
  function guard(op, fn) {
    return (...args) => {
      try {
        return fn(...args);
      } catch (error) {
        console.error(`core: ${op}`, error);
        throw error;
      }
    };
  }

  window.nitrateCore = {
    abi,
    call,
    /* --- text ------------------------------------------------------------ */
    normName: guard('norm_name', (value) => call('norm_name', String(value == null ? '' : value))),
    personInitials: guard('person_initials', (value) => call('person_initials', String(value == null ? '' : value))),
    /* --- catalogue ------------------------------------------------------- */
    rankCast: (cast) => call('rank_cast', cast),
    resolveMasterpiece: (entry, candidates) => call('resolve_masterpiece', { ...entry, candidates }),
    dedupeById: (items) => call('dedupe_by_id', items),
    masterpieceRow: (item) => call('masterpiece_row', item),
    pickProject: (row, items) => call('pick_project', { row, items }),
    episodeCast: (actors, credits, names, year, limit) =>
      call('episode_cast', { actors, credits, names, year, limit }),
    primaryIds: (ids) => call('primary_ids', ids),
    /* --- formatting ------------------------------------------------------ */
    fmtTime: (seconds) => call('fmt_time', Number(seconds) || 0),
    fmtDuration: (minutes) => call('fmt_duration', Number(minutes) || 0),
    /* `fmtViews` returns '' for a missing count but '0' for a real zero. */
    fmtViews: (n) => (n === undefined || n === null ? '' : call('fmt_views', Number(n))),
    plural: (n, one, few, many) => call('plural', { n, one, few, many }),
    episodeLabel: (season, episode, label) => call('episode_label', { season, episode, label }),
    episodeDisplayName: (raw, label) => call('episode_display_name', { raw, label }),
    episodeTitle: (name, title) => call('episode_title', { name, title }),
    typeWord: (item) => call('type_word', item),
    cardSub: (item) => call('card_sub', item),
    historySub: (item) => call('history_sub', item),
    /* --- store rules ----------------------------------------------------- */
    progressKey: (id, season, episode) => call('progress_key', { id, season, episode }),
    progressPercent: (entry) => call('progress_percent', entry),
    watchedFlag: (flag) => call('watched_flag', { flag }),
    isWatched: (entry, flag) => call('is_watched', { entry, flag }),
    trimProgress: (progress, limit) => call('trim_progress', { progress, limit }),
    pickProgress: (progress, id) => call('pick_progress', { progress, id }),
    saveProgress: (state, key, entry, limit) => call('save_progress', { state, key, entry, limit }),
    setEpisodeWatched: (state, id, season, episode, watched) =>
      call('set_episode_watched', { state, id, season, episode, watched }),
    continueWatching: (state, limit) => call('continue_watching', { state, limit }),
    addHistory: (state, item, nowMs) => call('add_history', { state, item, nowMs }),
    forgetProgress: (state, id, nowMs) => call('forget_progress', { state, id, nowMs }),
    toggleFavorite: (state, item, nowMs) => call('toggle_favorite', { state, item, nowMs }),
    mergeLibrary: (base, incoming) => call('merge_library', { base, incoming }),
    /* --- colour ---------------------------------------------------------- */
    hexToHsl: (hex) => call('hex_to_hsl', String(hex == null ? '' : hex)),
    hslToHex: (h, s, l) => call('hsl_to_hex', { h, s, l }),
    hexToHsv: (hex) => call('hex_to_hsv', String(hex == null ? '' : hex)),
    hsvToHex: (h, s, v) => call('hsv_to_hex', { h, s, v }),
    rgbTriplet: (hex) => call('rgb_triplet', String(hex == null ? '' : hex)),
    rgba: (hex, alpha) => call('rgba', { hex, alpha }),
    tint: (hex, sat) => call('tint', { hex, sat }),
    withAlpha: (hex, sat, alpha) => call('with_alpha', { hex, sat, alpha }),
    themePalette: (hex, depth) => call('theme_palette', { hex, depth }),
    /* --- account --------------------------------------------------------- */
    progressPayload: (entry) => call('progress_payload', { entry }),
    unwrapProgress: (raw) => call('unwrap_progress', { raw }),
    serverProgress: (raw, id, meta) => call('server_progress', { raw, id, meta }),
    chooseProgress: (local, remote, nowMs) => call('choose_progress', { local, remote, nowMs }),
    contentIdOf: (item) => call('content_id_of', { item }),
    idValue: (id) => call('id_value', { id }),
    validEmail: (value) => call('valid_email', String(value == null ? '' : value)),
    looksBroken: (value) => call('looks_broken', String(value == null ? '' : value)),
    friendlyError: (value) => call('friendly_error', String(value == null ? '' : value)),
    errorText: (res) => call('error_text', { res }),
    jwtExpiry: (token) => call('jwt_expiry', String(token == null ? '' : token)),
    metaOf: (id, batch, favorites, progress, history) =>
      call('meta_of', { id, batch, favorites, progress, history }),
    /* --- player rules ---------------------------------------------------- */
    flatten: (seasons) => call('flatten', { seasons }),
    findEpisode: (seasons, season, episode) => call('find_episode', { seasons, season, episode }),
    hostOf: (url) => call('host_of', String(url == null ? '' : url)),
    withHost: (url, host) => call('with_host', { url, host }),
    domainList: (playlist, url) => call('domain_list', { playlist, url }),
    chooseDomain: (hosts, tried, failed, preferred) =>
      call('choose_domain', { hosts, tried, failed, preferred }),
    nextDomain: (hosts, current, tried, failed) => call('next_domain', { hosts, current, tried, failed }),
    streamSource: (streams, kind) => call('stream_source', { streams, kind }),
    speedToPct: (value) => call('speed_to_pct', { value }),
    pctToSpeed: (value) => call('pct_to_speed', { value }),
    fmtSpeed: (value) => call('fmt_speed', { value }),
    normalizeSpeed: (value) => call('normalize_speed', { value }),
    clampScale: (value) => call('clamp_scale', { value }),
    scaleOffset: (value) => call('scale_offset', { value }),
    clampOffset: (value) => call('clamp_offset', { value }),
    fmtOffset: (offset) => call('fmt_offset', { offset }),
    videoFit: (fit, scaleX, scaleY) => call('video_fit', { fit, scaleX, scaleY }),
    eqPoints: (gains) => call('eq_points', { gains }),
    eqCurve: (gains) => call('eq_curve', { gains }),
    subtitleStyle: (settings) => call('subtitle_style', { settings }),
    subtitlePaint: (style, scale) => call('subtitle_paint', { style, scale }),
    /* --- player drawer --------------------------------------------------- */
    panelTabs: (input) => call('panel_tabs', input),
    panelVideoTab: (input) => call('panel_video_tab', input),
    panelAudioTab: (input) => call('panel_audio_tab', input),
    panelSubsTab: (input) => call('panel_subs_tab', input),
    panelCastTab: (input) => call('panel_cast_tab', input),
    panelEpisodesTab: (input) => call('panel_episodes_tab', input),
    colorPreset: (id) => call('color_preset', { id }),
    eqPreset: (id) => call('eq_preset', { id }),
    colorKey: (key) => call('color_key', { key }),
    gradeText: (key, value) => call('grade_text', { key, value }),
    subText: (key, value) => call('sub_text', { key, value }),
    eqText: (value) => call('eq_gain_text', { value }),
    colorPickerSwatches: () => call('color_picker_swatches'),
    /* --- pages ----------------------------------------------------------- */
    icon: (name, cls) => call('icon', { name, class: cls }),
    poster: (url, alt, cls) => call('poster', { url, alt, class: cls }),
    card: (item, opts) => call('card', { item, opts }),
    rowSection: (input) => call('row_section', input),
    ddSelect: (input) => call('dd_select', input),
    skeletonHome: () => call('skeleton_home'),
    skeletonGrid: () => call('skeleton_grid'),
    homePage: (input) => call('home_page', input),
    libraryPage: (input) => call('library_page', input),
    personPage: (input) => call('person_page', input),
    settingsPage: (input) => call('settings_page', input),
    navRows: (settings) => call('nav_rows', { s: settings })
  };
})();
