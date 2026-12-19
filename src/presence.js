/* Builds the media-style Discord Rich Presence snapshot. Pure so the English
   title, canonical episode state, Watching activity type and cover assets can
   be checked without a running renderer or Discord client. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NitratePresence = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* Discord ActivityType: 2 = Listening, 3 = Watching. Nitrate is a media
     client, so it asks Discord for Watching instead of the default Playing
     activity (which renders with the gamepad glyph). */
  const ACTIVITY_TYPE = 3;
  const DEXTER_ID = '83906';
  const DEXTER_ORIGIN = 'dexter: resurrection';

  function norm(value) {
    return String(value == null ? '' : value).trim();
  }

  function isDexter(meta) {
    if (!meta || typeof meta !== 'object') return false;
    if (norm(meta.id) === DEXTER_ID || norm(meta.franchise_id) === DEXTER_ID) return true;
    const origin = norm(meta.originName || meta.origin_name || '').toLowerCase().replace(/\s+/g, ' ');
    return origin === DEXTER_ORIGIN;
  }

  function buildSnapshot(input) {
    const opts = input || {};
    if (opts.enabled === false) return null;
    const meta = opts.meta || {};
    const details = norm(meta.originName || meta.origin_name) || norm(meta.title);
    if (!details) return null;

    let state = '';
    if (opts.isEpisode) {
      const label = [
        opts.season != null && norm(opts.season) !== '' ? 'Season ' + norm(opts.season) : '',
        opts.episode != null && norm(opts.episode) !== '' ? 'Episode ' + norm(opts.episode) : ''
      ].filter(Boolean).join(' · ');
      const rawTitle = norm(opts.episodeTitle);
      const cleanTitle = rawTitle && !/сезон|серия|^episode\s+\d+/i.test(rawTitle) ? rawTitle : '';
      state = [label, cleanTitle].filter(Boolean).join(' · ');
    } else {
      const kind = norm(opts.typeWord);
      const year = Number(opts.year ?? meta.year) || 0;
      state = [
        kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : '',
        year ? String(year) : ''
      ].filter(Boolean).join(' · ');
    }

    const dexter = isDexter(meta);
    const position = Number(opts.position);
    const duration = Number(opts.duration);
    const rate = Number(opts.rate);
    const at = Number(opts.at);
    return {
      type: ACTIVITY_TYPE,
      details,
      state,
      playing: opts.playing === true,
      position: Number.isFinite(position) && position > 0 ? position : 0,
      duration: Number.isFinite(duration) && duration > 1 ? duration : 0,
      rate: Number.isFinite(rate) && rate > 0 && rate <= 16 ? rate : 1,
      at: Number.isFinite(at) && at > 0 ? at : Date.now(),
      assets: {
        large_image: dexter ? 'dexter_resurrection' : 'nitrate',
        large_text: details,
        small_image: 'nitrate',
        small_text: 'Nitrate'
      }
    };
  }

  return { ACTIVITY_TYPE, isDexter, buildSnapshot };
});
