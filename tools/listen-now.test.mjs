import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const raw = (name) => readFileSync(new URL('../wwwroot/js/' + name + '.js', import.meta.url), 'utf8');
const stripped = (name) => raw(name).replace(/^import .*$/gm, '').replace(/^export \{.*$/gm, '').replace(/^export /gm, '');

const artistEndpoint = (id) => ({
  browseEndpoint: {
    browseId: id,
    browseEndpointContextSupportedConfigs: {
      browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' },
    },
  },
});
const playlistEndpoint = (id) => ({
  browseEndpoint: {
    browseId: id,
    browseEndpointContextSupportedConfigs: {
      browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_PLAYLIST' },
    },
  },
});
const thumbs = (url) => ({ thumbnails: [{ url }] });

function rowSong() {
  return {
    flexColumns: [
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Row Song' }] } } },
      {
        musicResponsiveListItemFlexColumnRenderer: {
          text: {
            runs: [
              { text: 'Row Artist', navigationEndpoint: artistEndpoint('UCrow') },
              { text: ' • ' },
              { text: '3:45' },
            ],
          },
        },
      },
    ],
    playlistItemData: { videoId: 'rowvideo123' },
    thumbnail: { musicThumbnailRenderer: { thumbnail: thumbs('https://i.ytimg.com/vi/rowvideo123/hqdefault.jpg=w60-h60') } },
    badges: [],
  };
}

function shelfAnswer() {
  return {
    contents: [
      {
        musicCarouselShelfRenderer: {
          header: { musicCarouselShelfBasicHeaderRenderer: { title: { runs: [{ text: 'Quick picks' }] } } },
          contents: [
            {
              musicTwoRowItemRenderer: {
                title: { runs: [{ text: 'Video Song' }] },
                subtitle: { runs: [{ text: 'Video Artist' }, { text: ' • ' }, { text: '2:30' }] },
                navigationEndpoint: { watchEndpoint: { videoId: 'watchvideo1' } },
                thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: thumbs('https://i.ytimg.com/vi/watchvideo1/hqdefault.jpg=w60-h60') } },
              },
            },
            {
              musicTwoRowItemRenderer: {
                title: { runs: [{ text: 'Mix Playlist' }] },
                subtitle: { runs: [{ text: 'Playlist' }] },
                navigationEndpoint: playlistEndpoint('VLmix123'),
                thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: thumbs('https://i.ytimg.com/vi/mixart/hqdefault.jpg=w60-h60') } },
              },
            },
          ],
        },
      },
      {
        musicShelfRenderer: {
          title: { runs: [{ text: 'Mixed for you' }] },
          contents: [{ musicResponsiveListItemRenderer: rowSong() }],
        },
      },
    ],
  };
}

test('youtube.home() parses YouTube Music Home shelves with cards, video tiles and song rows', async () => {
  let requested;
  const library = { read: () => ({ items: [], state: 'done', error: null }), refresh() {}, clear() {}, edit() {} };
  const api = runInNewContext(stripped('youtube') + '\n({ home, init })', {
    prefs: { youtube: true, youtubePlayer: 'page' },
    window: { chrome: { webview: {} } },
    bestMatch: () => null,
    sameName: () => false,
    shareLink: async () => {},
    toast: () => {},
    englishTitle: async () => null,
    libraryShelf: () => library,
    get: async () => ({ signedIn: true, tool: 'yt-dlp', expired: false, premium: true }),
    post: async (url, body) => {
      if (url === '/api/youtube/call') {
        requested = body;
        return shelfAnswer();
      }
      return { ok: true };
    },
    console, URL, Math, Date, JSON, Promise, setTimeout, clearTimeout,
  });
  await api.init();
  const shelves = await api.home();
  assert.equal(requested.endpoint, 'browse');
  assert.equal(requested.body.browseId, 'FEmusic_home');
  assert.equal(shelves.length, 2);
  assert.equal(shelves[0].title, 'Quick picks');
  const [video, playlist] = shelves[0].items;
  assert.equal(video.source, 'youtube');
  assert.equal(video.youtubeId, 'watchvideo1');
  assert.equal(video.title, 'Video Song');
  assert.equal(video.artist, 'Video Artist');
  assert.equal(video.duration, 150);
  assert.equal(playlist.href, '#/playlist/y/VLmix123');
  assert.equal(playlist.title, 'Mix Playlist');
  assert.equal(shelves[1].title, 'Mixed for you');
  assert.equal(shelves[1].items[0].youtubeId, 'rowvideo123');
  assert.equal(shelves[1].items[0].artist, 'Row Artist');
});

test('spotify.home() builds shelves from the readable Spotify library and skips unplayable tracks', () => {
  const code = raw('spotify');
  const start = code.indexOf('export function home()');
  const end = code.indexOf('// ---- syncing likes', start);
  const home = runInNewContext(
    code.slice(start, end).replace(/^export /, '') + '\nhome',
    {
      isSignedIn: () => true,
      libraryPlaylists: () => ({ items: [{ title: 'P1', href: '#/playlist/s/1' }] }),
      libraryAlbums: () => ({ items: [{ title: 'A1', href: '#/album/s/1' }] }),
      librarySongs: () => ({ items: [{ title: 'S1', source: 'spotify', playable: true }, { title: 'Bad', source: 'spotify', playable: false }] }),
    },
  );
  const shelves = home();
  assert.deepEqual(Array.from(shelves, (s) => s.title), ['Your playlists', 'Saved albums', 'From your Liked songs']);
  assert.deepEqual(Array.from(shelves[2].items, (t) => t.title), ['S1']);
});

test('Listen now follows mainService, falls back by signed-in service, and cleans shelves', () => {
  const src = raw('views');
  const start = src.indexOf('const LISTEN_SOURCE = {');
  const end = src.indexOf('function listenPrompt(', start);
  const snippet = src.slice(start, end) + '\n({ LISTEN_SOURCE, cleanListenShelves, listenMain, pcHomeShelves })';
  const ctx = {
    prefs: { mainService: 'youtube' },
    apple: { isSignedIn: () => false },
    youtube: { isSignedIn: () => false },
    spotify: { isSignedIn: () => false },
    local: { albums: [{ title: 'Old', added: 1 }, { title: 'New', added: 3 }], tracks: [], scanning: false },
    collection: { customPlaylists: () => [{ title: 'Saved', href: '#/playlist/t/x' }] },
    compareText: (a, b) => String(a).localeCompare(String(b)),
  };
  const api = runInNewContext(snippet, ctx);
  assert.equal(api.listenMain(), 'youtube');
  ctx.prefs.mainService = '';
  assert.equal(api.listenMain(), 'pc');
  ctx.apple.isSignedIn = () => true;
  assert.equal(api.listenMain(), 'apple');

  const cleaned = api.cleanListenShelves([
    { title: '  Good  ', items: [{ title: 'A' }, { title: '' }, null] },
    { title: '', items: [{ title: 'Drop shelf' }] },
    { title: 'Empty', items: [] },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].title, 'Good');
  assert.equal(cleaned[0].items.length, 1);

  const shelves = api.pcHomeShelves();
  assert.deepEqual(Array.from(shelves, (s) => s.title), ['Recently added to this PC', 'Albums on this PC', 'Saved in Tint']);
  assert.equal(shelves[0].items[0].title, 'New');
});

test('Listen now tab visibility follows main service configuration', () => {
  const src = raw('main');
  const start = src.indexOf('function drawAppleTabs()');
  const end = src.indexOf('\n}', start) + 2;
  const tab = { hidden: true };
  const ctx = {
    prefs: { prefs: { mainService: 'youtube', youtube: true, spotify: { enabled: false } } },
    apple: { isSignedIn: () => false, getStatus: () => 'off' },
    youtube: { isSignedIn: () => false },
    spotify: { isSignedIn: () => false },
    $: () => tab,
    moveInk: () => {},
  };
  const fn = runInNewContext(src.slice(start, end) + '\ndrawAppleTabs', ctx);
  fn();
  assert.equal(tab.hidden, false, 'YouTube main shows Listen now even before sign-in');
  ctx.prefs.prefs.mainService = 'apple';
  fn();
  assert.equal(tab.hidden, true, 'Apple main hides Listen now until Apple Music is set up');
  ctx.apple.getStatus = () => 'ready';
  fn();
  assert.equal(tab.hidden, false);
  ctx.prefs.prefs.mainService = 'spotify';
  ctx.prefs.prefs.spotify.enabled = true;
  fn();
  assert.equal(tab.hidden, false);
  ctx.prefs.prefs.mainService = 'pc';
  fn();
  assert.equal(tab.hidden, false);
});
