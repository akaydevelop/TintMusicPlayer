import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';

const code = readFileSync(new URL('../wwwroot/js/together.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export \{.*$/gm, '').replace(/^export /gm, '');
const song = { title: 'Bakeneko', artist: 'Tatsuya Kitani', from: 'youtube', youtube: 'abcdefghijk', duration: 168 };
const match = { ...song, source: 'spotify', spotifyId: 'a'.repeat(22) };
const noop = () => {};
function guest({ find = async () => match, premium = true } = {}) {
  const calls = [], prefs = { mainService: 'spotify' };
  const state = { queue: [], index: 0, playing: false, loading: false };
  const player = {
    state, current: () => state.queue[0], snapshot: noop, replaceUpcoming: noop, predict: noop,
    playList(queue, index, options) {
      state.queue = queue;
      state.loading = options.autoplay;
      calls.push({ source: queue[0].source, options });
    },
    toggle() { state.playing = !state.playing; calls.push('toggle'); },
    seek(at) { calls.push({ at }); },
  };
  const spotify = {
    isSignedIn: () => true, getStatus: () => ({ premium }),
    connectPlayer: async () => calls.push('connect'),
    findSong: async t => { calls.push(t.title); return find(t); },
  };
  const api = runInNewContext(code + '\nspotifyTag = "mine"; ({ guestHears, guard, session, resolve, hostRoute })', {
    player, prefs, spotify, performance, structuredClone, setTimeout: noop, toast: noop,
    diagnostics: { offset: noop }, document: { body: { classList: { add: noop, toggle: noop } } },
    local: { tracks: [] }, bestMatch: () => null, apple: { isSignedIn: () => true, findSong: async () => ({ source: "apple" }) },
    youtube: { isReady: () => true, findSong: async () => null },
  });
  const send = data => api.guestHears({ type: 'state', turn: 1, track: song, upcoming: [], loading: true, ...data }, 'host');
  return { ...api, calls, prefs, state, send };
}

test('a YouTube host starts Spotify connection and matching while it starts the song', async () => {
  const g = guest();
  g.send();
  await flush();
  assert.deepEqual(g.calls.slice(0, 2), ['connect', song.title]);
  assert.equal(g.calls.filter(c => c.options).length, 0, 'the guest waits for the host to sound');
  assert.equal(g.guard('fallback'), true);
  g.send({ loading: false, playing: true, position: 12 });
  await flush();
  const play = g.calls.find(c => c.options);
  assert.equal(play.source, 'spotify');
  assert.equal(play.options.autoplay, true);
  assert.ok(play.options.from() >= 12);
});

test('cached tracks respect preference changes and exact IDs avoid catalog requests', async () => {
  const g = guest();
  g.prefs.mainService = 'youtube';
  assert.equal((await g.resolve(song)).service, 'youtube');
  g.prefs.mainService = 'spotify';
  assert.equal((await g.resolve(song)).service, 'spotify');
  assert.equal((await g.resolve({ ...song, spotify: match.spotifyId })).via, 'same');
  assert.deepEqual(g.calls, [song.title]);
});

test('shared accounts and free accounts never start a Spotify device', async () => {
  for (const premium of [true, false]) {
    const g = guest({ premium });
    g.send({ spotify: premium ? 'mine' : 'other' });
    await flush();
    assert.equal(g.calls.includes('connect'), false);
    assert.equal(g.calls.filter(c => c.options).length, 0);
    g.send({ spotify: premium ? 'mine' : 'other', loading: false, playing: true });
    await flush();
    assert.equal(g.calls.find(c => c.options).source, 'youtube');
    assert.equal(g.calls.includes('connect'), false);
  }
});

test('a failed Spotify search never sends the guest to an Apple preview or YouTube', async () => {
  const g = guest({ find: async () => null });
  assert.equal(await g.resolve(song), null);
});

test('a late match cannot replace a newer turn or start it while paused', async () => {
  let finish;
  const g = guest({ find: () => new Promise(r => { finish = r; }) });
  g.send();
  g.send({ turn: 2, track: { ...song, spotify: match.spotifyId }, loading: false });
  finish(match);
  await flush();
  const plays = g.calls.filter(c => c.options);
  assert.equal(plays.length, 1);
  assert.equal(plays[0].options.autoplay, false);
});

test('a guest waits for the host to start instead of pausing early', async () => {
  const g = guest();
  g.send();
  await flush();
  assert.equal(g.calls.filter(c => c.options).length, 0);
  assert.equal(g.calls.includes('toggle'), false);
  g.send({ loading: false, playing: true });
  await flush();
  const plays = g.calls.filter(c => c.options);
  assert.equal(plays.length, 1);
  assert.equal(plays[0].options.autoplay, true);
  assert.equal(g.calls.includes('toggle'), false);
  g.send({ loading: false, playing: true, position: 0.4 });
  await flush();
  assert.equal(g.calls.filter(c => c.options).length, 1);
});

test('late audio is corrected on the first playing update without a second play command', async () => {
  const g = guest();
  g.send();
  await flush();
  g.send({ loading: false, playing: true, position: 5 });
  await flush();
  assert.equal(g.calls.filter(c => c.options).length, 1);
  Object.assign(g.state, { playing: true, loading: false });
  g.send({ loading: false, playing: true, position: 5 });
  assert.ok(g.calls.at(-1).at >= 5);
  assert.equal(g.calls.filter(c => c.options).length, 1);
  g.send({ loading: false, playing: true, position: 5.1 });
  assert.equal(g.calls.filter(c => typeof c.at === 'number').length, 1);
});

const badApple = { id: 'a:123', source: 'apple', appleId: '123', title: 'Bad Apple!! (feat. nomico)', artist: 'Alstroemeria Records', duration: 310 };

test('host resolves Apple playlist entries on Spotify, preserving the library original', async () => {
  const g = guest({ find: async t => t.title === 'Bad Apple!!' ? { ...match, title: t.title } : null });
  g.session.role = 'host';
  const result = await g.hostRoute(Object.freeze(badApple));
  assert.equal(result.source, 'spotify');
  assert.equal(badApple.source, 'apple');
  assert.equal(g.guard('fallback'), true);
  assert.equal(g.hostRoute(result), null);
  g.session.role = null;
  assert.equal(g.hostRoute(badApple), null);
  assert.equal(g.guard('fallback'), false);
});

test('a Spotify miss on the host cannot start Apple Music even with an Apple ID', async () => {
  const g = guest({ find: async () => null });
  g.session.role = 'host';
  assert.equal(await g.hostRoute(badApple), null);
  assert.equal(await g.resolve({ ...badApple, apple: '123', from: 'apple' }), null);
});

test('a guest with Spotify uses the matched track even when Apple is signed in', async () => {
  const g = guest();
  g.send({ track: { ...badApple, apple: '123', from: 'apple' }, loading: false, playing: true });
  await flush();
  assert.equal(g.calls.at(-1).source, 'spotify');
});

const queueSource = readFileSync(new URL('../wwwroot/js/queue.js', import.meta.url));
const { queueControls } = await import('data:text/javascript;base64,' + queueSource.toString('base64'));

function jamQueue() {
  const state = { queue: [{ title: 'past' }, { title: 'playing' }], index: 1 };
  const updates = [];
  const titles = () => state.queue.map(t => t.title).join(' ');
  const player = {
    state, current: () => state.queue[state.index], on: noop,
    setGuard(guarded, route, arrangeUpcoming) {
      Object.assign(player, queueControls({ state, order: {}, current: player.current, guarded,
        arrangeUpcoming, save: noop, emit: kind => { if (kind === 'queue') updates.push(titles()); } }));
    },
  };
  const api = runInNewContext(code + '\nsession.role = "host"; initTogether(); ({ session, guests, hostHears })', {
    player, structuredClone, prefs: { mainService: 'spotify' }, performance, onPrefs: noop,
    window: { addEventListener: noop }, toast: noop, youtube: { isReady: () => false },
    update: { setBeforeRestart: noop }, localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    apple: { isSignedIn: () => false }, spotify: { isSignedIn: () => true, getStatus: () => ({ premium: true }) },
  });
  const suggest = async (name, titles, mode = 'end') => {
    api.guests.set(name, { name });
    await api.hostHears({ type: 'suggest', mode, tracks: titles.map(title => ({
      title, from: 'spotify', spotify: title.padEnd(22, '0'),
    })) }, name);
  };
  return { player, suggest, titles, updates, state, session: api.session };
}

test('host additions immediately fill alternating slots in a long guest queue with shuffle on', async () => {
  const { player, suggest, titles, updates, state } = jamQueue();
  const playing = player.current();
  player.setShuffle(true);
  await suggest('L', ['L1', 'L2', 'L3', 'L4', 'L5']);
  player.addToQueue([{ title: 'A1' }]);
  assert.equal(titles(), 'past playing L1 A1 L2 L3 L4 L5');
  const before = updates.length;
  player.addToQueue([{ title: 'A2' }, { title: 'A3' }]);
  assert.deepEqual(updates.slice(before), ['past playing L1 A1 L2 A2 L3 A3 L4 L5']);
  player.setShuffle(false);
  assert.equal(titles(), 'past playing L1 A1 L2 A2 L3 A3 L4 L5');
  assert.equal(player.current(), playing);
  assert.equal(state.index, 1);
});

test('Play next leads only the contributor’s own turns and removal closes the gap', async () => {
  const { player, suggest, titles } = jamQueue();
  await suggest('L', ['L1', 'L2']);
  player.addToQueue([{ title: 'A1' }]);
  player.playNext([{ title: 'A0' }]);
  await suggest('L', ['L0'], 'next');
  assert.equal(titles(), 'past playing L0 A0 L1 A1 L2');
  player.removeAt(3);
  assert.equal(titles(), 'past playing L0 A1 L1 L2');
});

test('three people rotate and disabling turns leaves additions at the end', async () => {
  const { player, suggest, titles, session } = jamQueue();
  await suggest('L', ['L1', 'L2']);
  await suggest('B', ['B1', 'B2']);
  player.addToQueue([{ title: 'A1' }]);
  assert.equal(titles(), 'past playing L1 B1 A1 L2 B2');
  session.jam.turns = false;
  await suggest('L', ['L3']);
  player.addToQueue([{ title: 'A2' }]);
  assert.equal(titles(), 'past playing L1 B1 A1 L2 B2 L3 A2');
});
