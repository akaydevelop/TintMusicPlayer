import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../wwwroot/js/artist.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export /gm, '');
function fixture() {
  const prefs = { mainService: 'spotify' };
  const local = { tracks: [{ title: 'Hit', artist: 'A/B' }], albums: [] };
  const service = source => {
    const load = async id => ({
      id, title: 'A/B', songs: [{ title: id === 'wrong' ? 'Other' : 'Hit', source }],
      albums: [{ title: source, source }], singles: [], eps: [], live: [], compilations: [],
      shelves: [{ title: 'Albums', items: [{ source, title: source, href: '#/album/y/123' }] }],
    });
    return {
      settled: async () => {}, instance: () => true, isSignedIn: () => true, isReady: () => true,
      findArtists: async () => ['wrong', 'correct'], findSong: async () => null,
      artist: load, artistProfile: load,
    };
  };
  const spotify = service('spotify');
  const api = runInNewContext(code + '\n({ similarCard, similarProfile, profile })', {
    prefs, local, compareText: (a,b) => String(a).localeCompare(b),
    apple: service('apple'), youtube: service('youtube'), spotify,
  });
  const card = api.similarCard({ title: 'A/B', id: '123', href: '#/artist/a/123' });
  const open = () => api.similarProfile(card.href.split('/').slice(3).map(decodeURIComponent));
  return { prefs, open, spotify, api };
}

test('one cached Apple recommendation follows current settings for songs and releases', async () => {
  const { prefs, open, api } = fixture();
  for (const service of ['spotify', 'youtube', 'apple', 'spotify']) {
    prefs.mainService = service;
    const artist = await open();
    assert.equal(artist.songs[0].source, service);
    assert.equal(artist.songs[0].title, 'Hit');
    assert.equal(artist.sections[0][1][0].source, service);
  }
  assert.equal((await api.profile({ apple: '123' })).songs[0].source, 'apple');
  prefs.mainService = 'pc';
  const pc = await open();
  assert.equal(pc.songs.length, 0);
  assert.equal(pc.local.songs[0].artist, 'A/B');
});

test('YouTube recommendations can open on Spotify', async () => {
  const { api } = fixture();
  const artist = await api.similarProfile(['y', 'channel', 'A/B']);
  assert.equal(artist.songs[0].source, 'spotify');
});

test('a same-name mismatch or disconnected Spotify never silently opens Apple', async () => {
  const { open, spotify } = fixture();
  spotify.findArtists = async () => ['wrong'];
  await assert.rejects(open(), /Couldn't match/);
  spotify.isSignedIn = () => false;
  await assert.rejects(open(), /Connect your main service/);
});
