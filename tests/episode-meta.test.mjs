/* Catalogue overlays and Rich Presence snapshot rules.
   Pure checks: no renderer, no Electron, no Discord client.
   Run: node tests/episode-meta.test.mjs */

import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const episodeMeta = require(path.join(ROOT, 'src', 'episode-meta.js'));
const presence = require(path.join(ROOT, 'src', 'presence.js'));

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

/* The eight raw episodes exactly as /playlist?id=83906 returns them:
   shuffled titles and a missing name for raw episode 1. */
const RAW_SEASON_2 = [
  [1, '1. Серия'],
  [2, '2. Young Blood'],
  [3, '3. Fallen'],
  [4, '4. Live Free and Die'],
  [5, '5. Panick Attack'],
  [6, '6. Out of the Past'],
  [7, '7. Rule Number One'],
  [8, '8. Game On']
];
const CANONICAL = [
  [1, 'Risky Business'],
  [2, 'Fallen'],
  [3, 'Live Free and Die'],
  [4, 'Young Blood'],
  [5, 'Out of the Past'],
  [6, 'Panic Attack'],
  [7, 'Game On'],
  [8, 'Rule Number One']
];

function dexterPlaylist() {
  return {
    title: 'Декстер: Воскрешение',
    franchise_id: 83906,
    seasons: [{
      season: 2,
      episodes: RAW_SEASON_2.map(([episode, name]) => ({
        episode,
        episode_label: String(episode),
        name,
        title: `Декстер: Воскрешение (2 сезон) - ${episode} серия`,
        duration: 3000 + episode,
        streams: { hls: `${episode}.m3u8` }
      }))
    }]
  };
}

check('Dexter season 2 is shown in canonical order with raw keys intact', () => {
  const source = dexterPlaylist();
  const out = episodeMeta.overlay(source, { id: 83906, origin_name: 'Dexter: Resurrection' });
  const eps = out.seasons[0].episodes;
  assert.deepEqual(
    eps.map((e) => [Number(e.display_episode), e.name, e.episode_label]),
    CANONICAL.map(([n, title]) => [n, title, String(n)])
  );
  /* Raw identity: stream selection and saved progress still address the same video. */
  assert.deepEqual(
    eps.map((e) => [Number(e.episode), Number(e.raw_episode)]),
    [[1, 1], [3, 3], [4, 4], [2, 2], [6, 6], [5, 5], [8, 8], [7, 7]]
  );
  assert.equal(eps.find((e) => Number(e.episode) === 3).id, undefined);
  /* Source playlist and episode objects are untouched. */
  assert.deepEqual(source.seasons[0].episodes.map((e) => e.episode), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(source.seasons[0].episodes[1].name, '2. Young Blood');
});

check('raw progress key maps to canonical display number and title', () => {
  assert.deepEqual(episodeMeta.canonical({ id: '83906' }, 2, 3), { episode: '2', order: 2, title: 'Fallen' });
  assert.deepEqual(episodeMeta.canonical({ id: '83906' }, 2, 2), { episode: '4', order: 4, title: 'Young Blood' });
  assert.deepEqual(episodeMeta.canonical({ id: '83906' }, 2, 1), { episode: '1', order: 1, title: 'Risky Business' });
  assert.equal(episodeMeta.canonical({ id: '83906' }, 1, 1), null, 'other seasons are not rewritten');
  assert.equal(episodeMeta.canonical({ id: '454' }, 6, 12), null);
  assert.deepEqual(
    episodeMeta.progressView({ id: '83906', title: 'Декстер: Воскрешение', season: 2, episode: 5 }),
    { episode: '6', order: 6, title: 'Panic Attack' }
  );
});

check('other titles pass through the overlay untouched', () => {
  const playlist = { title: 'Менталист', seasons: [{ season: 6, episodes: [{ episode: 12, name: '12. The Golden Hammer' }] }] };
  assert.equal(episodeMeta.overlay(playlist, { id: '454' }), playlist);
  assert.equal(episodeMeta.displayOrder({ episode: 4 }), 4);
  assert.equal(episodeMeta.displayNumber({ episode: 4, episode_label: '4' }), '4');
});

check('Rich Presence snapshot is media-style with English title, canonical state and assets', () => {
  const snapshot = presence.buildSnapshot({
    enabled: true,
    meta: { id: '83906', title: 'Декстер: Воскрешение', originName: 'Dexter: Resurrection', type: 3 },
    isEpisode: true,
    season: 2,
    episode: '2',
    episodeTitle: 'Fallen',
    playing: true,
    position: 120,
    duration: 3000,
    rate: 1,
    at: 1_800_000_000_000
  });
  assert.equal(snapshot.type, 3, 'Watching rather than the default Playing/gamepad activity');
  assert.equal(snapshot.details, 'Dexter: Resurrection');
  assert.equal(snapshot.state, 'Season 2 · Episode 2 · Fallen');
  assert.equal(snapshot.assets.large_image, 'dexter_resurrection');
  assert.equal(snapshot.assets.small_image, 'nitrate');
  assert.equal(snapshot.assets.large_text, 'Dexter: Resurrection');
  assert.equal(snapshot.assets.small_text, 'Nitrate');

  const generic = presence.buildSnapshot({
    meta: { id: '454', title: 'Менталист', originName: 'The Mentalist', type: 3 },
    isEpisode: true,
    season: 6,
    episode: '12',
    episodeTitle: 'The Golden Hammer'
  });
  assert.equal(generic.details, 'The Mentalist');
  assert.equal(generic.state, 'Season 6 · Episode 12 · The Golden Hammer');
  assert.equal(generic.assets.large_image, 'nitrate');
  assert.equal(generic.assets.small_image, 'nitrate');

  const film = presence.buildSnapshot({
    meta: { id: '1', title: 'Дюна', type: 1, year: 2021 },
    isEpisode: false,
    typeWord: 'фильм'
  });
  assert.equal(film.details, 'Дюна');
  assert.equal(film.state, 'Фильм · 2021');
  assert.equal(presence.buildSnapshot({ enabled: false, meta: { title: 'X' } }), null);
});

console.log(`\nEpisode meta & presence: ${passed}/${passed} passed`);
