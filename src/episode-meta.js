/* Deterministic episode metadata overlays for catalogue rows the upstream
   API lists out of order or without an episode name. The raw `episode` value
   stays untouched: it is the key for streams, progress and watched marks.
   Only display fields (`display_episode`, `episode_label`, `name`) and the
   card order are rewritten, so existing saved progress keeps pointing at the
   same video object. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NitrateEpisodeMeta = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* Canonical order from the show's official season 2 episode list. The API
     ships raw episodes 2/3/4 and 5/6/7/8 in a shuffled order and misses the
     title for raw episode 1. */
  const SHOWS = {
    '83906': {
      originName: 'Dexter: Resurrection',
      seasons: {
        '2': {
          '1': { episode: 1, title: 'Risky Business' },
          '2': { episode: 4, title: 'Young Blood' },
          '3': { episode: 2, title: 'Fallen' },
          '4': { episode: 3, title: 'Live Free and Die' },
          '5': { episode: 6, title: 'Panic Attack' },
          '6': { episode: 5, title: 'Out of the Past' },
          '7': { episode: 8, title: 'Rule Number One' },
          '8': { episode: 7, title: 'Game On' },
          '9': { episode: 9, title: 'Credit Where Credit Is Due' },
          '10': { episode: 10, title: 'Now You See Me' }
        }
      }
    }
  };

  const BY_ORIGIN = {};
  for (const [id, show] of Object.entries(SHOWS)) BY_ORIGIN[normName(show.originName)] = id;

  function normId(value) {
    return value == null ? '' : String(value).trim();
  }

  function normName(value) {
    return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function textOf(ref, keys) {
    if (!ref || typeof ref !== 'object') return '';
    for (const key of keys) {
      const value = ref[key];
      if (value != null && String(value).trim()) return String(value).trim();
    }
    return '';
  }

  function showKey(ref) {
    if (!ref || typeof ref !== 'object') return '';
    for (const key of [textOf(ref, ['franchise_id', 'franchiseId']), textOf(ref, ['id'])]) {
      if (key && SHOWS[key]) return key;
    }
    const origin = BY_ORIGIN[normName(textOf(ref, ['originName', 'origin_name', 'title']))];
    return origin || '';
  }

  function rowFor(show, season, episode) {
    const spec = SHOWS[show];
    const seasonMap = spec && spec.seasons[String(season)];
    return (seasonMap && seasonMap[String(episode)]) || null;
  }

  /* Canonical display identity for one raw episode, or null when the title
     is not overlaid. */
  function canonical(ref, season, episode) {
    const show = showKey(ref);
    if (!show) return null;
    const row = rowFor(show, season, episode);
    if (!row) return null;
    return { episode: String(row.episode), order: row.episode, title: row.title };
  }

  function displayNumber(ep) {
    if (!ep) return '';
    if (ep.display_episode != null && ep.display_episode !== '') return String(ep.display_episode);
    if (ep.episode_label != null && ep.episode_label !== '') return String(ep.episode_label);
    return ep.episode == null ? '' : String(ep.episode);
  }

  function displayOrder(ep) {
    if (!ep) return 0;
    const value = ep.display_order != null ? ep.display_order : displayNumber(ep);
    const order = Number(value);
    return Number.isFinite(order) ? order : 0;
  }

  /* Clone the playlist with canonical display labels/names and order. Other
     titles pass through unchanged and without a copy. */
  function overlay(playlist, ref) {
    if (!playlist || typeof playlist !== 'object' || !Array.isArray(playlist.seasons)) return playlist;
    const show = showKey(playlist) || showKey(ref);
    if (!show) return playlist;
    const spec = SHOWS[show];
    const seasons = playlist.seasons.map((season) => {
      const seasonMap = season && spec.seasons[String(season.season)];
      if (!seasonMap || !Array.isArray(season.episodes)) return season;
      const episodes = season.episodes.map((ep) => {
        const row = ep && seasonMap[String(ep.episode)];
        if (!row) return ep;
        return {
          ...ep,
          raw_episode: ep.raw_episode != null ? ep.raw_episode : ep.episode,
          display_episode: String(row.episode),
          display_order: row.episode,
          episode_label: String(row.episode),
          name: row.title
        };
      }).sort((a, b) => displayOrder(a) - displayOrder(b) || Number(a.episode) - Number(b.episode));
      return { ...season, episodes };
    });
    return { ...playlist, seasons };
  }

  /* Display fields for a saved progress entry, keyed by its raw episode. */
  function progressView(entry) {
    if (!entry || typeof entry !== 'object') return null;
    return canonical({ franchise_id: entry.franchise_id, id: entry.id, title: entry.title }, entry.season, entry.episode);
  }

  return { SHOWS, canonical, overlay, displayNumber, displayOrder, progressView, showKey };
});
