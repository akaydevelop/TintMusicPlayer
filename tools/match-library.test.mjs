import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';

const source = name => readFileSync(new URL('../wwwroot/js/' + name + '.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export \{.*$/gm, '').replace(/^export /gm, '');
const noop = () => {};

test('stale library stays visible during a single refresh and survives failure', async () => {
  let requests = 0, finish;
  const pagecache = { read: async () => ({ items: ['old'], savedAt: 1 }), keep: noop };
  const shelf = runInNewContext(source('library-shelf') + '\nlibraryShelf', { pagecache })('spotify', 'playlists', {
    signedIn: () => true, changed: noop, fetchAll: async add => {
      requests++;
      add(['new']);
      await new Promise(resolve => { finish = resolve; });
      if (requests === 1) throw new Error('offline');
    },
  });
  shelf.read();
  await flush();
  assert.equal(shelf.read().items[0], 'old');
  assert.equal(requests, 1);
  finish();
  await flush();
  assert.equal(shelf.read().items[0], 'old');
  shelf.refresh();
  finish();
  await flush();
  assert.equal(shelf.read().items[0], 'new');
  assert.equal(requests, 2);
});

test('Spotify playlist link uses available public songs on 403 and reports inaccessible Match', async () => {
  const code = source('spotify');
  const start = code.indexOf('async function playlist(id)');
  const playlist = runInNewContext(code.slice(start, code.indexOf('async function artist(id)', start)) + '\nplaylist', {
    api: async () => { throw Object.assign(new Error(), { status: 403 }); },
    isSignedIn: () => true, pickArt: noop,
    lookUp: async ({ id }) => id === 'closed' ? null : { title: 'Blend', songs: [{ title: 'Song', spotifyId: 'native' }] },
  });
  const result = await playlist('accessible');
  assert.equal(result.title, 'Blend');
  assert.equal(result.tracks[0].spotifyId, 'native');
  await assert.rejects(playlist('closed'), /Spotify didn't share/);
});

function listener(me, mainService) {
  const sent = [];
  const service = source => ({ isSignedIn: () => true, isReady: () => true, getStatus: () => ({ user: me }),
    findSong: async t => ({ ...t, source, id: source + t.title }) });
  const api = runInNewContext(source('together') + `
    room = transport;
    session.role = role;
    hostId = 'h';
    session.people = role === 'host' ? [{ id: 'g', name: 'guest' }] : [{ id: 'host', host: true, name: 'host' }];
    ({ sharePicks, receivePicks, matchStatus, makeMatch, mixPicks, reset })`, {
    performance, structuredClone, clearInterval, role: me === 'h' ? 'host' : 'guest',
    transport: { me, send: async msg => sent.push(msg), close: noop },
    prefs: { mainService }, spotify: service('spotify'), apple: service('apple'), youtube: service('youtube'),
    document: { body: { classList: { remove: noop } } },
  });
  return { ...api, sent };
}

test('two listeners opt in, get the same order on different services and clear picks on exit', async () => {
  const a = listener('h', 'spotify'), b = listener('g', 'youtube');
  const song = (title, artist) => ({ title, artist, source: 'local', id: 'private-path', fileId: 'private-file', art: { url: 'https://private-art' } });
  assert.equal(a.sent.length, 0);
  await a.sharePicks([song('One', 'Shared'), song('Two', 'Solo')]);
  assert.equal(await a.makeMatch(), undefined);
  assert.doesNotMatch(JSON.stringify(a.sent), /private/);
  await b.sharePicks([song('One', 'Shared'), song('Three', 'Shared')]);
  a.receivePicks(b.sent[0], 'stranger');
  assert.equal(a.matchStatus().names.length, 1);
  a.receivePicks(b.sent[0], 'g');
  b.receivePicks(a.sent[0], 'h');
  const x = await a.makeMatch(), y = await b.makeMatch();
  assert.equal(x.tracks.length, 3);
  assert.equal(x.tracks[0].artist, 'Shared');
  assert.equal(x.tracks.map(t => t.title).join(), y.tracks.map(t => t.title).join());
  assert.ok(x.tracks.every(t => t.source === 'spotify'));
  assert.ok(y.tracks.every(t => t.source === 'youtube'));
  a.reset();
  assert.equal(a.matchStatus().shared, false);
});

test('resending reuses the same ten picks and does not expose additional likes', async () => {
  const a = listener('h', 'spotify');
  await a.sharePicks(Array.from({ length: 200 }, (_, i) => ({ title: 'Song ' + i })));
  await a.sharePicks([]);
  assert.equal(a.sent[0].songs.length, 10);
  assert.deepEqual(a.sent[0], a.sent[1]);
});

test('Import link saves supported playlist URLs locally and rejects unrelated pages', async () => {
  function extract(name, start) {
    const s = source(name);
    const i = s.indexOf('function ' + start + '(');
    return s.slice(i, s.indexOf('\n}', i) + 2) + '\n' + start;
  }
  const saved = [], location = {};
  let panel, input;
  const playlist = async id => ({ id, title: 'Test', tracks: [{ id: 'one' }] });
  const open = runInNewContext(extract('views', 'importPlaylistLink'), {
    URL, location, apple: { playlist }, toast: noop, plural: String, closeMenu: noop,
    spotify: { playlist, linkIn: runInNewContext(extract('spotify', 'linkIn'), { URL }) },
    youtube: { playlist, playlistIn: runInNewContext(extract('youtube', 'playlistIn'), { URL }) },
    h(tag, props) {
      const node = { ...props, focus: noop, isConnected: true };
      if (tag === 'input') input = node;
      return node;
    },
    showPopover(x, y, form) { panel = form; },
    collection: { find: href => saved.find(s => s.href === href), save: list => saved.push(list) },
  });
  async function submit(value) {
    open({ currentTarget: { getBoundingClientRect: () => ({ right: 400, bottom: 40 }) } });
    input.value = value;
    await panel.onsubmit({ preventDefault: noop });
  }
  const sp = 'https://open.spotify.com/intl-pt/playlist/1234567890123456789012?si=abc';
  await submit(sp);
  await submit(sp);
  await submit('https://music.youtube.com/playlist?list=PL1234567890');
  await submit('https://music.apple.com/br/playlist/example/pl.abc');
  await submit('https://example.org/playlist/pl.abc');
  assert.deepEqual(saved.map(s => s.href), ['#/playlist/s/1234567890123456789012', '#/playlist/y/PL1234567890', '#/playlist/a/pl.abc']);
});
