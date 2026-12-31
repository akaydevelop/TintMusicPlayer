import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../wwwroot/js/artist.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export /gm, '');

function makeFixture({ mainService = 'spotify', localTracks, localAlbums, services = {} } = {}) {
  const prefs = { mainService };
  const local = {
    tracks: localTracks ?? [{ title: 'Hit', artist: 'A/B' }],
    albums: localAlbums ?? [],
  };
  const calls = { apple: [], youtube: [], spotify: [] };
  const makeService = (source) => {
    const cfg = { ready: true, fail: false, candidates: ['wrong', 'correct'], ...(services[source] || {}) };
    const record = (what, id) => calls[source].push([what, id]);
    const load = async (id) => {
      record('load', id);
      if (cfg.fail) throw new Error(`${source} down`);
      const template = {
        id,
        title: 'A/B',
        source,
        songs: [{ title: id === 'wrong' ? 'Other' : 'Hit', source }],
        albums: [{ title: `${source} album`, source }],
        singles: [{ title: `${source} single`, source }],
        eps: [], live: [], compilations: [],
        shelves: [
          { title: 'Albums', items: [{ title: `${source} shelf`, source, href: `#/album/${source}/1` }] },
          {
            title: 'Fans might like',
            items: [{
              title: `Similar ${source}`, id: `${source}-sim`, source,
              href: `#/artist/${source === 'youtube' ? 'y' : source === 'spotify' ? 's' : 'a'}/${source}-sim`,
            }],
          },
        ],
        similar: [{ id: 'apple-sim', title: 'Similar apple', source: 'apple', href: '#/artist/a/apple-sim' }],
        genres: [`${source} genre`],
      };
      if (id === 'wrong') {
        return { ...template, songs: [{ title: 'Other', source }], albums: [], singles: [], shelves: [], similar: [] };
      }
      return template;
    };
    return {
      _cfg: cfg,
      settled: async () => {},
      instance: () => cfg.ready,
      isSignedIn: () => cfg.ready,
      isReady: () => cfg.ready,
      findArtists: async (name) => { record('findArtists', name); return cfg.candidates; },
      findSong: async () => null,
      artist: load,
      artistProfile: load,
    };
  };
  const impl = { apple: makeService('apple'), youtube: makeService('youtube'), spotify: makeService('spotify') };
  const api = runInNewContext(code + '\n({ similarCard, similarProfile, profile })', {
    prefs, local, compareText: (a, b) => String(a).localeCompare(b),
    apple: impl.apple, youtube: impl.youtube, spotify: impl.spotify,
  });
  return { prefs, local, api, calls, services: impl };
}

function assertNoApple(artist) {
  assert.ok(!artist.from?.apple, 'from.apple must not be set');
  for (const song of artist.songs || []) assert.notEqual(song.source, 'apple');
  for (const [, items] of artist.sections || []) {
    for (const item of items) assert.notEqual(item.source, 'apple');
  }
  for (const item of artist.similar || []) {
    assert.notEqual(item.source, 'apple');
    assert.ok(!String(item.href || '').startsWith('#/artist/a/'), `Apple similar link: ${item.href}`);
    assert.ok(!/apple/i.test(item.title || ''), `Apple similar title: ${item.title}`);
  }
}

const routeRefs = {
  a: { apple: 'route-a' },
  y: { youtube: 'route-y' },
  s: { spotify: 'route-s' },
  l: { name: 'A/B' },
};

for (const main of ['apple', 'youtube', 'spotify', 'pc']) {
  test(`direct artist routes a/y/s/l honor main=${main}`, async () => {
    for (const [kind, baseRef] of Object.entries(routeRefs)) {
      const fx = makeFixture({ mainService: main });
      const artist = await fx.api.profile({ ...baseRef, main: fx.prefs.mainService });
      if (main === 'pc') {
        assert.equal(artist.songs.length, 0, `${kind}: pc shows no streaming songs`);
        assert.equal(artist.local.songs.length, 1, `${kind}: pc keeps local match`);
        assert.equal(artist.local.songs[0].artist, 'A/B');
        assert.ok(artist.similar.every((s) => s.source === 'youtube'), `${kind}: pc similar from YouTube`);
        assert.equal(artist.note, 'Similar artists from YouTube Music.');
        assertNoApple(artist);
      } else {
        assert.equal(artist.songs[0]?.source, main, `${kind}: songs come from main`);
        assert.equal(artist.sections[0]?.[1]?.[0]?.source, main, `${kind}: sections come from main`);
        assert.ok(artist.from[main], `${kind}: from marks main`);
        if (main === 'apple') {
          assert.ok(artist.similar.every((s) => s.source === 'apple' && s.href.startsWith('#/artist/a/')));
        } else if (main === 'youtube') {
          assert.ok(artist.similar.every((s) => s.source === 'youtube'));
        } else {
          assert.ok(artist.similar.every((s) => s.source === 'youtube'), `${kind}: spotify similar from YouTube`);
          assert.equal(artist.note, 'Similar artists from YouTube Music.');
        }
        if (main !== 'apple') assertNoApple(artist);
      }
    }
  });
}

test('cached recommendation follows current main service and never silently uses Apple', async () => {
  const fx = makeFixture({ mainService: 'spotify' });
  const card = fx.api.similarCard({ id: '123', title: 'A/B', href: '#/artist/a/123' });
  const open = () => fx.api.similarProfile(card.href.split('/').slice(3).map(decodeURIComponent));
  for (const service of ['spotify', 'youtube', 'apple', 'spotify']) {
    fx.prefs.mainService = service;
    const artist = await open();
    assert.equal(artist.songs[0].source, service);
    assert.equal(artist.songs[0].title, 'Hit');
    assert.equal(artist.sections[0][1][0].source, service);
    if (service !== 'apple') assertNoApple(artist);
  }
  fx.prefs.mainService = 'pc';
  const pc = await open();
  assert.equal(pc.songs.length, 0);
  assert.equal(pc.local.songs[0].artist, 'A/B');
  assertNoApple(pc);

  // Without an explicit ref.main, profile follows prefs.mainService instead of fixed Apple.
  fx.prefs.mainService = 'spotify';
  const implicit = await fx.api.profile({ apple: '123' });
  assert.equal(implicit.songs[0].source, 'spotify');
  assertNoApple(implicit);
});

test('YouTube recommendations can open on Spotify', async () => {
  const { api } = makeFixture();
  const artist = await api.similarProfile(['y', 'channel', 'A/B']);
  assert.equal(artist.songs[0].source, 'spotify');
});

test('a same-name mismatch or disconnected main service falls back to YouTube, never Apple', async () => {
  const mismatch = makeFixture({ mainService: 'spotify' });
  mismatch.services.spotify._cfg.candidates = ['wrong'];
  const viaMismatch = await mismatch.api.similarProfile(['y', 'channel', 'A/B']);
  assert.equal(viaMismatch.fallback, 'youtube');
  assert.equal(viaMismatch.songs[0].source, 'youtube');
  assert.match(viaMismatch.note, /Spotify/);
  assert.match(viaMismatch.note, /YouTube Music/);
  assertNoApple(viaMismatch);

  const off = makeFixture({ mainService: 'spotify' });
  off.services.spotify._cfg.ready = false;
  const viaOff = await off.api.profile({ name: 'A/B', main: 'spotify' });
  assert.equal(viaOff.fallback, 'youtube');
  assert.equal(viaOff.unavailable, false);
  assert.equal(viaOff.songs[0].source, 'youtube');
  assert.equal(viaOff.sections[0][1][0].source, 'youtube');
  assert.equal(viaOff.from.youtube, true);
  assert.match(viaOff.note, /Not available on Spotify/);
  assert.equal(off.calls.apple.length, 0);
  assertNoApple(viaOff);

  const bothOff = makeFixture({ mainService: 'spotify' });
  bothOff.services.spotify._cfg.ready = false;
  bothOff.services.youtube._cfg.ready = false;
  const none = await bothOff.api.profile({ name: 'A/B', main: 'spotify' });
  assert.equal(none.unavailable, true);
  assert.equal(none.fallback, null);
  assert.equal(none.songs.length, 0);
  assert.equal(none.sections.length, 0);
  assert.equal(none.similar.length, 0);
  assert.match(none.note, /Spotify/);
  assert.match(none.note, /YouTube Music/);
  assert.equal(bothOff.calls.apple.length, 0);
  assertNoApple(none);
});

test('main apple falls back to YouTube when Apple is off or fails', async () => {
  for (const mutate of [
    (fx) => { fx.services.apple._cfg.ready = false; },
    (fx) => { fx.services.apple._cfg.fail = true; },
  ]) {
    const fx = makeFixture({ mainService: 'apple' });
    mutate(fx);
    const artist = await fx.api.profile({ youtube: 'yt-anchor', main: 'apple' });
    assert.equal(artist.fallback, 'youtube');
    assert.equal(artist.unavailable, false);
    assert.equal(artist.songs[0].source, 'youtube');
    assert.equal(artist.sections[0][1][0].source, 'youtube');
    assert.ok(artist.similar.every((s) => s.source === 'youtube'));
    assert.equal(artist.from.youtube, true);
    assert.match(artist.note, /Apple Music/);
    assert.match(artist.note, /YouTube Music/);
    assertNoApple(artist);
  }
});

test('main youtube failure reports unavailable and never uses Apple', async () => {
  const failing = makeFixture({ mainService: 'youtube' });
  failing.services.youtube._cfg.fail = true;
  const failed = await failing.api.profile({ youtube: 'yt1', main: 'youtube' });
  assert.equal(failed.unavailable, true);
  assert.equal(failed.fallback, null);
  assert.equal(failed.songs.length, 0);
  assert.equal(failed.sections.length, 0);
  assert.equal(failed.similar.length, 0);
  assert.match(failed.note, /YouTube Music/);
  assert.equal(failing.calls.apple.length, 0);
  assertNoApple(failed);

  const off = makeFixture({ mainService: 'youtube' });
  off.services.youtube._cfg.ready = false;
  const unavailable = await off.api.profile({ youtube: 'yt1', main: 'youtube' });
  assert.equal(unavailable.unavailable, true);
  assert.match(unavailable.note, /YouTube Music is off/);
  assert.equal(off.calls.apple.length, 0);
  assertNoApple(unavailable);
});

test('main pc without a local artist falls back to YouTube and labels absence', async () => {
  const fx = makeFixture({ mainService: 'pc', localTracks: [], localAlbums: [] });
  fx.services.youtube._cfg.candidates = ['correct'];
  const fallback = await fx.api.profile({ name: 'A/B', main: 'pc' });
  assert.equal(fallback.fallback, 'youtube');
  assert.equal(fallback.unavailable, false);
  assert.equal(fallback.local.songs.length, 0);
  assert.equal(fallback.local.albums.length, 0);
  assert.equal(fallback.songs[0].source, 'youtube');
  assert.equal(fallback.sections[0][1][0].source, 'youtube');
  assert.ok(fallback.similar.every((s) => s.source === 'youtube'));
  assert.equal(fallback.from.youtube, true);
  assert.match(fallback.note, /on this PC/);
  assert.match(fallback.note, /YouTube Music/);
  assertNoApple(fallback);

  const off = makeFixture({ mainService: 'pc', localTracks: [], localAlbums: [] });
  off.services.youtube._cfg.ready = false;
  const none = await off.api.profile({ name: 'A/B', main: 'pc' });
  assert.equal(none.unavailable, true);
  assert.equal(none.fallback, null);
  assert.equal(none.songs.length, 0);
  assert.match(none.note, /YouTube Music/);
  assert.equal(off.calls.apple.length, 0);
  assertNoApple(none);
});

test('main pc with a local artist keeps the local page and only gets similar from YouTube', async () => {
  const fx = makeFixture({ mainService: 'pc' });
  const artist = await fx.api.similarProfile(['y', 'yt123', 'A/B']);
  assert.equal(artist.songs.length, 0);
  assert.equal(artist.local.songs.length, 1);
  assert.equal(artist.local.songs[0].artist, 'A/B');
  assert.ok(artist.similar.every((s) => s.source === 'youtube'));
  assert.equal(artist.note, 'Similar artists from YouTube Music.');
  assertNoApple(artist);
});

test('similarCard preserves y/s/a/l sources in links', () => {
  const { api } = makeFixture();
  for (const [href, source] of [
    ['#/artist/y/123', 'y'], ['#/artist/s/abc', 's'], ['#/artist/a/999', 'a'], ['#/artist/l/Name%20X', 'l'],
  ]) {
    const card = api.similarCard({ id: 'id1', title: 'A/B', href });
    assert.ok(card.href.startsWith(`#/artist/similar/${source}/`), `${href} -> ${card.href}`);
  }
});

test('similarProfile uses the matching anchor for y/s/a/l', async () => {
  const y = makeFixture({ mainService: 'youtube' });
  const fromY = await y.api.similarProfile(['y', 'yt-id', 'A/B']);
  assert.ok(y.calls.youtube.some(([what, id]) => what === 'load' && id === 'yt-id'));
  assert.equal(fromY.songs[0].source, 'youtube');

  const s = makeFixture({ mainService: 'spotify' });
  const fromS = await s.api.similarProfile(['s', 'sp-id', 'A/B']);
  assert.ok(s.calls.spotify.some(([what, id]) => what === 'load' && id === 'sp-id'));
  assert.equal(fromS.songs[0].source, 'spotify');

  const a = makeFixture({ mainService: 'apple' });
  const fromA = await a.api.similarProfile(['a', 'ap-id', 'A/B']);
  assert.ok(a.calls.apple.some(([what, id]) => what === 'load' && id === 'ap-id'));
  assert.equal(fromA.songs[0].source, 'apple');

  const l = makeFixture({ mainService: 'pc' });
  const fromL = await l.api.similarProfile(['l', 'A%2FB', 'A/B']);
  assert.equal(fromL.local.songs.length, 1);
  assert.equal(fromL.local.songs[0].artist, 'A/B');
  assert.equal(fromL.songs.length, 0);
  assert.equal(l.calls.apple.length, 0);
});

test('cached Apple similar recommendation under Spotify uses YouTube fallback and never Apple', async () => {
  const fx = makeFixture({ mainService: 'spotify' });
  fx.services.spotify._cfg.candidates = ['wrong'];
  const card = fx.api.similarCard({ id: '123', title: 'A/B', href: '#/artist/a/123' });
  const params = card.href.split('/').slice(3).map(decodeURIComponent);
  assert.equal(params[0], 'a');
  const artist = await fx.api.similarProfile(params);
  assert.equal(artist.fallback, 'youtube');
  assert.equal(artist.songs[0].source, 'youtube');
  assert.match(artist.note, /Spotify/);
  assert.match(artist.note, /YouTube Music/);
  assertNoApple(artist);
});

test('main spotify ignores connected Apple for enrichment', async () => {
  const fx = makeFixture({ mainService: 'spotify' });
  const artist = await fx.api.profile({ name: 'A/B', main: 'spotify' });
  assert.equal(artist.songs[0].source, 'spotify');
  assert.equal(artist.similar[0].source, 'youtube');
  assert.equal(fx.calls.apple.length, 0);
  assertNoApple(artist);
});

test('views.js passes mainService to direct artist routes and renders the status note', () => {
  const views = readFileSync(new URL('../wwwroot/js/views.js', import.meta.url), 'utf8');
  assert.match(views, /const main = prefs\.mainService \|\| undefined;/);
  assert.match(views, /apple: params\[0\], main/);
  assert.match(views, /youtube: params\[0\], main/);
  assert.match(views, /spotify: params\[0\], main/);
  assert.match(views, /name: params\[0\], main/);
  assert.match(views, /artist\.note/);
});
