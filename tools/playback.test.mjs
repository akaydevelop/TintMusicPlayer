import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setTimeout as wait } from 'node:timers/promises';

// Browser modules with no dependencies. Keep the tests independent of the
// package type of any directory above the checkout.
const source = name => readFileSync(new URL('../wwwroot/js/' + name + '.js', import.meta.url));
const load = name => import('data:text/javascript;base64,' + source(name).toString('base64'));
const { createPreloader } = await load('preload');
const { queueControls } = await load('queue');
const { createFader } = await load('crossfade');
const diag = await load('diagnostics');
const noop = () => {};
const file = fileId => ({ source: 'local', fileId });
const yt = youtubeId => ({ source: 'youtube', youtubeId });
function fixture(lookup = noop) {
  const active = { paused: false, src: 'playing' };
  const spare = { paused: true, removeAttribute() { delete this.src; }, load: noop };
  const loader = createPreloader([active, spare], () => active, lookup, () => false, noop, noop);
  return { active, spare, loader };
}

test('only the spare element loads, and only the exact song can take it', async () => {
  const { active, spare, loader } = fixture();
  loader.plan([file(1)], 0);
  await wait(10);
  assert.equal(active.src, 'playing');
  assert.equal(spare.src, 'media/1');
  assert.equal(loader.take(file(2)), null);
  assert.equal(loader.take(file(1)).el, spare);
  loader.cancel();
  assert.equal(spare.src, 'media/1');
});

test('replacing a queue drops stale audio and cancels the second lookup', async () => {
  const calls = [];
  const pending = Promise.withResolvers();
  const { loader, spare } = fixture(id => { calls.push(id); return pending.promise; });
  loader.plan([yt('old'), yt('later')], 0);
  await wait(10);
  loader.plan([file(9)], 0);
  pending.resolve({ url: 'stale' });
  await wait(10);
  assert.deepEqual(calls, ['old']);
  assert.equal(spare.src, 'media/9');
  loader.cancel();
  assert.equal(spare.src, undefined);
});

test('a fade in progress owns its element', async () => {
  const { loader, spare } = fixture();
  spare.paused = false;
  loader.plan([file(1)], 0);
  await wait(10);
  assert.equal(spare.src, undefined);
  loader.cancel();
});

test('a superseded fade cannot pause the new track', async () => {
  let gain;
  const fader = createFader(n => gain = n, () => .5);
  const first = fader.to(0, 200);
  await fader.to(1, 0);
  assert.equal(await first, false);
  assert.equal(gain, .5);
});

test('shuffle preserves current song, guards protect guest queue', () => {
  const state = { queue: [file(1), file(2), file(3)], index: 1, shuffle: false };
  const current = () => state.queue[state.index];
  const q = queueControls({ state, order: {}, current, emit: noop, save: noop,
    guarded: op => op === 'clear' });
  q.setShuffle(true);
  q.removeAt(0);
  q.setShuffle(false);
  assert.equal(current().fileId, 2);
  q.playNext([file(4)]);
  q.clearUpcoming();
  assert.deepEqual(state.queue.map(t => t.fileId), [2,4,3]);
});

test('diagnostics are opt-in, bounded and clear on stop', () => {
  assert.equal(diag.active(), false);
  diag.toggle();
  for (let i = 0; i < 105; i++) {
    diag.begin('local', true);
    diag.playing();
    diag.playing();
  }
  assert.match(diag.summary(), /100 starts/);
  diag.toggle();
  assert.doesNotMatch(diag.summary(), /starts/);
});

test('YouTube guest loads paused at the requested position and resumes', () => {
  let receive, id, position = 0, state = -1;
  const p = {
    getVideoData: () => ({ video_id: id }), getPlayerState: () => state,
    getCurrentTime: () => position, getDuration: () => 180,
    seekTo: at => position = at, pauseVideo: () => state = 2, playVideo: () => state = 1,
  };
  const app = { handleNavigationEndpoint({ watchEndpoint }) { id = watchEndpoint.videoId; state = 1; } };
  const window = { chrome: { webview: { addEventListener: (_, fn) => receive = fn, postMessage: noop } } };
  window.top = window;
  runInNewContext(source('youtube-page').toString(), {
    window, location: { host: 'music.youtube.com' }, setInterval: () => 1, clearInterval: noop,
    document: { getElementById: () => p, querySelector: () => app, addEventListener: noop },
  });
  const send = data => receive({ data: { to: 'youtube', ...data } });
  send({ do: 'load', id: 'abcdefghijk', at: 31, autoplay: false });
  assert.equal(state, 2);
  assert.equal(position, 31);
  send({ do: 'play' });
  assert.equal(state, 1);
  assert.equal(position, 31);
});

test('YouTube page never lets site autoplay or stale buffers sound between songs', async () => {
  let receive, id = 'oldtrack123', position = 0, state = 1, volume = 0, muted = false;
  const pauses = [], opens = [], listeners = {};
  const p = {
    getVideoData: () => ({ video_id: id }), getPlayerState: () => state,
    getCurrentTime: () => position, getDuration: () => 180,
    getVolume: () => volume, setVolume: (v) => { volume = v; },
    mute: () => { muted = true; }, unMute: () => { muted = false; },
    classList: { contains: () => false },
    addEventListener: noop,
    seekTo: at => { position = at; },
    pauseVideo: () => { pauses.push(id); state = 2; },
    playVideo: () => { state = 1; },
  };
  const app = {
    handleNavigationEndpoint({ watchEndpoint }) {
      opens.push(watchEndpoint.videoId);
      // The site's API updates the video id immediately, before the new media buffer is in the player.
      id = watchEndpoint.videoId;
      state = -1; // unstarted until playback actually begins
    },
  };
  const window = { chrome: { webview: { addEventListener: (_, fn) => { receive = fn; }, postMessage: noop } } };
  window.top = window;
  runInNewContext(source('youtube-page').toString(), {
    window, location: { host: 'music.youtube.com' }, setInterval, clearInterval, setTimeout, clearTimeout,
    document: {
      getElementById: () => p, querySelector: () => app,
      addEventListener: (name, fn) => { listeners[name] = fn; },
    },
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (data) => receive({ data: { to: 'youtube', ...data } });

  try {
    send({ do: 'volume', level: 0.8 });
    send({ do: 'load', id: 'firstvideo1', autoplay: true, fade: 0 });
    // While the gate is closed even state=1 stays silent.
    assert.equal(volume, 0, 'volume stays at zero during the silent gate');
    listeners.loadstart();
    state = 1;
    listeners.playing();
    await sleep(180);
    assert.equal(id, 'firstvideo1');
    assert.ok(volume > 0, 'volume comes up once the first song media has loaded');

    // Song A ends; before Tint's next load even arrives the site starts its own autoplay pick.
    state = 0;
    listeners.ended();
    assert.equal(volume, 0, 'muted immediately at song end');
    id = 'randommix01'; state = 1; // YouTube auto-next: not in Tint at all
    assert.equal(volume, 0, 'site autoplay pick cannot be heard before watch runs');
    listeners.playing();
    assert.ok(pauses.includes('randommix01'), 'site autoplay pick is paused');
    assert.equal(volume, 0);

    // Tint now asks for the next song C. Its API id flips to C while a stale buffer still says playing.
    send({ do: 'load', id: 'rightsong01', autoplay: true, fade: 0 });
    assert.equal(id, 'rightsong01');
    assert.equal(volume, 0, 'no full-volume fade before opening the next song');
    state = 1;
    listeners.playing(); // stale buffer / old playing state firing
    assert.equal(volume, 0, 'stale audio still cannot be heard while gate has not seen new media');

    // Real media for C arrives: only now does sound come back.
    listeners.loadstart();
    state = 1;
    listeners.playing();
    await sleep(180);
    assert.equal(volume, 80);
    assert.equal(id, 'rightsong01');
  } finally {
    send({ do: 'stop', fade: 0 });
    await sleep(150); // let the one-shot readiness interval clear itself
  }
});

test('YouTube page repeat-one restarts the same song without a duplicate ended event', async () => {
  let receive, id = 'repeatvid01', position = 0, state = 0, volume = 0, muted = false, deferPlay = false;
  const sent = [], listeners = {}, pauses = [];
  const p = {
    getVideoData: () => ({ video_id: id }), getPlayerState: () => state,
    getCurrentTime: () => position, getDuration: () => 180,
    getVolume: () => volume, setVolume: (v) => { volume = v; },
    mute: () => { muted = true; }, unMute: () => { muted = false; },
    classList: { contains: () => false },
    addEventListener: noop,
    seekTo: (at) => { position = at; },
    pauseVideo: () => { pauses.push(id); state = 2; },
    playVideo: () => {
      if (!deferPlay) { state = 1; return; }
      // The real player reports state 0 for a beat after playVideo() on an ended song.
      setTimeout(() => { if (state === 0) state = 1; }, 220);
    },
  };
  const app = {
    handleNavigationEndpoint({ watchEndpoint }) { id = watchEndpoint.videoId; state = -1; },
  };
  const window = {
    chrome: {
      webview: {
        addEventListener: (_, fn) => { receive = fn; },
        postMessage: (message) => sent.push(message),
      },
    },
  };
  window.top = window;
  runInNewContext(source('youtube-page').toString(), {
    window, location: { host: 'music.youtube.com' }, setInterval, clearInterval, setTimeout, clearTimeout,
    document: {
      getElementById: () => p, querySelector: () => app,
      addEventListener: (name, fn) => { listeners[name] = fn; },
    },
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (data) => receive({ data: { to: 'youtube', ...data } });
  const ended = () => sent.filter((m) => m.is === 'ended' && m.id === 'repeatvid01').length;

  try {
    send({ do: 'volume', level: 0.8 });
    send({ do: 'load', id: 'repeatvid01', autoplay: true, fade: 0 });
    listeners.loadstart();
    state = 1;
    listeners.playing();
    await sleep(180);
    assert.equal(volume, 80);

    state = 0;
    position = 180;
    listeners.ended();
    assert.equal(ended(), 1);

    // Repeat one sends the same id again. seekTo/playVideo run while the site still says ended.
    deferPlay = true;
    send({ do: 'load', id: 'repeatvid01', autoplay: true, fade: 0 });
    await sleep(30);
    assert.equal(ended(), 1, 'lingering state 0 during the restart is not reported as another end');

    await sleep(500); // state turns playing at ~220ms; the watcher polls every 200ms
    const stateMessages = sent.filter((m) => m.is === 'state' && m.id === 'repeatvid01');
    assert.equal(stateMessages.at(-1)?.state, 'playing');
    assert.equal(ended(), 1, 'the repeated song plays without duplicate ended events');
  } finally {
    send({ do: 'stop', fade: 0 });
    await sleep(150);
  }
});

test('diagnostic export is a snapshot without song data and does not reset readings', () => {
  assert.equal(diag.report(), null);
  diag.toggle();
  assert.equal(diag.report(), null);
  diag.begin('spotify', true);
  diag.stage('Spotify');
  diag.playing();
  const snapshot = diag.report();
  diag.waiting();
  assert.equal(snapshot.samples[0].stalls, 0);
  assert.equal(diag.report().samples[0].stalls, 1);
  assert.equal(snapshot.medianMs, snapshot.samples[0].startMs);
  assert.equal(snapshot.p95Ms, snapshot.medianMs);
  assert.equal(snapshot.samples[0].engine, 'Spotify');
  assert.equal('at' in snapshot.samples[0], false);
  diag.toggle();
  assert.equal(diag.report(), null);
});

test('diagnostics separate automatic service switches and overlapping Spotify phases', async () => {
  diag.toggle();
  diag.begin('local', true);
  diag.playing();
  diag.begin('spotify', true, 'automatic');
  const timing = diag.spotifyTiming();
  await timing.measure('authMs', async () => 'private credential');
  await timing.measure('requestMs', async () => {});
  diag.stage('Spotify');
  diag.playing();
  diag.waiting();
  const report = diag.report();
  const second = report.samples[1];
  assert.equal(report.samples[0].firstInMeasurement, true);
  assert.equal(second.firstInMeasurement, false);
  assert.equal(second.switchedFrom, 'local');
  assert.equal(second.trigger, 'automatic');
  assert.equal(second.spotify.requests, 1);
  assert.equal(second.stalls, 1);
  assert.doesNotMatch(JSON.stringify(report), /credential/);
  assert.match(diag.summary(), /SDK after response/);
  diag.toggle();
});

const { watchStart, queueIds } = await load('spotify-start');
test('Spotify lookahead stops at mixed sources, repeats and unavailable songs', () => {
  const [a,b,c,d] = ['a','b','c','d'].map(spotifyId => ({ source: 'spotify', spotifyId }));
  assert.deepEqual(queueIds([a,b,c,d], 0, false), ['a','b','c']);
  assert.deepEqual(queueIds([a,b,file(1),c], 0, false), ['a','b']);
  assert.deepEqual(queueIds([a,a,b], 0, false), ['a']);
  assert.deepEqual(queueIds([a,b], 0, true), ['a']);
  assert.deepEqual(queueIds([a,{...b,playable:false}], 0, false), ['a']);
});

const loading = { loading: true, position: 0, track_window: { current_track: { id: 'a' } } };
async function probe(states, valid = () => true) {
  const log = [];
  await watchStart({ id: 'a', valid, read: async () => states.shift(),
    accept: () => log.push('sync'), retry: () => log.push('retry'), wait: async ms => log.push(ms) });
  return log;
}
test('a stalled Spotify startup gets only one retry after two checks', async () => {
  assert.deepEqual(await probe([loading, loading]), [2500,650,'retry']);
  assert.deepEqual(await probe([null,null]), [2500,650,'retry']);
});
test('late playback, pauses, changed tracks and cancelled requests never restart', async () => {
  assert.deepEqual(await probe([loading, {...loading, loading:false}]), [2500,650,'sync']);
  assert.deepEqual(await probe([{...loading, loading:false, paused:true}]), [2500]);
  assert.deepEqual(await probe([{...loading, track_window:{current_track:{id:'b'}}}]), [2500]);
  assert.deepEqual(await probe([loading], () => false), [2500]);
  assert.deepEqual(await probe([loading,{...loading,position:123},{...loading,position:234}]), [2500,650,2500]);
});

test('Spotify ignores transient zero resets but accepts the end near the final second', async () => {
  const { spotifyEnded } = await load('spotify-start');
  const prev = { paused: false, positionMs: 12000, at: performance.now() };
  const reset = { paused: true, position: 0 };
  assert.equal(spotifyEnded(prev, reset, 248000), false);
  prev.positionMs = 247600;
  assert.equal(spotifyEnded(prev, { ...reset, loading: true }, 248000), false);
  assert.equal(spotifyEnded(prev, reset, 248000), true);
});

test('Spotify accepts relinked IDs and checks artist, title and duration on SDK reads', async () => {
  const { matchesSpotifyTrack } = await load('spotify-start');
  const track = { spotifyId: 'wanted', title: 'Brand New Day', artist: 'BABYMETAL, Tim Henson', duration: 248 };
  const item = { id: 'other', name: track.title, artists: [{name:'BABYMETAL'}], duration_ms:248200 };
  assert.equal(matchesSpotifyTrack(item, track), false);
  assert.equal(matchesSpotifyTrack(item, track, true), true);
  assert.equal(matchesSpotifyTrack({...item, duration_ms:245000}, track, true), false);
  assert.equal(matchesSpotifyTrack({...item, linked_from:{id:'wanted'}}, track), true);
});
