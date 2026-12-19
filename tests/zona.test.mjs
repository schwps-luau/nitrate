/* Zona source client contract checks (main-process module, pure Node).
   Run: node tests/zona.test.mjs */

import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const zona = require(path.join(ROOT, 'zona.js'));

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};
const checkAsync = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

check('login and loadUser payloads match the sync API contract', () => {
  const guid1 = '11111111-2222-4333-8444-555555555555';
  const guid2 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.deepEqual(zona.buildLoginBody('  User@Example.COM ', 'secret', guid1), {
    clientInfo: { locale: 'ru', guid: guid1, appVer: '3.0.82' },
    loginParams: { email: 'user@example.com', password: 'secret' }
  });
  assert.deepEqual(zona.buildLoadUserBody('tok', guid2), {
    clientInfo: { locale: 'ru', guid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', appVer: '3.0.82' },
    accessToken: 'tok'
  });
  assert.equal(zona.normalizeGuid('AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA'), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  assert.equal(zona.normalizeGuid('not-a-uuid'), '');
  assert.match(zona.buildClientInfo('bad').guid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(zona.withParams('https://api.test/', '/search', { query: 'dexter' }),
    'https://api.test/search?params=%7B%22query%22%3A%22dexter%22%7D');
});

check('request parameter builders match serializer field names', () => {
  assert.deepEqual(zona.buildSearchParams('Dexter', 100, -4), {
    query: 'Dexter',
    pageParams: { limit: 50, offset: 0 }
  });
  assert.deepEqual(zona.buildPageParams(30, 60), {
    page: { limit: 30, offset: 60 },
    filter: {}
  });
  assert.deepEqual(zona.buildTitleParams(5626999, 'Lite'), { id: '5626999', occupancy: 'Lite' });
  assert.deepEqual(zona.buildTitleParams(1, 'weird'), { id: '1', occupancy: 'Full' });
  assert.deepEqual(zona.buildEpisodesParams(42), { entityId: '42' });
  assert.equal(zona.cleanEpisodeKey(1, 2), 'S01E02');
  assert.equal(zona.cleanEpisodeKey(0, 2), '');
});

check('getVideoSources payload carries token userInfo and optional episode', () => {
  const params = zona.buildSourcesParams(5626999, 'token-1', { season: 2, episode: 5, trailer: true });
  assert.deepEqual(params, {
    kinopoiskId: 5626999,
    episodeKey: 'S02E05',
    trailer: true,
    userInfo: { accessToken: 'token-1' }
  });
  const anon = zona.buildSourcesParams('5626999', '');
  assert.deepEqual(anon, { kinopoiskId: 5626999 });
});

check('stream URLs encode extractor, key and timestamp', () => {
  const query = zona.buildStreamsQuery({
    extractor: 'filmix720p', key: 'abc', season: 1, episode: 3, clientTime: 1700000000000
  });
  const q = new URLSearchParams(query);
  assert.equal(q.get('extractor'), 'filmix720p');
  assert.equal(q.get('key'), 'abc');
  assert.equal(q.get('season'), '1');
  assert.equal(q.get('episode'), '3');
  assert.equal(q.get('client_time'), '1700000000000');
  const url = zona.buildStreamsUrl('https://vsr01.zonasearch.com/', { extractor: 'kinovibe', key: 'k', clientTime: 5 });
  assert.equal(url, 'https://vsr01.zonasearch.com/getStreams/?extractor=kinovibe&key=k&client_time=5');
  const legacy = zona.buildStreamsUrl('https://vsw01.zonasearch.com', { extractor: 'filmix', key: 'k', clientTime: 6, legacyPath: true });
  assert.ok(legacy.startsWith('https://vsw01.zonasearch.com/?extractor=filmix'));
});

check('image URL templates follow the app folder layout', () => {
  assert.equal(zona.posterUrl(5626999), 'https://imgr1.imgzona.video/images/film/5626/5626999.jpg');
  assert.equal(zona.backdropUrl(1001), 'https://imgr1.imgzona.video/images/backdrop_1920/1/1001.jpg');
  assert.equal(zona.actorImageUrl(42), 'https://imgr1.imgzona.video/images/actor/0/42.jpg');
  assert.equal(zona.posterUrl(''), '');
});

check('catalogue mapping produces Lift-compatible cards and details', () => {
  const entity = {
    _type: 'Serial',
    id: 5626999,
    name: { ru: 'Декстер: Первородный грех', original: 'Dexter: Original Sin' },
    year: 2024,
    quality: 4,
    ratings: { zona: { value: 8.4 }, imdb: { value: 8.1 }, kinopoisk: { value: 7.9 } },
    description: { ru: 'Описание сериала', en: 'Description' },
    minAge: 18,
    runtime: 55,
    releaseDateInt: 1735000000000,
    actors: [{ id: 10, name: { ru: 'Актер', en: 'Actor' } }],
    directors: [{ id: 11, name: { ru: 'Режиссёр', en: 'Director' } }]
  };
  const card = zona.mapCard(entity);
  assert.equal(card.id, '5626999');
  assert.equal(card.name, 'Декстер: Первородный грех');
  assert.equal(card.origin_name, 'Dexter: Original Sin');
  assert.equal(card.poster, 'https://imgr1.imgzona.video/images/film/5626/5626999.jpg');
  assert.equal(card.type, 3);
  assert.equal(card.quality, '4K');
  assert.equal(card.imdb_rating, 8.1);
  assert.equal(card.kp_rating, 7.9);
  const info = zona.mapEntityInfo(entity);
  assert.equal(info.info.description, 'Описание сериала');
  assert.equal(info.info.age, '18');
  assert.equal(info.info.time, '55 мин');
  assert.equal(info.info.premier, '2024-12-24');
  assert.equal(info.people.actors[0].name, 'Актер');
  assert.equal(info.people.actors[0].avatar_url, 'https://imgr1.imgzona.video/images/actor/0/10.jpg');
  assert.equal(info.people.directors[0].name, 'Режиссёр');
});

check('episodes are grouped by season and sorted by number', () => {
  const seasons = zona.mapEpisodes({ data: [
    { title: { original: 'Episode 2' }, num: { season: 1, episode: 2 }, releaseDate: 200 },
    { title: { original: 'Episode 1' }, num: { season: 1, episode: 1 }, releaseDate: 100 },
    { title: { original: 'S2E1' }, num: { season: 2, episode: 1 }, releaseDate: 300 }
  ] });
  assert.equal(seasons.length, 2);
  assert.equal(seasons[0].season, 1);
  assert.deepEqual(seasons[0].episodes.map((e) => e.episode), ['1', '2']);
  assert.equal(seasons[0].episodes[0].name, 'Episode 1');
  assert.deepEqual(seasons[0].episodes[0].__zonaEpisode, { season: 1, episode: 1 });
  assert.equal(seasons[1].season, 2);
  const fallback = zona.fallbackSeasonsFromEntity({ episodes: ['S01E02', 'S01E01'] });
  assert.deepEqual(fallback[0].episodes.map((e) => e.episode), ['1', '2']);
});

check('collection, video sources and stream DTOs map snake_case responses', () => {
  const ui = zona.mapUiCollection({ items: [
    { _type: 'Collection', id: 1000001, name: { original: 'Популярные зарубежные фильмы' }, coverUrl: 'https://x/c.jpg', entityIds: [1, '2'] }
  ] });
  assert.deepEqual(ui[0], {
    id: '1000001',
    name: 'Популярные зарубежные фильмы',
    coverUrl: 'https://x/c.jpg',
    entityIds: ['1', '2']
  });
  const sources = zona.mapVideoSources({ data: [
    { video_source_type_id: 1, video_content_type_id: 1, kinopoisk_id: 5626999, download_link_key: '0', id: 7 }
  ] });
  assert.deepEqual(sources[0], {
    id: '7',
    episodeKey: '',
    downloadLinkKey: '0',
    kinopoiskId: '5626999',
    videoSourceTypeId: '1',
    videoContentTypeId: '1',
    info: null
  });
  const streams = zona.mapStreams([
    { url: 'https://cdn.example/master.m3u8', headers: { Referer: 'https://ref.example', 'User-Agent': 'Zona/3.0.82 (Android)' }, resolution: 1080, translation: 'Дубляж', isTrailer: false },
    { url: 'ftp://bad', resolution: 720 },
    { url: 'https://cdn.example/trailer.mp4', isTrailer: true, resolution: 720 }
  ], 'filmix720p');
  assert.equal(streams.length, 2);
  assert.equal(streams[0].resolution, '1080p');
  assert.equal(streams[0].headers.Referer, 'https://ref.example');
  assert.equal(streams[0].extractor, 'filmix720p');
  assert.equal(streams[1].isTrailer, true);
  assert.deepEqual(zona.normalizeHeaders({ entries: [['X-Test', '1']] }), { 'X-Test': '1' });
});

check('Zona errors are explained in Russian', () => {
  assert.equal(zona.friendlyZonaError({ error: 'badPassword' }, 500), 'Неверный e-mail или пароль Zona');
  assert.equal(zona.friendlyZonaError({ error: 'internalServerError', cause: 'Invalid UUID string: abc' }, 500), 'Сервер Zona: Invalid UUID string: abc');
  assert.equal(zona.friendlyZonaError({ error: 'internalServerError' }, 500), 'Внутренняя ошибка сервера Zona');
  assert.equal(zona.friendlyZonaError({ error: 'emailIsInvalid' }, 500), 'Некорректный e-mail');
  assert.equal(zona.friendlyZonaError({}, 401), 'Требуется вход в Zona');
  assert.equal(zona.normalizeUser({ id: 5, username: 'u', nickname: 'N' }).nickname, 'N');
  assert.equal(zona.displayNameOfUser({ username: 'u' }, 'a@b.c'), 'u');
});

function fakeRes(status, data) {
  return { status, ok: status >= 200 && status < 300, data };
}

await checkAsync('client login stores token and user', async () => {
  const calls = [];
  const client = zona.createZona({
    fetchJson: async (url, opts) => {
      calls.push({ url, opts });
      return fakeRes(200, { accessToken: 'tok-1', user: { id: 5, username: 'user', nickname: 'Vanya' } });
    },
    syncBase: 'https://sync.test'
  });
  const out = await client.login({ email: 'A@B.ru', password: 'pw', guid: 'g' });
  assert.equal(calls[0].url, 'https://sync.test/api/user/login');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.body.loginParams.email, 'a@b.ru');
  assert.equal(out.accessToken, 'tok-1');
  assert.equal(out.user.email, 'a@b.ru');
  assert.equal(out.user.nickname, 'Vanya');
});

await checkAsync('client maps badPassword response to a readable error', async () => {
  const client = zona.createZona({
    fetchJson: async () => fakeRes(500, { error: 'badPassword' })
  });
  await assert.rejects(() => client.login({ email: 'a@b.ru', password: 'bad' }), /Неверный e-mail или пароль Zona/);
});

await checkAsync('content requests fall back across API mirrors', async () => {
  const seen = [];
  const client = zona.createZona({
    bases: ['https://one.test', 'https://two.test'],
    fetchJson: async (url) => {
      seen.push(url);
      if (url.startsWith('https://one.test')) return fakeRes(503, 'unavailable');
      return fakeRes(200, { data: [{ _type: 'Movie', id: 1, name: { ru: 'Фильм' }, year: 2020 }] });
    }
  });
  const res = await client.search({ query: 'Фильм', token: 'tok' });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].name, 'Фильм');
  assert.equal(seen[0].startsWith('https://one.test/search?params='), true);
  assert.equal(seen[1].startsWith('https://two.test/search?params='), true);
});

await checkAsync('default API mirrors exclude Zona update hosts', async () => {
  assert.deepEqual(zona.API_BASES, ['https://apirn1.mzona.net', 'https://apiwn1.mzona.net']);
});

await checkAsync('a 404 on one mirror rotates to the next live mirror', async () => {
  const seen = [];
  const client = zona.createZona({
    bases: ['https://dead.test', 'https://live.test'],
    fetchJson: async (url) => {
      seen.push(url);
      if (url.startsWith('https://dead.test')) return fakeRes(404, '<html>404 Not Found</html>');
      return fakeRes(200, { data: [{ _type: 'Movie', id: 1, name: { ru: 'Фильм' }, year: 2020 }] });
    }
  });
  const res = await client.search({ query: 'Фильм', token: 'tok' });
  assert.equal(res.items.length, 1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].startsWith('https://dead.test/search?params='), true);
  assert.equal(seen[1].startsWith('https://live.test/search?params='), true);
});

await checkAsync('all mirrors failing with 404 surfaces the 404 error', async () => {
  const seen = [];
  const client = zona.createZona({
    bases: ['https://one.test', 'https://two.test'],
    fetchJson: async (url) => {
      seen.push(url);
      return fakeRes(404, '<html>404 Not Found</html>');
    }
  });
  await assert.rejects(() => client.home({ token: 'tok' }), /Сервер Zona ответил ошибкой 404/);
  assert.equal(seen.length, 4);
});

await checkAsync('a full round of 5xx responses is retried before giving up', async () => {
  let calls = 0;
  const client = zona.createZona({
    bases: ['https://one.test', 'https://two.test'],
    fetchJson: async () => {
      calls += 1;
      return calls <= 2 ? fakeRes(503, 'unavailable') : fakeRes(200, { items: [{ id: '1', name: { ru: 'Подборка' }, entityIds: ['7'] }] });
    }
  });
  const res = await client.collection({ token: 'tok' });
  assert.equal(res.items.length, 1);
  assert.equal(calls, 3);
});

await checkAsync('home requests share one in-flight cap', async () => {
  let active = 0;
  let peak = 0;
  let titleCalls = 0;
  const client = zona.createZona({
    bases: ['https://api.test'],
    maxInFlight: 3,
    fetchJson: async (url) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      const params = JSON.parse(decodeURIComponent(new URL(url).searchParams.get('params')));
      if (url.includes('/getUiCollectionPage')) {
        return fakeRes(200, { items: [{ id: 'row1', name: { original: 'Подборка' }, entityIds: ['1', '2', '3', '4', '5'] }] });
      }
      titleCalls += 1;
      return fakeRes(200, { data: [{ _type: 'Movie', id: String(params.id), name: { ru: 'Фильм ' + params.id }, year: 2020 }] });
    }
  });
  const res = await client.home({ token: 'tok', limit: 5 });
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].items.length, 5);
  assert.equal(peak, 3);
  assert.equal(titleCalls, 5);
});

await checkAsync('home reuses cached Lite cards on revisit', async () => {
  let titleCalls = 0;
  const client = zona.createZona({
    bases: ['https://api.test'],
    fetchJson: async (url) => {
      if (url.includes('/getUiCollectionPage')) {
        return fakeRes(200, { items: [{ id: 'row1', name: { original: 'Подборка' }, entityIds: ['7', '8'] }] });
      }
      titleCalls += 1;
      const params = JSON.parse(decodeURIComponent(new URL(url).searchParams.get('params')));
      return fakeRes(200, { data: [{ _type: 'Movie', id: String(params.id), name: { ru: 'Фильм ' + params.id }, year: 2020 }] });
    }
  });
  const first = await client.home({ token: 'tok', limit: 2 });
  const second = await client.home({ token: 'tok', limit: 2 });
  assert.equal(first.rows[0].items.length, 2);
  assert.deepEqual(second.rows[0].items.map((it) => it.id), ['7', '8']);
  assert.equal(titleCalls, 2);
});

await checkAsync('auth errors do not rotate through mirrors', async () => {
  const seen = [];
  const client = zona.createZona({
    bases: ['https://one.test', 'https://two.test'],
    fetchJson: async (url) => {
      seen.push(url);
      return fakeRes(401, { error: 'unauthorized' });
    }
  });
  await assert.rejects(() => client.collection({ token: 'bad' }), /Требуется вход в Zona/);
  assert.equal(seen.length, 1);
});

await checkAsync('resolveStream needs a token, tries extractors and skips trailers', async () => {
  const client = zona.createZona({
    fetchJson: async () => fakeRes(401, { error: 'unauthorized' })
  });
  await assert.rejects(() => client.resolveStream({ id: '1' }), /Войдите в аккаунт Zona/);

  const urls = [];
  const working = zona.createZona({
    bases: ['https://api.test'],
    streamHosts: ['https://stream.test'],
    extractors: ['filmix720p', 'kinovibe'],
    now: () => 1234,
    fetchJson: async (url) => {
      urls.push(url);
      if (url.includes('/getVideoSources')) {
        return fakeRes(200, { data: [{ video_source_type_id: 1, kinopoisk_id: 42, download_link_key: 'key-1' }] });
      }
      if (url.includes('extractor=filmix720p')) return fakeRes(200, []);
      return fakeRes(200, [
        { url: 'https://cdn.test/trailer.m3u8', isTrailer: true, resolution: 720 },
        { url: 'https://cdn.test/main.m3u8', resolution: 1080, translation: 'Дубляж', headers: { Referer: 'https://ref.test' } }
      ]);
    }
  });
  const result = await working.resolveStream({ id: '42', token: 'tok', season: 1, episode: 2 });
  assert.equal(result.url, 'https://cdn.test/main.m3u8');
  assert.equal(result.headers.Referer, 'https://ref.test');
  assert.equal(result.extractor, 'kinovibe');
  assert.equal(result.quality, '1080p');
  assert.ok(urls.some((u) => u.includes('season=1') && u.includes('episode=2')));
  assert.ok(urls.some((u) => u.includes('extractor=filmix720p')) && urls.some((u) => u.includes('extractor=kinovibe')));
});

console.log(`\nzona tests: ${passed} passed`);
