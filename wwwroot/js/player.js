// One queue, three engines. Local files play through an <audio> element. Apple Music songs play
// through MusicKit. YouTube songs play in the YouTube Music site's own player, kept open out of
// sight by the host, or failing that through the <audio> element once yt-dlp has found where
// their audio is. The queue lives here so every kind of song can sit in the same line.

import { createFader } from './crossfade.js';
import { queueControls, shuffled } from './queue.js';
import { createPreloader } from './preload.js';
import * as diagnostics from './diagnostics.js';
import * as apple from './apple.js';
import * as youtube from './youtube.js';
import { matchesSpotifyTrack, spotifyEnded, queueIds, watchStart } from './spotify-start.js';
import * as spotify from './spotify.js';
import { toast } from './ui.js';
import { prefs } from './prefs.js';

// Two elements, so a skipped song can fade out on one while the next fades in on the other.
const players = [document.getElementById('audio'), document.createElement('audio')];
players[1].preload = 'auto';
players[0].after(players[1]);
let audio = players[0]; // the one playing the current song

export const state = {
  queue: [],
  index: -1,
  playing: false,
  loading: false,
  time: 0,
  duration: 0,
  shuffle: false,
  repeat: 'off', // off | all | one
  volume: 0.8,
  muted: false,
  error: null,
  format: null, // what a YouTube song is being played as: { codec, kbps }
};

export const current = () => state.queue[state.index] || null;

const listeners = new Set();
/** fn(kind) is called with: track, state, time, seek, queue, modes, volume. */
export const on = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = (kind) => listeners.forEach((fn) => fn(kind));

let engine = null;        // 'local' | 'apple' | 'page' | null (nothing loaded yet)
let session = 0;          // bumps every time a different song is started
const order = { original: null };    // the queue order from before shuffle was switched on
let failures = 0;
let appleChain = Promise.resolve();
let appleBusy = false;
let applePrepared = null;
let appleTimer, spotifyIdle;
let appleWired = null;

// ---- fades --------------------------------------------------------------------------------------
// Each engine sounds at Tint's volume times a gain of its own, which fades move between 0 and 1.
// The YouTube Music page does its own fading, being told how long to take (see youtube-page.js).

const level = () => (state.muted ? 0 : state.volume);
const fader = apply => createFader(apply, level);

const gains = new Map(players.map((el) => [el, fader((v) => { el.volume = v; })]));
const localGain = () => gains.get(audio);
const appleGain = fader((v) => { const music = apple.instance(); if (music) music.volume = v; });
const spotifyGain = fader((v) => { spotify.setPlayerVolume(v); });

let blend = 0;       // the crossfade the song being started gets, used up by the first engine to hand over
let rise = 0;        // and how long it fades in over
let fadeIn = null;   // { my, ms }: fade the song in once it is actually sounding
let pausing = false; // a pause is fading out and hasn't reached the engine yet

/** The new song starts silent and fades in over `ms`, or at full volume when that is 0. */
function startQuiet(my, gain, ms) {
  gain.to(ms ? 0 : 1, 0);
  fadeIn = ms ? { my, ms } : null;
}

/** The engine has started sounding: carry out a fade-in waiting for that. */
function sounding(gain) {
  if (fadeIn?.my !== session) return;
  gain.to(1, fadeIn.ms);
  fadeIn = null;
}

/** Pauses MusicKit without caring whether it had anything to pause. */
function hushApple() {
  try { apple.instance()?.pause()?.catch?.(() => {}); } catch { /* nothing was playing */ }
}

/** Asks the hidden YouTube Music page to do something (see youtube-page.js for what it understands). */
const tellPage = (ask) => window.chrome?.webview?.postMessage({ to: 'youtube', ...ask });

// If this page is loaded afresh while the site's player is going, nothing would be left in charge of it.
tellPage({ do: 'stop' });

/** Stops whichever engine was playing, when a different one is about to: at once, or fading out across a skip. */
function hushOthers(next) {
  const ms = blend;
  blend = 0;
  if (engine === 'local' && ms) {
    // The song fades out on its own element, and the next one plays on the other.
    const old = audio;
    audio = players.find((el) => el !== old);
    gains.get(old).to(0, ms).then((done) => {
      if (!done || old === audio) return;
      old.pause();
      old.removeAttribute('src');
      old.load();
    });
    return;
  }
  if (engine === next) return;
  if (next === 'spotify') clearTimeout(spotifyIdle);
  if (engine === 'apple') {
    if (ms) appleGain.to(0, ms).then((done) => { if (done && engine !== 'apple') hushApple(); });
    else hushApple();
  } else if (engine === 'spotify') {
    stopSpotifyClock();
    clearTimeout(spotifyIdle);
    spotifyIdle = setTimeout(() => {
      if (engine !== 'spotify') spotify.disconnectPlayer();
    }, 300000);
    if (ms) spotifyGain.to(0, ms).then((done) => { if (done && engine !== 'spotify') spotify.pausePlayback(); });
    else spotify.pausePlayback();
  } else if (engine === 'page') tellPage({ do: 'stop', fade: ms });
  else if (engine === 'local') audio.pause();
}

// ---- starting songs -----------------------------------------------------------------------------

function fail(my, message, { skip = true, last = false } = {}) {
  if (my !== session || seeking === my) return;
  // Before giving up on a song, see whether the other service has it.
  const track = current();
  if (!last && track && !track.nowhere && otherService(track) && !sought.has(track)) return playElsewhere(my, track, message, { skip });
  state.loading = false;
  state.playing = false;
  state.error = message;
  emit('state');
  // Skip past a song that won't play, but don't run through the whole queue if nothing will.
  if (skip && ++failures <= 3 && state.index < state.queue.length - 1) setTimeout(() => { if (my === session) advance(false, 'recovery'); }, 1200);
}

// ---- the same song from the other service ------------------------------------------------------

const NAMES = { apple: 'Apple Music', youtube: 'YouTube Music', spotify: 'Spotify' };
const sought = new WeakSet(); // songs already looked for elsewhere, found or not
const told = new Set();       // which way round the person has been told about, once each
let seeking = -1;             // the session a search is running for, so a second failure report can't cut in
let appleRefusesExplicit = false;

/** Where else a streamed song could come from, if that service is set up to play. */
function otherService(track) {
  if (guarded('fallback')) return null;
  const candidates = [
    track.source !== 'spotify' && spotify.isSignedIn() && { mod: spotify, key: 'spotify' },
    track.source !== 'youtube' && youtube.isReady() && { mod: youtube, key: 'youtube' },
    track.source !== 'apple' && apple.isSignedIn() && { mod: apple, key: 'apple' },
  ].filter(Boolean);
  return candidates[0] || null;
}

/**
 * Looks for a song that wouldn't play on the other service and plays it from there. The song
 * keeps its place, title and cover; only where its audio comes from changes, for the rest of the
 * session, so every list showing it plays it the same way.
 */
async function playElsewhere(my, track, message, options) {
  const from = track.source;
  const other = otherService(track);
  sought.add(track);
  seeking = my;
  state.loading = true;
  emit('state');

  let found = null;
  try { found = await other.mod.findSong(track); } catch { /* that service didn't answer: same as not found */ }
  seeking = -1;
  if (my !== session) return;
  if (!found) return fail(my, `${message} It wasn't found on ${NAMES[other.key]} either.`, { ...options, last: true });

  Object.assign(track, { source: found.source, appleId: found.appleId, youtubeId: found.youtubeId, spotifyId: found.spotifyId, duration: found.duration || track.duration, movedFrom: from });
  if (!told.has(from)) {
    told.add(from);
    toast(`${NAMES[from]} wouldn't play this song, so it is coming from ${NAMES[found.source]}. Others it won't play will do the same.`, { ms: 6000, icon: 'alert' });
  }
  start(state.index, { trigger: 'fallback' });
}

/**
 * `skip`: someone moving to another song, which crossfades from one still playing. `fadeUp`: fade in as playing does.
 * `from`: where in the song to begin, asked for (as a function) at the moment the engine is ready to begin,
 * so the time spent finding the song is counted (Music Together starts a song where the host is).
 */
function start(index, { autoplay = true, skip = false, fadeUp = false, from = null, trigger = from ? 'jam' : 'manual' } = {}) {
  const track = state.queue[index];
  if (!track) return;
  const short = !!prefs.shortSkip && skip && (trigger === 'manual' || trigger === 'jam');
  blend = skip && autoplay && engine && state.playing && !state.loading ? prefs.crossfadeMs || 0 : 0;
  if (short) blend = Math.min(200, blend);
  rise = blend || (fadeUp && autoplay ? prefs.pauseFadeMs || 0 : 0);
  pausing = false;
  const my = ++session;
  clearTimeout(appleTimer);
  diagnostics.begin(track.source, autoplay, trigger, blend, short && blend > 0);
  const buffered = (track.source === 'local' || (track.source === 'youtube' && !usesPage(track))) && preload.take(track);
  preload.cancel();
  state.index = index;
  state.time = 0;
  state.duration = track.duration || 0;
  state.loading = autoplay;
  state.playing = false;
  state.error = null;
  state.format = null;
  const route = hostRoute?.(track);
  if (route) {
    hushOthers(null);
    engine = null;
    emit('state');
    route.then(replacement => {
      if (my !== session || current() !== track) return;
      if (!replacement) {
        emit('track');
        return fail(my, "Couldn't find this recording on Spotify for the Jam.", { last: true });
      }
      state.queue[state.index] = replacement;
      const original = order.original?.indexOf(track) ?? -1;
      if (original >= 0) order.original[original] = replacement;
      emit('queue');
      start(state.index, { autoplay, fadeUp, from, trigger });
    });
    return;
  }
  emit('track');
  emit('state');
  save();

  if (track.playable === false) {
    fail(my, track.reason || "This song can't be played.");
    return;
  }

  // A restored queue can be used before the services finish booting. Wait
  // only for the selected service, without restarting the session or its clock.
  const pending = track.source === 'apple' && apple.getStatus() === 'loading' ? apple.settled()
    : track.source === 'youtube' && !youtube.getStatus() ? youtube.settled()
    : track.source === 'spotify' && !spotify.getStatus() ? spotify.settled() : null;
  if (pending && !buffered) {
    hushOthers(null);
    engine = null;
    pending.then(() => {
      if (my === session) launch(my, track, autoplay, from, null);
    }, e => fail(my, e.message));
    return;
  }
  launch(my, track, autoplay, from, buffered);
}

function launch(my, track, autoplay, from, buffered) {
  if (track.source === 'local' || buffered) {
    const ms = rise;
    hushOthers('local');
    if (buffered && audio !== buffered.el) {
      audio.pause();
      audio = buffered.el;
    }
    engine = 'local';
    startQuiet(my, localGain(), ms);
    if (!buffered) audio.src = `media/${track.fileId}`;
    else if (track.source === 'youtube') state.format = { codec: buffered.info.codec, kbps: buffered.info.kbps };
    diagnostics.stage(track.source, buffered ? 'prepared' : null);
    beginAt(from);
    if (autoplay) audio.play().catch((e) => { if (e?.name !== 'AbortError') fail(my, "This file couldn't be played."); });
    return;
  }

  if (track.source === 'youtube') {
    if (usesPage(track)) startOnPage(my, track, autoplay, from);
    else startWithDlp(my, track, autoplay, from);
    return;
  }

  if (track.source === 'spotify') {
    startSpotify(my, track, autoplay, from);
    return;
  }

  // Once Apple has refused one explicit song this session it refuses them all, so don't ask again.
  if (track.explicit && appleRefusesExplicit && otherService(track) && !sought.has(track)) {
    hushOthers(null);
    return playElsewhere(my, track, "Apple's servers are blocking explicit songs for your account.", {});
  }

  // MusicKit sounds one song at a time, so across a skip from one of its own the last fades out first.
  const ms = rise;
  const quiet = blend && engine === 'apple' ? appleGain.to(0, blend) : null;
  hushOthers('apple');
  engine = 'apple';
  const music = apple.instance();
  if (!music) {
    fail(my, apple.isEnabled() ? 'Connect Apple Music in Settings to play this song.' : 'Apple Music is turned off in Settings.');
    return;
  }
  wireApple(music);
  // MusicKit doesn't like overlapping queue changes, so quick skips are fed to it one at a time.
  appleChain = appleChain.then(async () => {
    await quiet;
    if (my !== session) return;
    startQuiet(my, appleGain, ms);
    appleBusy = true;
    try {
      const at = from ? Math.max(0, from()) : 0;
      const prepared = applePrepared?.music === music && applePrepared.id === track.appleId
        && music.nowPlayingItem?.id === track.appleId && at <= 0.5 && autoplay;
      applePrepared = null;
      diagnostics.stage('MusicKit', prepared ? 'prepared' : null);
      if (prepared) {
        try { await music.play(); }
        catch { if (my === session) await music.setQueue({ song: track.appleId, startPlaying: true }); }
      } else {
        await music.setQueue({ song: track.appleId, startPlaying: autoplay, ...(at > 0.5 ? { startTime: at } : {}) });
      }
      if (my === session && !autoplay) state.loading = false;
    } catch (e) {
      fail(my, appleMessage(e));
    } finally {
      appleBusy = false;
      if (engine !== 'apple') hushApple();
    }
  });
}

// ---- Spotify songs (Web Playback SDK) -----------------------------------------------------------

let spotifyClock = 0;
let spotifySnap = null; // { positionMs, at, durationMs, paused, trackId }
let spotifyPlayed = -1; // session where Spotify has actually started sounding

function stopSpotifyClock() {
  if (spotifyClock) { clearInterval(spotifyClock); spotifyClock = 0; }
}

function startSpotifyClock() {
  if (spotifyClock) return;
  spotifyClock = setInterval(() => {
    if (engine !== 'spotify' || !spotifySnap || spotifySnap.paused || pausing) return;
    const elapsed = (performance.now() - spotifySnap.at) / 1000;
    const next = Math.min(state.duration || 99999, (spotifySnap.positionMs / 1000) + elapsed);
    state.time = next;
    emit('time');
  }, 250);
}

// A delayed paused/loading event can arrive after the last playing event.
// Read the local SDK without issuing any playback or network commands.
let syncTimer, sdkRevision = 0, acceptedId;
function scheduleSpotifySync(delay) {
  clearTimeout(syncTimer);
  const my = session;
  syncTimer = setTimeout(async () => {
    if (my !== session || engine !== 'spotify' || state.error) return;
    const revision = sdkRevision;
    const snapshot = await spotify.getPlaybackState();
    if (my !== session || revision !== sdkRevision || engine !== 'spotify' || state.error) return;
    if (!pausing && snapshot && matchesSpotifyTrack(snapshot.track_window?.current_track, current(), true)) {
      const playing = !snapshot.paused && !snapshot.loading;
      if (playing !== state.playing || (playing && Math.abs(snapshot.position / 1000 - state.time) > 1)) {
        diagnostics.sdkEvent('panel-resync');
        spotifyEvent({ type: 'state', state: snapshot, polled: true });
        return;
      }
    }
    scheduleSpotifySync(state.loading ? 1000 : 4000);
  }, delay);
}

let nativeIds = [];
let handoff = null;

function startSpotify(my, track, autoplay, from) {
  clearTimeout(syncTimer);
  acceptedId = null;
  const previous = nativeIds;
  const nativeNext = engine === 'spotify' && !from && autoplay && previous[1] === track.spotifyId
    && spotifyPlayed === my - 1 && spotifySnap && !spotifySnap.paused;
  const arrived = handoff;
  handoff = null;
  nativeIds = [];
  const ms = rise;
  const quiet = blend && engine === 'spotify' ? spotifyGain.to(0, blend) : null;
  hushOthers('spotify');
  engine = 'spotify';
  stopSpotifyClock();
  spotifySnap = null;
  if (!spotify.isSignedIn()) {
    fail(my, 'Sign in to Spotify in Settings to play this song.');
    return;
  }
  if (!autoplay) {
    state.loading = false;
    emit('state');
    return;
  }
  const timing = diagnostics.spotifyTiming();
  const valid = () => my === session && engine === 'spotify' && !state.error && !pausing && spotifyPlayed !== my;
  const send = async prepared => {
    if (!valid()) return;
    nativeIds = queueIds(state.queue, state.index, !!from || state.repeat === 'one');
    await spotify.playTrack(nativeIds, from, prepared, timing, valid);
  };
  const observe = () => watchStart({
    valid, read: spotify.getPlaybackState, id: track.spotifyId, timing,
    accept: state => spotifyEvent({ type: 'state', state }),
    retry: async () => {
      const prepared = await spotify.preparePlayback(timing);
      if (!valid()) return;
      const latest = await spotify.getPlaybackState();
      if (!valid()) return;
      if (latest && (!latest.loading || latest.position > 0 || latest.track_window?.current_track?.id !== track.spotifyId)) {
        if (latest.track_window?.current_track?.id === track.spotifyId) spotifyEvent({ type: 'state', state: latest });
        return;
      }
      await send(prepared);
    },
  }).catch(() => {}); // A probe failing must not skip a song.
  if (arrived && arrived.track_window?.current_track?.id === track.spotifyId) {
    nativeIds = previous.slice(1);
    startQuiet(my, spotifyGain, 0);
    diagnostics.stage('Spotify', 'native queue');
    spotifyEvent({ type: 'state', state: arrived });
    if (valid()) observe();
    return;
  }
  const prepare = () => spotify.preparePlayback(timing);
  Promise.all([nativeNext ? spotify.getPlaybackState() : prepare(), quiet]).then(async ([ready]) => {
    if (!valid()) return;
    startQuiet(my, spotifyGain, ms);
    if (nativeNext && ready?.track_window?.current_track?.id === previous[0] && ready.track_window.next_tracks?.[0]?.id === track.spotifyId) {
      nativeIds = previous.slice(1);
      diagnostics.stage('Spotify', 'native skip');
      try { await spotify.nextNative(); }
      catch { if (valid()) await send(await prepare()); }
    } else {
      if (!valid()) return;
      diagnostics.stage('Spotify');
      await send(nativeNext ? await prepare() : ready);
    }
    if (valid()) {
      scheduleSpotifySync(600);
      observe();
    }
  }).catch((e) => {
    if (my === session) fail(my, e?.message || "Spotify couldn't play this song.");
  });
}

spotify.onPlayback(spotifyEvent);
function spotifyEvent(ev) {
  const track = current();
  if (engine !== 'spotify' || track?.source !== 'spotify') return;
  if (ev.type === 'error') return fail(session, ev.message || "Spotify couldn't play this song.");
  if (ev.type !== 'state' || !ev.state) return;

  const s = ev.state;
  const item = s.track_window?.current_track;
  if (!item) return;
  const curId = item.id;
  if (!(acceptedId && acceptedId === curId) && !matchesSpotifyTrack(item, track, ev.polled)) {
    // Spotify moved on from our track on its own, or an older track state arrived late.
    if (spotifyPlayed === session && s.track_window?.previous_tracks?.some(t => matchesSpotifyTrack(t, track) || (acceptedId && t.id === acceptedId))) {
      stopSpotifyClock();
      if (nativeIds[1] === curId && state.queue[state.index + 1]?.spotifyId === curId && state.repeat !== 'one') {
        handoff = s;
      } else {
        spotify.pausePlayback();
      }
      finished();
      if (handoff) { handoff = null; spotify.pausePlayback(); }
    }
    return;
  }

  ++sdkRevision;
  acceptedId = curId;
  scheduleSpotifySync(s.paused || s.loading ? 650 : 4000);
  const prev = spotifySnap;
  const dur = (s.duration || 0) / 1000;
  if (dur > 0) state.duration = dur;

  // A transient reset to zero during buffering is not an end-of-track signal.
  if (spotifyPlayed === session && !pausing && spotifyEnded(prev, s, s.duration || prev?.durationMs)) {
    stopSpotifyClock();
    spotifySnap = { positionMs: 0, at: performance.now(), durationMs: s.duration || 0, paused: true, trackId: curId };
    finished();
    return;
  }

  spotifySnap = { positionMs: s.position || 0, at: performance.now(), durationMs: s.duration || 0, paused: !!s.paused, trackId: curId };
  if (pausing) return;

  const playing = !s.paused && !s.loading;
  if (playing && spotifyPlayed !== session) {
    spotifyPlayed = session;
    failures = 0;
    sounding(spotifyGain);
  }
  const loading = !!s.loading || (s.paused && spotifyPlayed !== session && state.loading);
  if (loading && !state.loading && state.playing) diagnostics.waiting();
  const changed = playing !== state.playing || loading !== state.loading;
  state.playing = playing;
  state.loading = loading;
  if (playing) { state.error = null; startSpotifyClock(); } else stopSpotifyClock();
  state.time = (s.position || 0) / 1000;
  if (changed) emit('state');
  emit('time');
}

// ---- YouTube songs ------------------------------------------------------------------------------

const PAGE_WAIT = 12000;      // how long the site's player gets to start a song before yt-dlp is asked instead
const notOnPage = new WeakSet(); // songs the site's player couldn't play this session
let pagePlayed = -1;          // the session whose song the site's player has got going
let pageTimer = 0;
// The site plays at the quality set in the account. Tint sets that to High, but a page that was
// already loading can miss the change, so one that plays below it is loaded afresh once, between songs.
const HIGH_KBPS = 200;
let reloadPage = false;
let reloadedPage = false;

/**
 * The site's own player is used when Tint is signed in to Google with Premium. Signed out or
 * without Premium the site plays adverts, so yt-dlp (when there is one) plays the song instead.
 */
const usesPage = (track) => prefs.youtubePlayer !== 'ytdlp' && youtube.isSignedIn() && !youtube.isExpired() && !!window.chrome?.webview
  && !notOnPage.has(track) && !(youtube.getsAdverts() && youtube.getStatus()?.tool);

const preload = createPreloader(players, () => audio, youtube.stream, usesPage, youtube.warm, spotify.warm);
const predictions = new WeakMap();
export function predict(placeholder, track) {
  predictions.set(placeholder, track);
  if (state.playing && state.queue.slice(state.index + 1, state.index + 3).includes(placeholder)) prepareNext();
}

function prepareNext() {
  const tracks = state.queue.slice(state.index + 1, state.index + 3);
  if (tracks[0]?.source !== 'together') {
    if (state.repeat === 'one') tracks.splice(0, 2, current());
    else if (!tracks.length && state.repeat === 'all') tracks.push(state.queue[0]);
  }
  const spareBusy = players.some(p => p !== audio && !p.paused);
  const next = tracks.map(t => predictions.get(t) || t);
  preload.plan(next, spareBusy ? (prefs.crossfadeMs || 0) + 100 : 250);
  // Only stage a paused MusicKit queue when another engine owns playback.
  // A live MusicKit queue must never be displaced by a prediction.
  clearTimeout(appleTimer);
  const id = next[0]?.appleId;
  const my = session;
  if (id && engine !== 'apple' && next[0].playable !== false) {
    appleTimer = setTimeout(() => {
      appleChain = appleChain.then(async () => {
        const music = apple.instance();
        if (my !== session || !state.playing || !music?.isAuthorized || music.isPlaying) return;
        applePrepared = null;
        try {
          await music.setQueue({ song: id, startPlaying: false });
          applePrepared = { id, music };
        } catch { /* Retry normally if the song is selected. */ }
      });
    }, (prefs.crossfadeMs || 0) + 500);
  }
}

let preparedSession = -1;
on(kind => {
  if (kind === 'state' && state.playing && !state.loading) {
    diagnostics.playing();
    if (preparedSession === session) return;
    preparedSession = session;
    prepareNext();
  } else if (state.playing && (kind === 'queue' || kind === 'modes')) prepareNext();
});

let pageStart;
let signedOutTold = false;

/** The site's player played an advert (signed out, or no Premium): say so once, and look again at the sign-in. */
function signedOut() {
  if (!signedOutTold) {
    signedOutTold = true;
    toast("YouTube's player started an advert, so songs come through yt-dlp from now on, without adverts. With Premium, signing in to Google again in Settings brings the player back.", { ms: 9000, icon: 'alert' });
  }
  youtube.init();
}

function startOnPage(my, track, autoplay, from) {
  pageStart = { autoplay, from };
  const ms = rise;
  hushOthers('page');
  engine = 'page';
  clearTimeout(pageTimer);
  const again = reloadPage;
  reloadPage = false;
  youtube.openPage({ again }).then((open) => {
    if (my !== session) return;
    if (!open) return leavePage(my, track);
    tellPage({ do: 'volume', level: state.muted ? 0 : state.volume });
    diagnostics.stage('YouTube page');
    tellPage({ do: 'load', id: track.youtubeId, fade: ms, autoplay: pageStart.autoplay, at: from ? Math.max(0, from()) : 0 });
    pageTimer = setTimeout(() => { if (pagePlayed !== my) leavePage(my, track); }, PAGE_WAIT);
  });
}

/** The site's player didn't manage this song, so it is fetched the slower way. */
function leavePage(my, track) {
  if (my !== session || engine !== 'page') return;
  notOnPage.add(track);
  youtube.forgetPage(); // in case the page itself has gone, the next song opens it afresh
  startWithDlp(my, track, pageStart.autoplay, pageStart.from);
}

window.chrome?.webview?.addEventListener('message', ({ data }) => {
  const track = current();
  if (!data || typeof data !== 'object' || engine !== 'page' || track?.source !== 'youtube' || data.id !== track.youtubeId) return;
  if (data.is === 'ended') return finished();
  if (data.is === 'error') return leavePage(session, track);
  if (data.is === 'advert') { youtube.sawAdvert(); signedOut(); return leavePage(session, track); }
  if (data.is !== 'state') return;

  if (data.state === 'paused' && !pageStart.autoplay) {
    pagePlayed = session;
    clearTimeout(pageTimer);
  }
  if (data.state === 'playing' && pagePlayed !== session) {
    const at = pageStart.from?.();
    if (at > 0.5 && Math.abs(at - data.time) > 0.75) tellPage({ do: 'seek', at });
    pagePlayed = session;
    failures = 0;
  }
  // Until the song has started, the player's own "paused" is only it getting ready.
  const playing = data.state === 'playing';
  const loading = data.state === 'loading' || (data.state === 'paused' && pagePlayed !== session);
  const format = data.format || state.format;
  if (data.format && data.format.kbps < HIGH_KBPS && !reloadedPage) reloadPage = reloadedPage = true;
  if (loading && !state.loading && state.playing) diagnostics.waiting();
  const changed = playing !== state.playing || loading !== state.loading || format?.kbps !== state.format?.kbps || format?.codec !== state.format?.codec;
  state.playing = playing;
  state.loading = loading;
  state.format = format;
  if (playing) state.error = null;
  if (data.duration > 0) state.duration = data.duration;
  state.time = Number(data.time) || 0;
  if (changed) emit('state');
  emit('time');
});

/** Sets where the audio element begins, for a song started partway through. */
function beginAt(from) {
  const at = from ? Math.max(0, from()) : 0;
  if (at > 0.5) {
    audio.currentTime = at;
    state.time = at;
  }
}

function startWithDlp(my, track, autoplay, from = null) {
  const ms = rise;
  hushOthers('local');
  engine = 'local';
  startQuiet(my, localGain(), ms);
  // Finding the audio takes a few seconds. The last song mustn't carry on, or come back, meanwhile.
  audio.removeAttribute('src');
  audio.load();
  youtube.stream(track.youtubeId).then((found) => {
    if (my !== session) return;
    state.format = { codec: found.codec, kbps: found.kbps };
    diagnostics.stage('yt-dlp', found.cached ? 'URL reused' : 'new URL');
    audio.src = found.url;
    beginAt(from);
    if (autoplay) audio.play().catch((e) => { if (e?.name !== 'AbortError') fail(my, "YouTube's audio for this song wouldn't play."); });
    else state.loading = false;
    emit('state');
    // When YouTube turns the connection away, trying the next song would only knock again.
  }, (e) => fail(my, e?.message || "This song couldn't be fetched from YouTube.", { skip: !e?.refused }));
}

function appleMessage(e) {
  const text = e?.message || e?.errorCode || String(e);
  if (e?.errorCode === 'CONTENT_RESTRICTED') {
    // Two separate locks give this same error: the player's own switch, and Apple's account setting.
    if (apple.explicitAllowed()) appleRefusesExplicit = true;
    return apple.explicitAllowed()
      ? "Apple's servers are blocking explicit songs for your account. Settings, under Apple Music, lists what to try."
      : 'Explicit songs are switched off. You can allow them in Settings, under Apple Music.';
  }
  if (/CONTENT_UNAVAILABLE/i.test(e?.errorCode || text)) return "This song isn't available in your region.";
  if (/AUTHORIZATION|SUBSCRIPTION|TOKEN/i.test(text)) return 'Apple Music needs you to sign in again (Settings).';
  if (/NETWORK/i.test(text)) return "Can't reach Apple Music. Check your internet connection.";
  return `Apple Music couldn't play this song (${text}).`;
}

function wireApple(music) {
  if (appleWired === music) return;
  appleWired = music;
  const S = window.MusicKit.PlaybackStates;
  appleGain.apply();

  music.addEventListener('playbackStateDidChange', ({ state: s }) => {
    if (engine !== 'apple') return;
    if (s === S.ended || s === S.completed) {
      if (!appleBusy) finished();
      return;
    }
    if (pausing) return; // still sounding while it fades, but as far as anyone can tell it has paused
    // While a song is being put in, MusicKit passes through "paused" and "stopped" on its way to
    // playing. That isn't a pause anyone made (and Music Together would tell the others it was).
    if (appleBusy && state.loading && s !== S.playing) return;
    if (state.playing && (s === S.waiting || s === S.stalled)) diagnostics.waiting();
    state.playing = s === S.playing;
    state.loading = s === S.loading || s === S.waiting || s === S.stalled || s === S.seeking;
    if (state.playing) { failures = 0; state.error = null; sounding(appleGain); }
    emit('state');
  });

  music.addEventListener('playbackTimeDidChange', () => {
    if (engine !== 'apple') return;
    // MusicKit's own time is in whole seconds; the element it plays through knows the fraction.
    const el = document.getElementById('apple-music-player');
    const exact = el && !el.paused ? el.currentTime : NaN;
    state.time = Number.isFinite(exact) && Math.abs(exact - (music.currentPlaybackTime || 0)) < 2 ? exact : music.currentPlaybackTime || 0;
    state.duration = music.currentPlaybackDuration || state.duration;
    emit('time');
  });

  music.addEventListener('mediaPlaybackError', (e) => {
    if (engine === 'apple') fail(session, appleMessage(e));
  });
}

// ---- local engine events ------------------------------------------------------------------------

/** Listens to both elements, but only hears from the one playing the current song. */
const onAudio = (name, fn) => players.forEach((el) => el.addEventListener(name, () => { if (el === audio && engine === 'local') fn(); }));

onAudio('loadeddata', diagnostics.mediaReady);
onAudio('playing', () => {
  failures = 0;
  state.playing = true; state.loading = false; state.error = null;
  sounding(localGain());
  emit('state');
});
onAudio('pause', () => {
  if (audio.ended) return;
  state.playing = false;
  emit('state');
});
onAudio('waiting', () => {
  diagnostics.waiting();
  state.loading = true;
  emit('state');
});
onAudio('timeupdate', () => {
  state.time = audio.currentTime;
  emit('time');
});
onAudio('durationchange', () => {
  if (!Number.isFinite(audio.duration)) return;
  state.duration = audio.duration;
  emit('time');
});
onAudio('ended', () => finished());
onAudio('error', () => {
  if (!audio.getAttribute('src')) return;
  if (current()?.source === 'youtube') refetch();
  else fail(session, "This file couldn't be played. It may have moved, or be in a format Windows can't decode.");
});

let refetched = -1;

/** A YouTube address stops working after a few hours. Get a new one, once, and pick up where it was. */
function refetch() {
  const my = session;
  if (refetched === my) return fail(my, "YouTube's audio for this song wouldn't play.");
  refetched = my;
  const at = state.time;
  const resume = state.playing || state.loading;
  state.loading = resume;
  emit('state');
  youtube.stream(current().youtubeId, { fresh: true }).then((found) => {
    if (my !== session) return;
    state.format = { codec: found.codec, kbps: found.kbps };
    audio.src = found.url;
    audio.currentTime = at;
    if (resume) audio.play().catch(() => {});
    else state.loading = false;
    emit('state');
  }, (e) => fail(my, e?.message || "This song couldn't be fetched from YouTube."));
}

// ---- moving through the queue -------------------------------------------------------------------

let finishedSession = -1;

/** The current song reached its end on its own. */
function finished() {
  if (finishedSession === session) return;
  finishedSession = session;
  advance(true);
}

function advance(auto, trigger = auto ? 'automatic' : 'manual') {
  if (guarded(auto ? 'ended' : 'advance')) {
    if (auto) {
      state.playing = false;
      state.loading = false;
      emit('state');
    }
    return;
  }
  if (auto && state.repeat === 'one') return start(state.index, { trigger: 'automatic' });
  let next = state.index + 1;
  if (next >= state.queue.length) {
    if (state.repeat !== 'all' || !state.queue.length) {
      if (auto) {
        state.playing = false;
        state.loading = false;
        state.time = 0;
        emit('state');
        emit('time');
      }
      return;
    }
    next = 0;
  }
  start(next, { skip: !auto, trigger });
}

export function next() {
  if (guarded('next')) return;
  advance(false);
}

export function prev() {
  if (guarded('prev')) return;
  if (state.time > 3 || state.index <= 0) return seek(0);
  start(state.index - 1, { skip: true });
}

export function toggle() {
  if (guarded('toggle')) return;
  const track = current();
  if (!track) return;
  if (!engine || state.error) return start(state.index, { fadeUp: true });
  const ms = prefs.pauseFadeMs || 0;
  if (engine === 'page') {
    pageStart.autoplay = !(state.playing || state.loading);
    return tellPage({ do: pageStart.autoplay ? 'play' : 'pause', fade: ms });
  }

  if (engine === 'spotify') {
    if (state.playing && !pausing) {
      const my = session;
      pausing = true;
      state.playing = false;
      stopSpotifyClock();
      emit('state');
      spotifyGain.to(0, ms).then((done) => {
        if (!done || my !== session || !pausing) return;
        pausing = false;
        spotify.pausePlayback();
      });
    } else if (pausing) {
      pausing = false;
      state.playing = true;
      startSpotifyClock();
      emit('state');
      spotifyGain.to(1, ms);
    } else if (spotifyPlayed !== session) {
      start(state.index, { fadeUp: true });
    } else {
      startQuiet(session, spotifyGain, ms);
      spotify.resumePlayback();
      spotifyGain.to(1, ms);
    }
    return;
  }

  const music = apple.instance();
  if (engine === 'apple' && !music) return;
  const local = engine === 'local';
  const gain = local ? localGain() : appleGain;
  if (local ? !audio.paused && !pausing : state.playing) {
    // Shown as paused straight away; the engine itself is paused once the fade is over.
    const my = session;
    pausing = true;
    state.playing = false;
    emit('state');
    gain.to(0, ms).then((done) => {
      if (!done || my !== session || !pausing) return;
      pausing = false;
      if (local) audio.pause();
      else music.pause()?.catch?.(() => {});
    });
  } else if (pausing) {
    // Played again before the pause took hold: it never stopped, so it only needs to come back up.
    pausing = false;
    state.playing = true;
    emit('state');
    gain.to(1, ms);
  } else {
    startQuiet(session, gain, ms);
    if (local) audio.play().catch(() => {});
    else music.play()?.catch?.((e) => fail(session, appleMessage(e)));
  }
}

export function seek(seconds) {
  if (guarded('seek', seconds)) return;
  seconds = Math.max(0, Math.min(seconds, Math.max(0, state.duration - 0.25)));
  if (engine === 'local') audio.currentTime = seconds;
  else if (engine === 'page') tellPage({ do: 'seek', at: seconds });
  else if (engine === 'spotify') {
    spotify.seekPlayback(seconds);
    if (spotifySnap) { spotifySnap.positionMs = seconds * 1000; spotifySnap.at = performance.now(); }
  }
  else if (engine === 'apple') apple.instance()?.seekToTime(seconds)?.catch?.(() => {});
  state.time = seconds;
  emit('time');
  emit('seek');
}

export function jumpTo(index) {
  if (guarded('jump', state.queue[index])) return;
  if (index >= 0 && index < state.queue.length) start(index, { skip: true });
}

// ---- building the queue -------------------------------------------------------------------------

/** Replaces the queue with `tracks` and plays from `startIndex` (or only loads it, without `autoplay`). */
export function playList(tracks, startIndex = 0, { shuffle = null, autoplay = true, from = null } = {}) {
  if (guarded('playList', tracks, startIndex)) return;
  const wanted = tracks[startIndex];
  tracks = tracks.filter((t) => t.playable !== false || t === wanted);
  if (!tracks.length) return;
  if (shuffle !== null && shuffle !== state.shuffle) {
    state.shuffle = shuffle;
    emit('modes');
  }
  const first = wanted || tracks[0];
  failures = 0;
  if (state.shuffle) {
    order.original = tracks.slice();
    const rest = tracks.filter((t) => t !== first);
    const lead = shuffle === true ? shuffled(tracks) : [first, ...shuffled(rest)];
    state.queue = lead;
    emit('queue');
    start(0, { skip: true, autoplay, from });
  } else {
    order.original = null;
    state.queue = tracks.slice();
    emit('queue');
    start(tracks.indexOf(first), { skip: true, autoplay, from });
  }
}

export function setVolume(volume, { muted = false } = {}) {
  state.volume = Math.max(0, Math.min(1, volume));
  state.muted = muted;
  for (const gain of gains.values()) gain.apply();
  appleGain.apply();
  spotifyGain.apply();
  if (engine === 'page') tellPage({ do: 'volume', level: level() });
  emit('volume');
  save();
}

// ---- Music Together ----------------------------------------------------------------------------
// While listening along to someone else's session, together.js decides what the controls do:
// `guard(action, ...details)` answers true when it has dealt with the action itself.

let guard = null;
let hostRoute = null;
let arrangeUpcoming = null;
export function setGuard(fn, route, arrange) {
  guard = fn;
  hostRoute = route;
  arrangeUpcoming = arrange;
}
export function routeCurrent() {
  const at = state.time;
  start(state.index, { autoplay: state.playing || state.loading, from: () => at });
}
const guarded = (action, ...details) => !!guard?.(action, ...details);

/** Stops whatever is sounding, without moving through the queue. */
export function halt() {
  clearTimeout(appleTimer);
  preload.cancel();
  ++session; // a song still starting gives up
  blend = 0;
  pausing = false;
  clearTimeout(pageTimer);
  hushOthers(null);
  engine = null;
  state.playing = false;
  state.loading = false;
  emit('state');
}

/** What the queue and modes are now, to put back later with reinstate(). */
export function snapshot() {
  return { queue: state.queue.slice(), index: state.index, shuffle: state.shuffle, repeat: state.repeat, unshuffled: order.original?.slice() || null };
}

/** Puts back a snapshot(), stopped on the song that was current then. */
export function reinstate(snap) {
  halt();
  state.queue = snap.queue;
  state.index = snap.index;
  state.shuffle = snap.shuffle;
  state.repeat = snap.repeat;
  order.original = snap.unshuffled;
  state.time = 0;
  state.error = null;
  state.duration = current()?.duration || 0;
  emit('queue'); emit('track'); emit('modes'); emit('time');
  save();
}

export const { playNext, addToQueue, removeAt, clearUpcoming, setShuffle, cycleRepeat, replaceUpcoming } =
  queueControls({ state, order, guarded, current, emit, save, playList, arrangeUpcoming: () => arrangeUpcoming?.() });

// ---- window title -------------------------------------------------------------------------------

on((kind) => {
  if (kind === 'track' || kind === 'state') {
    const track = current();
    document.title = track && state.playing ? `${track.title} – ${track.artist}` : 'Tint';
  }
});

// ---- remembering between launches ---------------------------------------------------------------

const STORE = 'tint.player';
let saveTimer = 0;

function save() {
  // Listening along, the queue is someone else's: what was saved before stays saved.
  if (guarded('save')) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // Keep the saved queue to a sensible size around the current song.
    const from = Math.max(0, state.index - 50);
    const queue = state.queue.slice(from, from + 500).map(({ haystack, ...rest }) => rest);
    try {
      localStorage.setItem(STORE, JSON.stringify({
        queue, index: state.index - from, shuffle: state.shuffle, repeat: state.repeat, volume: state.volume, muted: state.muted,
      }));
    } catch { /* storage full or unavailable: nothing to remember this time */ }
  }, 400);
}

/** Brings back the last queue, paused on the song that was current. */
export function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (saved) {
      state.shuffle = !!saved.shuffle;
      state.repeat = ['off', 'all', 'one'].includes(saved.repeat) ? saved.repeat : 'off';
      state.volume = typeof saved.volume === 'number' ? saved.volume : 0.8;
      state.muted = !!saved.muted;
      if (Array.isArray(saved.queue) && saved.queue.length) {
        state.queue = saved.queue;
        state.index = Math.max(0, Math.min(saved.index ?? 0, saved.queue.length - 1));
        state.duration = current()?.duration || 0;
      }
    }
  } catch { /* a damaged save is just ignored */ }
  for (const gain of gains.values()) gain.apply();
  spotifyGain.apply();
  emit('queue'); emit('track'); emit('modes'); emit('volume'); emit('state');
}
