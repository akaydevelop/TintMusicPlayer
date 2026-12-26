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

test('Tint Match restores covers for direct-ID tracks without sending art over the wire', async () => {
  const sent = [];
  const artUrl = id => ({ url: `https://covers.example/${id}.jpg` });
  const spotify = {
    isSignedIn: () => true, isReady: () => true, getStatus: () => ({ user: 'h', premium: true }),
    findSong: async () => null,
    tracks: async ids => new Map(ids.map(id => [id, { art: artUrl('sp-' + id) }])),
  };
  const apple = {
    isSignedIn: () => true, isReady: () => true, instance: () => true,
    findSong: async () => null,
    songs: async ids => new Map(ids.map(id => [id, { art: artUrl('ap-' + id) }])),
  };
  const youtube = {
    isSignedIn: () => true, isReady: () => true,
    findSong: async () => null,
    fromLink: async id => ({ art: artUrl('yt-' + id) }),
  };
  const api = runInNewContext(source('together') + `
    room = transport;
    session.role = 'host';
    hostId = 'h';
    session.people = [{ id: 'g', name: 'guest' }];
    ({ sharePicks, receivePicks, makeMatch, fillMissingArt })`, {
    performance, structuredClone, clearInterval,
    transport: { me: 'h', send: async msg => sent.push(msg), close: noop },
    prefs: { mainService: 'spotify' }, spotify, apple, youtube,
    local: { tracks: [] },
    document: { body: { classList: { remove: noop } } },
  });
  const spId1 = '4uLU6hMCjMI75M1A2tKUQC';
  await api.sharePicks([
    { id: 's:' + spId1, source: 'spotify', spotifyId: spId1, title: 'Direct SP', artist: 'A', art: { url: 'https://private/sp1' } },
  ]);
  assert.equal(sent[0].songs[0].art, undefined);
  api.receivePicks({
    songs: [
      { key: 'a:1234567890', from: 'apple', apple: '1234567890', title: 'Direct AP', artist: 'B', art: null },
      { key: 'y:dQw4w9WgXcQ', from: 'youtube', youtube: 'dQw4w9WgXcQ', title: 'Direct YT', artist: 'C', art: null },
    ],
  }, 'g');
  const mix = await api.makeMatch();
  assert.equal(mix.tracks.length, 1);
  assert.equal(mix.tracks[0].art.url, `https://covers.example/sp-${spId1}.jpg`);

  // Direct backfill for an already-saved playlist must NOT mutate before returning Map
  const savedTracks = [
    { id: 's:sp2', source: 'spotify', spotifyId: 'sp2', art: null },
    { id: 'a:456', source: 'apple', appleId: '456', art: null },
    { id: 'y:yt2', source: 'youtube', youtubeId: 'yt2', art: null },
  ];
  const map = await api.fillMissingArt(savedTracks);
  assert.equal(savedTracks[0].art, null);
  assert.equal(map.get('s:sp2').url, 'https://covers.example/sp-sp2.jpg');
  assert.equal(map.get('a:456').url, 'https://covers.example/ap-456.jpg');
  assert.equal(map.get('y:yt2').url, 'https://covers.example/yt-yt2.jpg');
});

test('collection.fillArt updates tracks, header cover and notifies listeners', () => {
  let changes = 0;
  const api = runInNewContext(source('collection') + '\n({ createPlaylist, fillArt, find, onChange })', {
    post: async () => ({}), get: async () => ({}),
  });
  api.onChange(() => changes++);
  const list = api.createPlaylist('Tint Match · A + B', [
    { id: 's:1', source: 'spotify', spotifyId: '1', title: 'One', artist: 'A', art: null },
    { id: 's:2', source: 'spotify', spotifyId: '2', title: 'Two', artist: 'B', art: null },
  ]);
  assert.equal(list.art, null);
  const before = changes;
  const map = new Map([['s:2', { url: 'https://covers.example/two.jpg' }]]);
  assert.equal(api.fillArt(list.href, map), true);
  const updated = api.find(list.href);
  assert.equal(updated.tracks[1].art.url, 'https://covers.example/two.jpg');
  assert.equal(updated.art.url, 'https://covers.example/two.jpg');
  assert.equal(changes, before + 1);
  // Second run with same map is a no-op
  assert.equal(api.fillArt(list.href, map), false);
});

test('saved Tint Match playlists keep removed songs out of + Add 10 more until added again', () => {
  const api = runInNewContext(source('collection') + '\n({ createPlaylist, addTracks, removeTrack, removedOf, find })', {
    post: async () => ({}), get: async () => ({}),
  });
  const list = api.createPlaylist('Tint Match · AKay! + Lunnyy', [
    { id: 's:1', source: 'spotify', spotifyId: '1', title: 'One', artist: 'A', art: null },
    { id: 's:2', source: 'spotify', spotifyId: '2', title: 'Two', artist: 'B', art: null },
    { id: 's:3', source: 'spotify', spotifyId: '3', title: 'Three', artist: 'C', art: null },
  ], { from: { kind: 'match' } });
  assert.equal(api.removeTrack(list.href, 's:2'), true);
  assert.equal(api.removedOf(list.href).length, 1);
  // Adding 10 more skips the removed song (even if matched from another service) but keeps new ones.
  const added = api.addTracks(list.href, [
    { id: 'y:other12345', source: 'youtube', youtubeId: 'other12345', title: 'Two!', artist: 'B', art: null },
    { id: 's:4', source: 'spotify', spotifyId: '4', title: 'Four', artist: 'D', art: null },
  ], { skipRemoved: true });
  assert.equal(added, 1);
  assert.deepEqual(Array.from(api.find(list.href).tracks, (t) => t.title), ['One', 'Three', 'Four']);
  // Explicitly adding it back clears the removal mark.
  assert.equal(api.addTracks(list.href, [{ id: 's:2', source: 'spotify', spotifyId: '2', title: 'Two', artist: 'B', art: null }]), 1);
  assert.equal(api.removedOf(list.href).length, 0);
  assert.equal(api.addTracks(list.href, [{ id: 's:2', source: 'spotify', spotifyId: '2', title: 'Two', artist: 'B', art: null }], { skipRemoved: true }), 0);
});

test('Tint Match supports + Add 10 more up to 50 per person and mixes past 50', async () => {
  const sent = [];
  const makePool = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    id: `s:${prefix}${i}`, source: 'spotify', title: `${prefix} ${i}`, artist: `${prefix} Artist ${i}`, playable: true,
  }));
  const service = s => ({
    isSignedIn: () => true, isReady: () => true, getStatus: () => ({ user: 'h', premium: true }),
    findSong: async t => ({ ...t, source: s, id: `${s}:${t.title}` }),
  });
  const api = runInNewContext(source('together') + `
    room = transport;
    session.role = 'host';
    hostId = 'h';
    session.people = [{ id: 'g', name: 'Lunnyy', services: ['spotify'] }];
    ({ sharePicks, receivePicks, matchStatus, makeMatch, moreLikedTracks, pickKey, matchPickKeys })`, {
    performance, structuredClone, clearInterval, setInterval, setTimeout, clearTimeout,
    transport: { me: 'h', send: async msg => sent.push(msg), close: noop },
    prefs: { mainService: 'spotify' }, spotify: service('spotify'), apple: service('apple'), youtube: service('youtube'),
    local: { tracks: [] },
    document: { body: { classList: { remove: noop, add: noop, toggle: noop } } },
    window: { addEventListener: noop },
    update: { setBeforeRestart: noop },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  });
  const myPool = makePool('Mine', 60);
  const friendPool = makePool('Hers', 60);
  assert.equal(await api.sharePicks(myPool), 10);
  assert.equal(await api.sharePicks(myPool, { more: true }), 10);
  assert.equal(sent[1].mode, 'add');
  assert.equal(api.matchStatus().myCount, 20);
  // Add up to the 50-per-person cap
  assert.equal(await api.sharePicks(myPool, { more: true }), 10);
  assert.equal(await api.sharePicks(myPool, { more: true }), 10);
  assert.equal(await api.sharePicks(myPool, { more: true }), 10);
  assert.equal(api.matchStatus().myCount, 50);
  assert.equal(api.matchStatus().canAddMore, false);
  await assert.rejects(() => api.sharePicks(myPool, { more: true }), /50 songs/);

  // Friend sends 40 in chunks of 10
  for (let i = 0; i < 40; i += 10) {
    api.receivePicks({ mode: i === 0 ? undefined : 'add', songs: friendPool.slice(i, i + 10) }, 'g');
  }
  const st = api.matchStatus();
  assert.equal(st.people.find(p => p.name === 'Lunnyy').count, 40);
  const mix = await api.makeMatch();
  assert.equal(mix.tracks.length, 90);
  assert.equal(api.matchPickKeys().size, 90);
  const only = new Set([api.pickKey(friendPool[0])]);
  const fresh = await api.makeMatch({ pickKeys: only });
  assert.deepEqual(Array.from(fresh.tracks, (t) => t.title), [friendPool[0].title]);
  assert.equal(fresh.total, 1);

  // Saved playlist + Add 10 more skips existing titles
  const extra = await api.moreLikedTracks(myPool, mix.tracks, 10);
  assert.ok(extra.length > 0 && extra.length <= 10);
  assert.ok(extra.every(t => !mix.tracks.some(m => m.title === t.title)));
});

test('host handoff transfers hosting on leave/manual click and ignores untrusted handoffs', async () => {
  const sent = [];
  const store = new Map();
  const mockPlayer = {
    state: { queue: [{ id: 's:1', source: 'spotify', title: 'Song 1', artist: 'A' }], index: 0, playing: true, loading: false, position: 12 },
    current: () => mockPlayer.state.queue[0],
    snapshot: () => ({ queue: [...mockPlayer.state.queue], index: 0 }),
    replaceUpcoming: noop,
    playList: noop,
    setGuard: noop,
    on: noop,
    routeCurrent: noop,
  };
  const service = {
    isSignedIn: () => true, isReady: () => true, settled: async () => {},
    getStatus: () => ({ user: 'AKay', premium: true }),
    findSong: async t => t,
  };
  const ctx = {
    performance, structuredClone, clearInterval,
    setInterval: () => 1, setTimeout: () => 1, clearTimeout: noop,
    transport: { me: 'me-host', send: async msg => sent.push(msg), close: noop },
    prefs: { mainService: 'spotify' }, spotify: service, apple: service, youtube: service,
    local: { tracks: [] },
    player: mockPlayer,
    toast: noop,
    document: { body: { classList: { remove: noop, add: noop, toggle: noop } } },
    window: { addEventListener: noop },
    update: { setBeforeRestart: noop },
    codeIn: c => c,
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: k => store.delete(k),
    },
  };
  const api = runInNewContext(source('together') + `
    room = transport;
    session.role = 'host';
    session.code = 'aaaaa-bbbbb-ccccc-ddddd-eeeee';
    guests.set('g1', { name: 'Lunnyy', services: ['spotify'], seen: Date.now(), joinedAt: 100 });
    guests.set('g2', { name: 'Miko', services: ['youtube'], seen: Date.now(), joinedAt: 200 });
    listPeople();
    ({ session, transferHost, leave, prepareRestart, guestHears, nextHostName })`, ctx);

  // Longest-connected guest is Lunnyy
  assert.equal(api.nextHostName(), 'Lunnyy');

  // prepareRestart saves guest role and hands off when guests are present
  const cancel = api.prepareRestart();
  const saved = JSON.parse(store.get('tint.together.resume'));
  assert.equal(saved.code, 'aaaaa-bbbbb-ccccc-ddddd-eeeee');
  assert.equal(saved.role, 'guest');
  assert.equal(sent.at(-1).type, 'handoff');
  assert.equal(sent.at(-1).to, 'g1');
  assert.equal(sent.at(-1).leaving, true);
  cancel();
  assert.equal(store.has('tint.together.resume'), false);

  // Manual transfer switches current PC to guest without closing room
  assert.equal(api.transferHost('g2', { leaving: false }), true);
  assert.equal(api.session.role, 'guest');
  assert.equal(api.session.hostName, 'Miko');
  const handoff = sent.filter(m => m.type === 'handoff').at(-1);
  assert.equal(handoff.to, 'g2');
  assert.equal(handoff.leaving, false);

  // Untrusted handoff from someone who isn't the current host is ignored
  api.guestHears({ type: 'handoff', to: 'me-host', fromHost: 'g2', state: {} }, 'evil');
  assert.equal(api.session.role, 'guest');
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
