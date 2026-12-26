// Music Together: listening along with friends on other PCs, at the same moment, each through the
// services they have. One person hosts: whatever they play, everyone in the session hears. The
// others (guests) add songs to the host's queue. It is a Jam: by default the songs coming up take
// turns between the people who added them, and everyone can play, pause and skip; the host can
// turn either off.
//
// A song travels as a description: title, artist, length, its ISRC when known, and its id on the
// service it came from. Try the listener's main service first, including a catalog search.
// Then prefer direct IDs, a matching local file, and finally searches on the remaining services.
// When none of those has it, that guest sits the song out and joins in again with the next one.
//
// Keeping in time: the host says where it is in the song and when it said so (by its clock). Each
// guest works out how far its clock is from the host's (by pinging it, as NTP does), so it knows
// where the host is right now, and jumps there when it has drifted more than a moment away.

import * as diagnostics from './diagnostics.js';
import * as player from './player.js';
import * as apple from './apple.js';
import * as youtube from './youtube.js';
import * as spotify from './spotify.js';
import { local, refresh as refreshLocal } from './library.js';
import { prefs, onChange as onPrefs } from './prefs.js';
import { bestMatch } from './match.js';
import { toast } from './ui.js';
import { openRoom, newCode, codeIn } from './relay.js';
import { createMatchFiles } from './match-file.js';
import * as update from './update.js';

const NAME_KEY = 'tint.together.name';
const JAM_KEY = 'tint.together.jam';
const RESUME_KEY = 'tint.together.resume';
const RESUME_MAX_MS = 3 * 60 * 1000;
const MATCH_STEP = 10;
const MATCH_MAX_PER_PERSON = 50;
const MATCH_MAX_TOTAL = 100;
const UPCOMING = 25;       // how many of the host's next songs are shared
const BEAT_MS = 6000;      // how often the host says where it is, even when nothing changed
const HELLO_MS = 20000;    // how often a guest says it is still there
const GONE_MS = 65000;     // a guest not heard from in this long has left
const JOIN_WAIT_MS = 20000;
const HOST_QUIET_MS = 25000;
const HOST_FAILOVER_MS = 35000;
const HOST_GONE_MS = 180000;
const PING_MS = 30000;
const DRIFT = 0.7;         // seconds out of step before a guest jumps to where the host is
const SETTLE_MS = 4000;    // after a jump, how long before checking again
const START_GRACE_MS = 10000; // a song still starting isn't nudged to play for this long
const TRANSIT_GUESS_MS = 400; // how long a message takes through a relay, until pings have measured it

// How far ahead of the host a start or a jump should aim, for the time each service takes to begin
// sounding from there. First guesses (measured on a fast connection); each start or jump then
// corrects the next by how far off it landed.
const LEAD = {
  start: { local: 0.15, youtube: 0.6, apple: 2.0, spotify: 1.8 },
  seek: { local: 0.05, youtube: 0.4, apple: 0.5, spotify: 0.5 },
};
let lead = structuredClone(LEAD);

const SERVICE_NAMES = { apple: 'Apple Music', youtube: 'YouTube Music', spotify: 'Spotify', pc: 'this PC' };

/**
 * Everything the Music Together page shows. `role`: null, 'joining', 'host' or 'guest'.
 * `people`: everyone else in the session, as [{ id, name, services, host }].
 * `now` (guest): the host's song and how this PC is playing it ({ via, service } or null while it is being looked for).
 */
export const session = {
  role: null,
  code: null,
  relays: 0,
  people: [],
  hostName: '',
  hostQuiet: false,
  now: null,
  upcoming: [],
  via: null,
  detached: false,
  waiting: false,
  jam: { turns: true, open: false }, // how the host runs it: songs take turns; guests can steer
};

const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const changed = () => listeners.forEach((fn) => fn());

let room = null;
let timers = [];
let inside = false; // Music Together itself is working the player, so the guard lets it through
let restarting = false;

/** Does `fn` with the player, past the guard that stops a guest's own controls. */
function quietly(fn) {
  inside = true;
  try { return fn(); } finally { inside = false; }
}

// ---- who this is --------------------------------------------------------------------------------

export function myName() {
  try {
    const saved = localStorage.getItem(NAME_KEY);
    if (saved) return saved;
  } catch { /* no storage: fall through */ }
  return spotify.getStatus()?.user || '';
}

export function setMyName(name) {
  try { localStorage.setItem(NAME_KEY, clip(name, 40)); } catch { /* not remembered this time */ }
}

const shownName = () => myName().trim() || 'A friend';

/** The services this PC can play from, best first (the main service leads). */
function services() {
  // Spotify plays on one device per account at a time: sharing the host's account, the two would
  // keep stopping each other, so a guest leaves Spotify to the host.
  // Spotify lets other apps play only for Premium accounts; a free one can't sound a song here.
  const spotifyPlays = spotify.isSignedIn() && spotify.getStatus()?.premium !== false;
  const have = { apple: prefs.mainService !== 'spotify' && apple.isSignedIn(), spotify: spotifyPlays && !sameSpotify, youtube: youtube.isReady() };
  return [prefs.mainService, 'apple', 'spotify', 'youtube'].filter((s, i, all) => have[s] && all.indexOf(s) === i);
}

const servicesShown = () => [...services(), ...(local.tracks.length ? ['pc'] : [])];

let sameSpotify = false;
let spotifyTag = null; // this PC's Spotify account, as a tag only meaningful within this session

async function tagSpotify(code) {
  const id = spotify.isSignedIn() && spotify.getStatus()?.userId;
  if (!id) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`tint-together/spotify/${code}/${id}`));
  return Array.from(new Uint8Array(bytes).slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- songs on the wire --------------------------------------------------------------------------

const clip = (text, max = 300) => String(text ?? '').slice(0, max);
const ID = {
  apple: /^\d{1,15}$/,
  youtube: /^[\w-]{11}$/,
  spotify: /^[A-Za-z0-9]{22}$/,
  isrc: /^[A-Z0-9]{12}$/i,
};
const valid = (kind, value) => (typeof value === 'string' && ID[kind].test(value) ? value : undefined);

/** A song as sent to the others: enough to find it anywhere, nothing that only makes sense on this PC. */
function toWire(track) {
  if (!track) return null;
  const url = track.art?.url;
  return {
    key: clip(track.id, 120),
    title: clip(track.title),
    artist: clip(track.artist),
    album: clip(track.album),
    duration: Math.round((track.duration || 0) * 10) / 10,
    explicit: !!track.explicit,
    isrc: valid('isrc', track.isrc),
    from: track.source,
    apple: valid('apple', track.appleId),
    youtube: valid('youtube', track.youtubeId),
    spotify: valid('spotify', track.spotifyId),
    // Covers of files on this PC are served by this PC alone, so those go without.
    art: typeof url === 'string' && url.startsWith('https://') ? { url: clip(url, 600), bg: clip(track.art.bg, 12), fg: clip(track.art.fg, 12) } : null,
  };
}

/** A song that came over the wire, checked and tidied, since anyone holding the code can send anything. */
function fromWire(w) {
  if (!w || typeof w !== 'object' || !w.title) return null;
  const url = w.art?.url;
  return {
    key: clip(w.key, 120),
    title: clip(w.title),
    artist: clip(w.artist),
    album: clip(w.album),
    duration: Number(w.duration) > 0 ? Math.min(Number(w.duration), 36000) : 0,
    explicit: !!w.explicit,
    isrc: valid('isrc', w.isrc) || null,
    from: ['apple', 'youtube', 'spotify', 'local'].includes(w.from) ? w.from : 'other',
    apple: valid('apple', w.apple),
    youtube: valid('youtube', w.youtube),
    spotify: valid('spotify', w.spotify),
    by: w.by ? clip(w.by, 80) : undefined,
    art: typeof url === 'string' && url.startsWith('https://') ? { url: clip(url, 600), bg: clip(w.art.bg, 12), fg: clip(w.art.fg, 12) } : null,
  };
}

/** What the queue shows for one of the host's songs still to come (never played as it is). */
function placeholder(w, index) {
  const item = {
    id: 'together:' + w.key, source: 'together', title: w.title, artist: w.artist, album: w.album,
    duration: w.duration, art: w.art, explicit: w.explicit, by: w.by,
  };
  if (index < 2) resolve(w).then(result => {
    if (result && session.role === 'guest') player.predict(item, result.track);
  });
  return item;
}

// The host's songs carry their ISRC when the service said it. Songs saved before Tint kept it (or
// added from somewhere that leaves it out) are asked about, since it is what finds the same
// recording on another service most surely.
const isrcAsked = new Map(); // track id -> Promise
function withIsrc(track) {
  if (!track || track.isrc || !['apple', 'spotify'].includes(track.source)) return Promise.resolve();
  if (!isrcAsked.has(track.id)) {
    const ask = track.source === 'apple' ? apple.isrcOf(track.appleId) : spotify.isrcOf(track.spotifyId);
    if (isrcAsked.size >= 256) isrcAsked.delete(isrcAsked.keys().next().value);
    const pending = ask.catch(() => null).then(isrc => {
      if (isrc) track.isrc = isrc;
      else if (isrcAsked.get(track.id) === pending) isrcAsked.delete(track.id);
    });
    isrcAsked.set(track.id, pending);
  }
  return isrcAsked.get(track.id);
}

const found = new Map(); // a song's description -> Promise of { track, via, service } or null

/** How this PC can play a song described on the wire (see the top of this file), or null. */
function resolve(w) {
  const order = services();
  const main = prefs.mainService;
  const key = [main, order.join(','), w.from, w.apple, w.youtube, w.spotify, w.isrc, w.title, w.artist, w.duration].join('\u0001');
  let entry = found.get(key);
  if (entry && entry.until > performance.now()) {
    found.delete(key);
    found.set(key, entry);
    return entry.promise;
  }
  if (found.size >= 256) found.delete(found.keys().next().value);
  entry = { until: Infinity, promise: look(w, main, order).catch(() => null).then(result => {
    if (!result) entry.until = performance.now() + 30000;
    return result;
  }) };
  found.set(key, entry);
  return entry.promise;
}

async function look(w, main, order) {
  const base = {
    title: w.title, artist: w.artist, album: w.album, duration: w.duration, explicit: w.explicit,
    isrc: w.isrc, art: w.art, playable: true, trackNo: 0, discNo: 1,
  };
  const finders = { apple, spotify, youtube };
  const direct = service => {
    const id = w[service];
    if (!id) return null;
    const prefix = { apple: 'a:', spotify: 's:', youtube: 'y:' }[service];
    return { via: 'same', service, track: { ...base, id: prefix + id, source: service, [service + 'Id']: id } };
  };
  const search = async service => {
    let track = await finders[service].findSong(base).catch(() => null);
    if (service === 'spotify' && !track) {
      const title = base.title.replace(/\s*[(\[]feat\.?\s+[^)\]]+[)\]]/ig, '').trim();
      if (title && title !== base.title) {
        track = await spotify.findSong({ ...base, title, isrc: null }).catch(() => null);
      }
    }
    return track && track.playable !== false ? { via: 'match', service, track } : null;
  };
  const fileMatch = () => {
    const track = bestMatch(w, local.tracks.filter(t => t.playable !== false));
    return track && { via: 'file', service: 'pc', track };
  };
  if (main === 'pc') {
    const file = fileMatch();
    if (file) return file;
  } else if (order.includes(main)) {
    const preferred = direct(main) || await search(main);
    if (preferred || main === 'spotify') return preferred;
  }
  const others = order.filter(service => service !== main);
  for (const service of others) {
    const exact = direct(service);
    if (exact) return exact;
  }
  if (main !== 'pc') {
    const file = fileMatch();
    if (file) return file;
  }
  for (const service of others) {
    const match = await search(service);
    if (match) return match;
  }
  return null;
}

// ---- clocks and positions -----------------------------------------------------------------------

// Where the player is, worked out between its reports (it reports a few times a second at most).
// Counted on from the last report only while it was playing then, so a pause doesn't add its length.
let mark = { time: 0, at: 0, running: false };
const remark = () => { mark = { time: player.state.time, at: performance.now(), running: player.state.playing }; };
const position = () => mark.time + (mark.running ? (performance.now() - mark.at) / 1000 : 0);

// The host's clock minus this PC's, from the ping with the quickest round trip lately.
let offset = 0;
let samples = [];

// ---- the room -----------------------------------------------------------------------------------

// Tint Match is opt-in. Only a sample travels to the room, never a file path or the library.
const matchPicks = new Map();
const pickOwners = new WeakMap(); // a pick object -> the peer id that offered it
let matchJob = null;
let matchFiles = null;
let fileQueue = Promise.resolve();

const normPick = text => (text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export const pickKey = song => normPick(song?.title) + '/' + normPick(song?.artist);

function contributors() {
  return everyone().map(p => ({ ...p, key: p.host ? (p.me ? room?.me : hostId) : p.id }))
    .filter(p => matchPicks.has(p.key)).sort((a, b) => a.key.localeCompare(b.key));
}

export function matchStatus() {
  const people = contributors();
  const mine = matchPicks.get(room?.me) || [];
  return {
    names: people.map(p => p.name),
    people: people.map(p => ({ name: p.name, count: matchPicks.get(p.key)?.length || 0 })),
    myCount: mine.length,
    maxPerPerson: MATCH_MAX_PER_PERSON,
    canAddMore: mine.length > 0 && mine.length < MATCH_MAX_PER_PERSON,
    shared: matchPicks.has(room?.me),
    busy: !!matchJob,
  };
}

/** Every song key currently offered in the Jam Match, across all contributors. */
export function matchPickKeys() {
  const keys = new Set();
  for (const p of contributors()) {
    for (const song of matchPicks.get(p.key) || []) keys.add(pickKey(song));
  }
  return keys;
}

function dedupePicks(existing, incoming, limit = MATCH_MAX_PER_PERSON) {
  const seen = new Set();
  const out = [];
  for (const s of [...existing, ...incoming]) {
    if (!s || out.length >= limit) continue;
    const key = pickKey(s);
    if (seen.has(key) || (s.isrc && seen.has(s.isrc))) continue;
    seen.add(key);
    if (s.isrc) seen.add(s.isrc);
    out.push(s);
  }
  return out;
}

function receivePicks(message, from) {
  if (!Array.isArray(message.songs) || !(from === hostId || session.people.some(p => p.id === from))) return;
  const songs = message.songs.slice(0, MATCH_STEP).map(fromWire).filter(Boolean);
  if (!songs.length) return;
  for (const song of songs) pickOwners.set(song, from);
  if (message.mode === 'add') {
    const prev = matchPicks.get(from) || [];
    matchPicks.set(from, dedupePicks(prev, songs, MATCH_MAX_PER_PERSON));
  } else {
    matchPicks.set(from, dedupePicks([], songs, MATCH_MAX_PER_PERSON));
  }
  changed();
}

function wirePick(track) {
  const wire = toWire(track);
  delete wire.key;
  delete wire.art;
  return wire;
}

export async function sharePicks(tracks, { more = false } = {}) {
  const active = room;
  if (!active || everyone().length < 2) throw new Error('Wait for another listener to join.');
  const existing = matchPicks.get(active.me) || [];
  for (const s of existing) pickOwners.set(s, active.me);
  if (more) {
    if (existing.length >= MATCH_MAX_PER_PERSON) throw new Error(`You've already shared ${MATCH_MAX_PER_PERSON} songs.`);
    const seen = new Set();
    for (const s of existing) { seen.add(pickKey(s)); if (s.isrc) seen.add(s.isrc); }
    const pool = tracks.filter(t => t.title && t.playable !== false);
    const added = [];
    while (pool.length && added.length < MATCH_STEP && existing.length + added.length < MATCH_MAX_PER_PERSON) {
      const index = Math.floor(Math.random() * pool.length);
      const track = pool[index];
      pool[index] = pool.at(-1);
      pool.pop();
      const wire = wirePick(track);
      const key = pickKey(wire);
      if (seen.has(key) || (wire.isrc && seen.has(wire.isrc))) continue;
      seen.add(key);
      if (wire.isrc) seen.add(wire.isrc);
      pickOwners.set(wire, active.me);
      added.push(wire);
    }
    if (!added.length) throw new Error('No more new liked songs to add.');
    await active.send({ type: 'match-picks', mode: 'add', songs: added });
    if (room !== active) return 0;
    matchPicks.set(active.me, [...existing, ...added]);
    changed();
    return added.length;
  }

  let songs = existing.length ? existing : null;
  if (!songs) {
    const pool = tracks.filter(t => t.title && t.playable !== false);
    songs = [];
    while (pool.length && songs.length < MATCH_STEP) {
      const index = Math.floor(Math.random() * pool.length);
      const track = pool[index];
      pool[index] = pool.at(-1);
      pool.pop();
      const wire = wirePick(track);
      pickOwners.set(wire, active.me);
      songs.push(wire);
    }
  }
  if (!songs.length) throw new Error('No liked songs available yet. Load Liked songs and try again.');
  // Send in chunks of MATCH_STEP so larger matches never hit relay size limits.
  for (let i = 0; i < songs.length; i += MATCH_STEP) {
    const chunk = songs.slice(i, i + MATCH_STEP);
    await active.send(i === 0 ? { type: 'match-picks', songs: chunk } : { type: 'match-picks', mode: 'add', songs: chunk });
    if (room !== active) return 0;
  }
  matchPicks.set(active.me, songs);
  changed();
  return songs.length;
}

function mixPicks(groups) {
  const artists = new Map();
  for (const songs of groups) {
    for (const artist of new Set(songs.map(s => normPick(s.artist)).filter(Boolean))) {
      artists.set(artist, (artists.get(artist) || 0) + 1);
    }
  }
  const score = song => artists.get(normPick(song.artist)) || 0;
  const queues = groups.map(songs => [...songs].sort((a, b) => score(b) - score(a)));
  const seen = new Set(), out = [];
  while (queues.some(q => q.length) && out.length < MATCH_MAX_TOTAL) {
    for (const queue of queues) {
      while (queue.length && out.length < MATCH_MAX_TOTAL) {
        const song = queue.shift();
        const key = pickKey(song);
        if (seen.has(key) || (song.isrc && seen.has(song.isrc))) continue;
        seen.add(key);
        if (song.isrc) seen.add(song.isrc);
        out.push(song);
        break;
      }
    }
  }
  return out;
}

/** Fetches cover artwork for tracks resolved by ID without metadata (e.g. Tint Match). */
export async function fillMissingArt(tracks) {
  const missing = (tracks || []).filter(t => t && !t.art?.url && !t.artKey && t.source !== 'local');
  const artById = new Map();
  if (!missing.length) return artById;

  const spIds = [...new Set(missing.filter(t => t.source === 'spotify' && t.spotifyId).map(t => t.spotifyId))];
  const apIds = [...new Set(missing.filter(t => t.source === 'apple' && t.appleId).map(t => t.appleId))];
  const ytIds = [...new Set(missing.filter(t => t.source === 'youtube' && t.youtubeId).map(t => t.youtubeId))];

  const [spMap, apMap] = await Promise.all([
    spIds.length && spotify.isSignedIn?.() && spotify.tracks ? spotify.tracks(spIds).catch(() => new Map()) : new Map(),
    apIds.length && apple.instance?.() && apple.songs ? apple.songs(apIds).catch(() => new Map()) : new Map(),
  ]);

  const ytMap = new Map();
  if (ytIds.length && youtube.isReady?.() && youtube.fromLink) {
    for (let i = 0; i < ytIds.length; i += 3) {
      await Promise.all(ytIds.slice(i, i + 3).map(async id => {
        const found = await youtube.fromLink(id).catch(() => null);
        if (found?.art?.url) ytMap.set(id, found);
      }));
    }
  }

  for (const track of missing) {
    const found = track.source === 'spotify' ? spMap?.get(track.spotifyId)
      : track.source === 'apple' ? apMap?.get(track.appleId)
        : track.source === 'youtube' ? ytMap.get(track.youtubeId) : null;
    if (found?.art?.url) artById.set(track.id, found.art);
  }
  return artById;
}

async function receiveLocalSong(song, peer) {
  if (!matchFiles) return null;
  const saved = await matchFiles.request(song, peer);
  if (!saved?.fileId) return null;
  await refreshLocal().catch(() => {});
  found.clear(); // a local file arrived; earlier lookups for it cached "not found"
  let track = local.tracks.find((t) => t.fileId === saved.fileId);
  if (!track) {
    track = {
      id: 'l:' + saved.fileId,
      source: 'local',
      fileId: saved.fileId,
      title: saved.title || song.title,
      artist: saved.artist || song.artist,
      albumArtist: saved.albumArtist || saved.artist || song.artist,
      album: saved.album || song.album || 'Unknown album',
      genre: '',
      trackNo: 0,
      discNo: 1,
      year: 0,
      duration: saved.duration || song.duration || 0,
      added: Math.floor(Date.now() / 1000),
      art: saved.art ? { key: saved.art } : null,
      ext: saved.ext || '',
      playable: saved.playable !== false,
      reason: saved.reason || null,
    };
    track.haystack = `${track.title}\n${track.artist}\n${track.album}`.toLowerCase();
  }
  return track.playable !== false ? track : null;
}

/** One file at a time: a small memory footprint and a calmer sender. */
function receiveLocalSongOneAtATime(song, peer) {
  const run = fileQueue.then(() => receiveLocalSong(song, peer), () => receiveLocalSong(song, peer));
  fileQueue = run.catch(() => {});
  return run;
}

/** The local track a peer may ask for: only songs this PC itself shared as Match picks. */
function localSharedPick(song) {
  const active = room;
  if (!active || song?.from !== 'local') return null;
  const pick = bestMatch(song, matchPicks.get(active.me) || []);
  if (!pick || pick.from !== 'local') return null;
  return bestMatch(pick, local.tracks.filter((t) => t.playable !== false && t.fileId)) || null;
}

export async function makeMatch({ pickKeys = null } = {}) {
  const people = contributors();
  if (matchJob || !room || !matchPicks.has(room.me) || people.length < 2) return;
  const songs = mixPicks(people.map((p) => {
    const picks = matchPicks.get(p.key) || [];
    return pickKeys ? picks.filter((s) => pickKeys.has(pickKey(s))) : picks;
  }));
  const job = matchJob = {};
  changed();
  try {
    const tracks = [];
    for (let i = 0; i < songs.length; i += 3) {
      const results = await Promise.all(songs.slice(i, i + 3).map(async (song) => {
        const direct = await resolve(song);
        if (direct) return direct;
        // A local song shared by another listener only exists on their PC: bring the file over
        // when no service or file here can play the same recording, then use it from the library.
        const owner = pickOwners.get(song);
        if (song.from !== 'local' || !owner || owner === room?.me) return null;
        const track = await receiveLocalSongOneAtATime(song, owner);
        return track ? { via: 'file', service: 'pc', track } : null;
      }));
      if (matchJob !== job) return;
      for (const result of results) {
        if (result && !tracks.some(t => t.id === result.track.id)) tracks.push(result.track);
      }
    }
    const artById = await fillMissingArt(tracks);
    if (matchJob !== job) return;
    for (const track of tracks) {
      const art = artById.get(track.id);
      if (!track.art?.url && art?.url) track.art = art;
    }
    return { title: 'Tint Match · ' + people.map(p => p.name).join(' + '), tracks, total: songs.length };
  } finally {
    if (matchJob === job) { matchJob = null; changed(); }
  }
}

/** Picks up to `count` random liked songs not already in `existingTracks` and resolves covers. */
export async function moreLikedTracks(likesTracks, existingTracks, count = MATCH_STEP) {
  const seen = new Set();
  for (const t of existingTracks || []) {
    if (!t) continue;
    seen.add(pickKey(t));
    if (t.isrc) seen.add(t.isrc);
    if (t.id) seen.add(t.id);
  }
  const pool = (likesTracks || []).filter(t => t?.title && t.playable !== false);
  const picked = [];
  while (pool.length && picked.length < count) {
    const index = Math.floor(Math.random() * pool.length);
    const track = pool[index];
    pool[index] = pool.at(-1);
    pool.pop();
    const key = pickKey(track);
    if (seen.has(key) || (track.isrc && seen.has(track.isrc)) || (track.id && seen.has(track.id))) continue;
    seen.add(key);
    if (track.isrc) seen.add(track.isrc);
    if (track.id) seen.add(track.id);
    picked.push(track);
  }
  if (!picked.length) return [];
  const artById = await fillMissingArt(picked).catch(() => new Map());
  return picked.map(t => {
    const art = artById.get(t.id);
    return (!t.art?.url && art?.url) ? { ...t, art } : t;
  });
}

async function open(code) {
  // Route messages by current role so host <-> guest handoffs stay in the same room seamlessly.
  const opened = await openRoom(code, {
    onMessage: (message, from) => {
      if (room !== opened) return;
      if (matchFiles?.handle(message, from)) return;
      if (message?.type === 'match-picks') receivePicks(message, from);
      else if (session.role === 'host') hostHears(message, from);
      else if (session.role === 'guest' || session.role === 'joining') guestHears(message, from);
    },
    onStatus: (n) => { if (room === opened) { session.relays = n; changed(); } },
  });
  room = opened;
  matchFiles?.close();
  matchFiles = createMatchFiles({ send, me: () => room?.me || '', findLocal: localSharedPick });
  session.code = code;
}

function clearTimers() {
  timers.forEach(clearInterval);
  timers = [];
}

function every(ms, fn) { timers.push(setInterval(fn, ms)); }

function reset() {
  matchFiles?.close();
  matchFiles = null;
  matchJob = null;
  matchPicks.clear();
  clearTimers();
  room?.close();
  room = null;
  found.clear();
  isrcAsked.clear();
  samples = [];
  offset = 0;
  sameSpotify = false;
  spotifyTag = null;
  lead = structuredClone(LEAD);
  learning = null;
  Object.assign(session, {
    role: null, code: null, relays: 0, people: [], hostName: '', hostQuiet: false,
    now: null, upcoming: [], via: null, detached: false, waiting: false, jam: { turns: true, open: false },
  });
  hostId = null;
  shared = null;
  turnShown = null;
  knownRev = null;
  document.body.classList.remove('is-following', 'jam-open');
  wakeSharedChange();
}

const send = (message) => room?.send(message).catch(() => {});

// ---- hosting ------------------------------------------------------------------------------------

let turn = 0;          // counts the songs the host has started, so guests notice a new one (even the same song again)
let rev = 0;           // counts full updates; beats carry it, so a guest that missed one knows to ask again
const guests = new Map(); // id -> { name, services, seen }
let addedBy = new WeakMap(); // songs in the host's queue that guests added -> who added them

/** How the host last ran a Jam: both on, unless they turned one off. */
function savedJam() {
  try { return { turns: true, open: true, ...JSON.parse(localStorage.getItem(JAM_KEY) || '{}') }; } catch { return { turns: true, open: true }; }
}

/** The host changes how the Jam runs: `turns` (songs take turns between people) or `open` (everyone steers). */
export function setJam(change) {
  if (session.role !== 'host') return;
  session.jam = { ...session.jam, ...change };
  try { localStorage.setItem(JAM_KEY, JSON.stringify(session.jam)); } catch { /* only this time */ }
  if (change.turns) arrange();
  if ('turns' in change) toast(change.turns ? 'Up next takes turns between everyone.' : 'Up next plays in the order songs were added.', { icon: 'info' });
  if ('open' in change) toast(change.open ? 'Everyone can play, pause and skip.' : 'Only you play, pause and skip now.', { icon: 'info' });
  tell();
  changed();
}

const ownerOf = (track) => addedBy.get(track) || 'host';

/**
 * Taking turns: the songs coming up alternate between the people who added them, each person's
 * own songs keeping their order. Whoever's song is playing now waits until everyone else has had a turn.
 */
function arrange(notify = true) {
  if (session.role !== 'host' || !session.jam.turns) return;
  const { queue, index } = player.state;
  const ahead = queue.slice(index + 1);
  const groups = new Map();
  for (const track of ahead) {
    const who = ownerOf(track);
    if (!groups.has(who)) groups.set(who, []);
    groups.get(who).push(track);
  }
  if (groups.size < 2) return;
  const playing = player.current() ? ownerOf(player.current()) : null;
  const order = [...groups.keys()].sort((a, b) => (a === playing) - (b === playing));
  const out = [];
  for (let i = 0; out.length < ahead.length; i++) for (const who of order) { const t = groups.get(who)[i]; if (t) out.push(t); }
  if (out.every((t, i) => t === ahead[i])) return;
  if (notify) player.replaceUpcoming(out);
  else out.forEach((track, i) => { queue[index + 1 + i] = track; });
}

/** Who added a song in the queue, as { id, name, me? }, while in a Jam with others (null otherwise). */
export function whoAdded(track) {
  if (!track || !session.people.length) return null;
  const id = session.role === 'host' ? ownerOf(track) : track.by;
  if (!id) return null;
  if ((id === 'host' && session.role === 'host') || id === room?.me) return { id, name: shownName(), me: true };
  const person = session.people.find((p) => p.id === id);
  return person ? { id, name: person.name } : null;
}

/** Everyone in the Jam, this PC included (the host first): [{ id, name, me?, host? }]. */
export function everyone() {
  if (session.role !== 'host' && session.role !== 'guest') return [];
  const me = { id: session.role === 'host' ? 'host' : room?.me || 'me', name: shownName(), me: true, host: session.role === 'host' };
  const others = session.people;
  return session.role === 'host' ? [me, ...others] : [...others.filter((p) => p.host), me, ...others.filter((p) => !p.host)];
}

/** Whose songs come up next, in turn: [{ id, name, me? }], the first is next. */
export function turnOrder() {
  const list = session.role === 'host'
    ? player.state.queue.slice(player.state.index + 1, player.state.index + 60)
    : session.upcoming.map((w) => ({ by: w.by }));
  const seen = new Set(), out = [];
  for (const t of list) {
    const person = whoAdded(t);
    if (person && !seen.has(person.id)) { seen.add(person.id); out.push(person); }
  }
  return out;
}

/** The longest-connected guest currently in the room, or null if hosting alone. */
function pickNextHost() {
  let bestId = null;
  let bestJoined = Infinity;
  for (const [id, g] of guests) {
    const at = g.joinedAt ?? 0;
    if (at < bestJoined || (at === bestJoined && (!bestId || id.localeCompare(bestId) < 0))) {
      bestId = id;
      bestJoined = at;
    }
  }
  return bestId;
}

export function nextHostName() {
  const id = pickNextHost();
  return id ? guests.get(id)?.name || null : null;
}

function startHostTimers() {
  clearTimers();
  every(BEAT_MS, () => {
    for (const [id, guest] of guests) {
      if (Date.now() - guest.seen > GONE_MS) { guests.delete(id); toast(`${guest.name} left Music Together.`, { icon: 'users' }); }
    }
    listPeople();
    tell({ beat: true });
  });
}

function startGuestTimers() {
  clearTimers();
  const hello = () => send({ type: 'hello', name: shownName(), services: servicesShown() });
  hello();
  every(HELLO_MS, hello);
  every(PING_MS, ping);
  every(2500, () => {
    if (session.role !== 'guest') return;
    const quiet = Date.now() - lastHeard;
    if (quiet > HOST_FAILOVER_MS) {
      const alive = [room?.me, ...session.people.filter(p => !p.host && p.id !== hostId).map(p => p.id)].filter(Boolean).sort();
      if (alive[0] === room?.me) {
        const oldHost = hostId;
        const payload = {
          turn: shared?.turn || 0,
          rev: knownRev || 0,
          track: shared?.track ? toWire(shared.track) : toWire(player.current()),
          playing: !!shared?.playing,
          loading: !!shared?.loading,
          position: Math.round((shared ? hostPosition() : position()) * 1000) / 1000,
          at: Date.now(),
          jam: session.jam,
          upcoming: session.upcoming.slice(0, UPCOMING),
          people: session.people.filter(p => !p.host).map(({ id, name, services: s }) => ({ id, name, services: s })),
        };
        send({ type: 'handoff', to: room.me, fromHost: oldHost, auto: true, leaving: true, state: payload });
        promoteToHost(payload, { oldHostId: oldHost, oldHostLeaving: true, reason: 'lost' });
        return;
      }
    }
    if (quiet > HOST_GONE_MS) { toast(`Lost touch with ${session.hostName}'s session.`, { icon: 'alert' }); leave(); return; }
    if ((quiet > HOST_QUIET_MS) !== session.hostQuiet) { session.hostQuiet = !session.hostQuiet; changed(); }
    keepInStep();
  });
}

/** Starts a session with this PC as the host. Resolves with the invite code. */
export async function host({ code = null, jam = null, toastText = null } = {}) {
  if (session.role) leave();
  await spotify.settled();
  await open(code || newCode());
  session.role = 'host';
  session.jam = jam ? { turns: !!jam.turns, open: !!jam.open } : savedJam();
  spotifyTag = await tagSpotify(session.code).catch(() => null);
  turn++;
  if (needsSpotify(player.current())) player.routeCurrent();
  startHostTimers();
  tell();
  if (toastText) toast(toastText, { icon: 'users' });
  changed();
  return session.code;
}

function listPeople() {
  session.people = [...guests].map(([id, g]) => ({ id, name: g.name, services: g.services, host: false }));
  changed();
}

const tellSoon = (() => {
  let timer = 0;
  return () => { clearTimeout(timer); timer = setTimeout(() => tell(), 40); };
})();

/** Tells everyone what is playing. A beat leaves out what hasn't changed (the songs coming up, who is here). */
function tell({ beat = false } = {}) {
  if (session.role !== 'host') return;
  const { state } = player;
  const message = {
    type: 'state',
    turn,
    track: toWire(player.current()),
    playing: state.playing,
    loading: state.loading,
    position: Math.round(position() * 1000) / 1000,
    at: Date.now(),
    host: shownName(),
    rev: beat ? rev : ++rev,
    jam: session.jam,
  };
  if (!beat) {
    message.upcoming = state.queue.slice(state.index + 1, state.index + 1 + UPCOMING).map((t) => ({ ...toWire(t), by: ownerOf(t) }));
    message.people = [
      { id: 'host', name: shownName(), services: servicesShown(), host: true },
      ...session.people.map(({ id, name, services: s }) => ({ id, name, services: s })),
    ];
  }
  if (spotifyTag) message.spotify = spotifyTag;
  send(message);
}

async function hostHears(message, from) {
  if (session.role !== 'host' || !message || typeof message !== 'object') return;
  const guest = guests.get(from);
  if (guest) guest.seen = Date.now();

  if (message.type === 'hello') {
    const name = clip(message.name, 40) || 'A friend';
    const list = Array.isArray(message.services) ? message.services.filter((s) => SERVICE_NAMES[s]).slice(0, 4) : [];
    if (!guest) toast(`${name} joined Music Together.`, { icon: 'users' });
    guests.set(from, { name, services: list, seen: Date.now(), joinedAt: guest?.joinedAt ?? Date.now() });
    listPeople();
    tellSoon();
  } else if (message.type === 'ping') {
    send({ type: 'pong', to: from, id: clip(message.id, 20), t0: Number(message.t0) || 0, t1: Date.now() });
  } else if (message.type === 'bye') {
    if (guest) { guests.delete(from); toast(`${guest.name} left Music Together.`, { icon: 'users' }); listPeople(); tellSoon(); }
  } else if (message.type === 'control' && guest) {
    if (!session.jam.open) { send({ type: 'note', to: from, text: `${shownName()} is choosing the music right now. You can add songs.` }); return; }
    const { action } = message;
    const { state } = player;
    let did = null;
    if (action === 'pause' && (state.playing || state.loading)) { player.toggle(); did = 'paused'; }
    else if (action === 'play' && !(state.playing || state.loading)) { player.toggle(); did = 'pressed play'; }
    else if (action === 'next') { player.next(); did = 'skipped'; }
    else if (action === 'prev') { player.prev(); did = 'went back'; }
    else if (action === 'seek' && Number.isFinite(Number(message.at))) player.seek(Number(message.at));
    else if (action === 'jump') {
      const key = clip(message.key, 120);
      const at = state.queue.findIndex((t, i) => i > state.index && clip(t.id, 120) === key);
      if (at > 0) { did = `played "${clip(state.queue[at].title, 60)}"`; player.jumpTo(at); }
    }
    if (did) {
      toast(`${guest.name} ${did}.`, { icon: 'info' });
      send({ type: 'note', not: from, text: `${guest.name} ${did}.` });
    }
  } else if (message.type === 'suggest' && guest) {
    const songs = (Array.isArray(message.tracks) ? message.tracks : []).slice(0, 50).map(fromWire).filter(Boolean);
    const results = await Promise.all(songs.map(resolve));
    const tracks = results.filter(Boolean).map((r) => ({ ...r.track }));
    if (session.role !== 'host') return;
    const missing = songs.length - tracks.length;
    if (tracks.length) {
      tracks.forEach((t) => addedBy.set(t, from));
      if (message.mode === 'end') player.addToQueue(tracks);
      else if (session.jam.turns) player.playNext(tracks);
      else {
        // "Play next" from several people lines up in the order they asked, after the current song.
        const { queue, index } = player.state;
        let at = index + 1;
        while (at < queue.length && addedBy.has(queue[at])) at++;
        if (!queue.length) player.playList(tracks, 0);
        else {
          queue.splice(at, 0, ...tracks);
          player.replaceUpcoming(queue.slice(index + 1));
        }
      }
      toast(tracks.length === 1 ? `${guest.name} added "${tracks[0].title}".` : `${guest.name} added ${tracks.length} songs.`, { icon: 'listPlus' });
    }
    if (missing) {
      const what = songs.length === 1 ? `"${songs[0].title}" isn't` : `${missing} of those songs aren't`;
      send({ type: 'note', to: from, text: `${what} on ${shownName()}'s services, so it wasn't added.` });
    }
  }
}

// ---- listening along ----------------------------------------------------------------------------

let hostId = null;
let shared = null;     // the host's latest state: { turn, track, playing, loading, position, at }
let followId = 0;
let turnShown = null;  // the host's song this PC is playing (its turn)
let before = null;     // this PC's own queue, put back on leaving
let settleUntil = 0;
let startedAt = 0;
let learning = null;   // { kind: 'start' | 'seek', source } whose landing hasn't been checked yet
let lastHeard = 0;
let knownRev = null;   // the host's last full update this PC has
let askedAt = 0;
const sharedWaiters = new Set();

/** Resolves when the next state arrives from the host (or this PC leaves the session). */
function waitSharedChange() {
  return new Promise((resolve) => sharedWaiters.add(resolve));
}

function wakeSharedChange() {
  const waiters = [...sharedWaiters];
  sharedWaiters.clear();
  for (const wake of waiters) wake();
}

function handoffPayload({ leaving = false } = {}) {
  const { state } = player;
  const people = session.people.map(({ id, name, services: s }) => ({ id, name, services: s }));
  if (!leaving) people.push({ id: room.me, name: shownName(), services: servicesShown() });
  return {
    turn,
    rev,
    track: toWire(player.current()),
    playing: state.playing,
    loading: state.loading,
    position: Math.round(position() * 1000) / 1000,
    at: Date.now(),
    jam: session.jam,
    upcoming: state.queue.slice(state.index + 1, state.index + 1 + UPCOMING).map((t) => ({ ...toWire(t), by: ownerOf(t) })),
    people,
  };
}

/** Hands hosting to another guest (either staying as a guest, or leaving without ending the Jam). */
export function transferHost(targetId, { leaving = false, quiet = false } = {}) {
  if (session.role !== 'host' || !guests.has(targetId)) return false;
  const target = guests.get(targetId);
  const payload = handoffPayload({ leaving });
  send({ type: 'handoff', to: targetId, fromHost: room.me, leaving, state: payload });
  if (leaving) {
    const closing = room;
    room = null;
    setTimeout(() => closing?.close(), 800);
    guests.clear();
    addedBy = new WeakMap();
    reset();
    if (!quiet) toast(`Left Music Together. ${target.name} is hosting now.`, { icon: 'users' });
    changed();
    return true;
  }
  const oldMe = room.me;
  const keptPeople = [
    { id: targetId, name: target.name, services: target.services, host: true },
    ...session.people.filter((p) => p.id !== targetId).map((p) => ({ ...p, host: false })),
  ];
  guests.clear();
  hostId = targetId;
  before = before || player.snapshot();
  session.role = 'guest';
  session.hostName = target.name;
  session.people = keptPeople;
  session.now = payload.track;
  session.upcoming = payload.upcoming;
  shared = {
    turn: payload.turn,
    track: payload.track,
    playing: payload.playing,
    loading: payload.loading,
    position: payload.position,
    at: payload.at,
  };
  turnShown = payload.turn;
  knownRev = payload.rev;
  lastHeard = Date.now();
  session.hostQuiet = false;
  document.body.classList.add('is-following');
  document.body.classList.toggle('jam-open', !!session.jam.open);
  // Keep this PC's own track owners mapped to its real room id so "Taking turns" stays consistent.
  for (const t of player.state.queue) {
    if (addedBy.get(t) === 'host' || !addedBy.has(t)) addedBy.set(t, oldMe);
  }
  startGuestTimers();
  toast(`${target.name} is now hosting Music Together.`, { icon: 'users' });
  changed();
  return true;
}

async function promoteToHost(payload, { oldHostId = null, oldHostLeaving = false, reason = 'handoff' } = {}) {
  if (session.role !== 'guest') return;
  const active = room;
  const incoming = Array.isArray(payload?.people) ? payload.people : session.people;
  guests.clear();
  for (const p of incoming) {
    const id = clip(p?.id, 80);
    if (!id || id === 'host' || id === active?.me) continue;
    if (oldHostLeaving && id === oldHostId) continue;
    guests.set(id, {
      name: clip(p.name, 40) || 'A friend',
      services: Array.isArray(p.services) ? p.services.filter((s) => SERVICE_NAMES[s]).slice(0, 4) : [],
      seen: Date.now(),
      joinedAt: Date.now(),
    });
  }
  const prevShared = shared;
  const prevUpcoming = session.upcoming;
  clearTimers();
  hostId = null;
  before = null;
  session.role = 'host';
  session.hostName = '';
  session.hostQuiet = false;
  session.via = null;
  session.detached = false;
  session.waiting = false;
  if (payload?.jam && typeof payload.jam === 'object') {
    session.jam = { turns: !!payload.jam.turns, open: !!payload.jam.open };
  }
  turn = (Number(payload?.turn ?? prevShared?.turn) || 0) + 1;
  rev = Number(payload?.rev) || 0;
  document.body.classList.remove('is-following', 'jam-open');
  wakeSharedChange();
  listPeople();
  spotifyTag = await tagSpotify(session.code).catch(() => null);
  if (room !== active || session.role !== 'host') return;

  // Keep the current song and upcoming queue playing smoothly on the new host.
  const upcomingWires = (Array.isArray(payload?.upcoming) ? payload.upcoming : prevUpcoming).map(fromWire).filter(Boolean);
  const resolvedUpcoming = (await Promise.all(upcomingWires.slice(0, UPCOMING).map(resolve))).map((r, i) => {
    if (!r) return null;
    const t = { ...r.track };
    const by = upcomingWires[i]?.by;
    if (by && by !== active?.me && by !== 'host') addedBy.set(t, by);
    return t;
  }).filter(Boolean);

  if (room !== active || session.role !== 'host') return;
  const current = player.current();
  if (current && current.source !== 'together' && !current.nowhere) {
    quietly(() => player.replaceUpcoming(resolvedUpcoming));
  } else if (payload?.track) {
    const first = await resolve(fromWire(payload.track));
    if (room === active && session.role === 'host' && first) {
      const startAt = Math.max(0, Number(payload.position) || 0);
      quietly(() => player.playList([{ ...first.track }, ...resolvedUpcoming], 0, {
        shuffle: false,
        autoplay: !!payload.playing,
        from: () => startAt,
      }));
    }
  }
  startHostTimers();
  tell();
  toast(reason === 'lost' ? 'Lost touch with the host - you are hosting now.' : 'You are now hosting Music Together.', { icon: reason === 'lost' ? 'alert' : 'users' });
  changed();
}

/** Joins the session an invite code names. */
export async function join(code, { toastText = null } = {}) {
  if (session.role) leave();
  session.role = 'joining';
  changed();
  await spotify.settled();
  if (session.role !== 'joining') return;
  await open(code);
  spotifyTag = await tagSpotify(code).catch(() => null);
  const hello = () => send({ type: 'hello', name: shownName(), services: servicesShown() });
  hello();
  every(HELLO_MS, hello);
  every(PING_MS, ping);
  every(2500, () => {
    if (session.role === 'joining') return;
    const quiet = Date.now() - lastHeard;
    if (quiet > HOST_FAILOVER_MS) {
      const alive = [room?.me, ...session.people.filter(p => !p.host && p.id !== hostId).map(p => p.id)].filter(Boolean).sort();
      if (alive[0] === room?.me) {
        const oldHost = hostId;
        const payload = {
          turn: shared?.turn || 0,
          rev: knownRev || 0,
          track: shared?.track ? toWire(shared.track) : toWire(player.current()),
          playing: !!shared?.playing,
          loading: !!shared?.loading,
          position: Math.round((shared ? hostPosition() : position()) * 1000) / 1000,
          at: Date.now(),
          jam: session.jam,
          upcoming: session.upcoming.slice(0, UPCOMING),
          people: session.people.filter(p => !p.host).map(({ id, name, services: s }) => ({ id, name, services: s })),
        };
        send({ type: 'handoff', to: room.me, fromHost: oldHost, auto: true, leaving: true, state: payload });
        promoteToHost(payload, { oldHostId: oldHost, oldHostLeaving: true, reason: 'lost' });
        return;
      }
    }
    if (quiet > HOST_GONE_MS) { toast(`Lost touch with ${session.hostName}'s session.`, { icon: 'alert' }); leave(); return; }
    if ((quiet > HOST_QUIET_MS) !== session.hostQuiet) { session.hostQuiet = !session.hostQuiet; changed(); }
    keepInStep();
  });
  if (toastText) session._joinToast = toastText;
  const mine = room;
  setTimeout(() => {
    if (room === mine && session.role === 'joining') {
      session._joinToast = null;
      toast('No one is hosting with that code right now. Check it, or ask for a new one.', { ms: 6000, icon: 'alert' });
      leave();
    }
  }, JOIN_WAIT_MS);
}

function ping() {
  if (session.role === 'guest' || session.role === 'joining') send({ type: 'ping', id: Math.random().toString(36).slice(2, 10), t0: Date.now() });
}

function guestHears(message, from) {
  if (!message || typeof message !== 'object') return;
  if (message.to && message.to !== room?.me) return;
  if (hostId && from !== hostId && ['state', 'pong', 'end'].includes(message.type)) return;

  if (message.type === 'state') {
    if (!hostId) {
      // The first word from the host: this PC is in.
      hostId = from;
      before = player.snapshot();
      session.role = 'guest';
      document.body.classList.add('is-following');
      toast(session._joinToast || `Listening with ${clip(message.host, 40) || 'a friend'}.`, { icon: 'users' });
      session._joinToast = null;
      for (let i = 0; i < 3; i++) setTimeout(ping, i * 900);
    }
    // Older than what has been heard already (a relay handing over what it kept, or a late copy):
    // by the host's own clock, so PCs whose clocks disagree still put them in order.
    const at = Number(message.at) || 0;
    if (shared && at && at < shared.at) return;
    // Until a ping has measured the clocks, the state itself gives a fair first guess at how far the
    // host's clock is from this one (it has just been sent). Without it, a host whose clock is ahead
    // looked a minute behind, and the guest kept jumping back to the start.
    if (!samples.length && at) offset = at + TRANSIT_GUESS_MS - Date.now();
    lastHeard = Date.now();
    session.hostQuiet = false;
    if (message.jam && typeof message.jam === 'object') {
      session.jam = { turns: !!message.jam.turns, open: !!message.jam.open };
      document.body.classList.toggle('jam-open', session.jam.open);
    }
    session.hostName = clip(message.host, 40) || 'A friend';
    shared = {
      turn: Number(message.turn) || 0,
      track: fromWire(message.track),
      playing: !!message.playing,
      loading: !!message.loading,
      position: Math.max(0, Number(message.position) || 0),
      at: Number(message.at) || Date.now(),
    };
    wakeSharedChange();
    if (Array.isArray(message.people)) {
      session.people = message.people.slice(0, 30).map((p) => ({
        id: clip(p.id, 80), name: clip(p.name, 40) || 'A friend', host: !!p.host,
        services: Array.isArray(p.services) ? p.services.filter((s) => SERVICE_NAMES[s]).slice(0, 4) : [],
      })).filter((p) => p.id !== room?.me);
    }
    // A relay can lose a message. A beat from a newer full update than the one here means one was
    // lost, so hello is said again, which the host answers with everything.
    if (Array.isArray(message.upcoming)) knownRev = message.rev;
    else if (message.rev !== knownRev && Date.now() - askedAt > 5000) {
      askedAt = Date.now();
      send({ type: 'hello', name: shownName(), services: servicesShown() });
    }
    if (spotifyTag && message.spotify === spotifyTag && !sameSpotify) {
      sameSpotify = true;
      found.clear();
      toast(`You and ${session.hostName} are signed in to the same Spotify account, which plays on one device at a time. Your Tint plays from your other services and files instead.`, { ms: 9000, icon: 'alert' });
      if (!session.via || session.via.service === 'spotify') turnShown = null; // look again, without Spotify
    }
    // A song this PC couldn't find, now with its ISRC (the host found it out since): look again.
    if (session.via?.via === 'none' && turnShown === shared.turn && shared.track?.isrc && !session.now?.isrc) turnShown = null;
    if (Array.isArray(message.upcoming)) {
      session.upcoming = message.upcoming.slice(0, UPCOMING).map(fromWire).filter(Boolean);
      if (turnShown === shared.turn) showUpcoming();
    }
    session.now = shared.track;
    follow();
    if (Array.isArray(message.upcoming)) session.upcoming.slice(0, 2).forEach(resolve);
    keepInStep();
    changed();
  } else if (message.type === 'pong') {
    const t3 = Date.now();
    const t0 = Number(message.t0), t1 = Number(message.t1);
    if (!t0 || !t1 || t3 < t0) return;
    samples = [...samples, { rtt: t3 - t0, offset: t1 - (t0 + (t3 - t0) / 2) }].slice(-6);
    offset = samples.reduce((best, s) => (s.rtt < best.rtt ? s : best)).offset;
  } else if (message.type === 'note') {
    if (message.not && message.not === room?.me) return; // about what this PC did itself
    toast(clip(message.text, 200), { ms: message.not ? 3200 : 6000, icon: message.not ? 'alert' : 'info' });
  } else if (message.type === 'handoff') {
    const trusted = from === hostId || (message.auto === true && message.fromHost === hostId && Date.now() - lastHeard > HOST_QUIET_MS);
    if (!trusted || !message.to) return;
    const targetId = clip(message.to, 80);
    if (targetId === room?.me) {
      promoteToHost(message.state, { oldHostId: from, oldHostLeaving: !!message.leaving });
      return;
    }
    const oldHost = hostId;
    hostId = targetId;
    lastHeard = Date.now();
    session.hostQuiet = false;
    const nextPerson = session.people.find((p) => p.id === targetId);
    if (nextPerson) session.hostName = nextPerson.name;
    session.people = session.people
      .filter((p) => !(message.leaving && p.id === oldHost))
      .map((p) => ({ ...p, host: p.id === targetId }));
    toast(`${session.hostName || 'A friend'} is now hosting Music Together.`, { icon: 'users' });
    changed();
  } else if (message.type === 'end') {
    toast(`${session.hostName || 'The host'} ended Music Together.`, { icon: 'users' });
    leave({ quiet: true });
  }
}

let lastUpcoming = '';
const upcomingKey = () => JSON.stringify(session.upcoming.map(w => [w.key, w.by]));

function showUpcoming() {
  const keys = upcomingKey();
  if (keys === lastUpcoming) return;
  lastUpcoming = keys;
  quietly(() => player.replaceUpcoming(session.upcoming.map(placeholder)));
}

/** Plays the host's song, when it is a new one. */
async function follow() {
  if (!shared || shared.turn === turnShown) return;
  const request = ++followId;
  const my = shared.turn;
  turnShown = my;
  lastUpcoming = '';
  session.via = null;
  session.waiting = false;
  changed();
  const wanted = shared.track;
  if (!wanted) {
    quietly(() => player.halt());
    return;
  }
  // Connect while matching, without taking playback away from another device.
  if (!session.detached && (shared.playing || shared.loading) &&
      prefs.mainService === 'spotify' && services().includes('spotify')) {
    spotify.connectPlayer().catch(() => {});
  }
  const result = await resolve(wanted);
  if (request !== followId || session.role !== 'guest' || shared?.turn !== my) return;
  if (result) {
    // The host is still starting its copy: wait for it to sound rather than starting here first
    // and pausing this one again. Matching and connecting ran while the host was loading.
    while (request === followId && session.role === 'guest' && shared?.turn === my && !shared.playing && shared.loading) {
      await waitSharedChange();
    }
    if (request !== followId || session.role !== 'guest' || shared?.turn !== my) return;
  }
  const upcoming = session.upcoming.map(placeholder);
  lastUpcoming = upcomingKey();
  session.via = result ? { via: result.via, service: result.service } : { via: 'none' };
  if (result) {
    const autoplay = (shared.playing || shared.loading) && !session.detached;
    const source = result.track.source;
    // Begin where the host will be by the time it sounds, rather than from the top and then jumped.
    const from = () => {
      if (request !== followId || shared?.turn !== my) return 0;
      if (shared.loading || !shared.playing) return shared.position;
      return Math.max(0, hostPosition() + (lead.start[source] ?? 0));
    };
    // The grace for a song still starting is for one asked to play, not one only loaded.
    startedAt = autoplay ? performance.now() : 0;
    settleUntil = 0;
    learning = shared.loading ? null : { kind: 'start', source };
    quietly(() => player.playList([{ ...result.track }, ...upcoming], 0, { shuffle: false, autoplay, from }));
  } else {
    quietly(() => {
      player.halt();
      player.playList([{
        ...placeholder(wanted), playable: false, nowhere: true,
        reason: prefs.mainService === 'spotify' && services().includes('spotify')
          ? `Couldn't match "${wanted.title}" on Spotify. You'll join in again with the next song.`
          : `"${wanted.title}" isn't on your services or this PC. You'll join in again with the next song.`,
      }, ...upcoming], 0, { shuffle: false });
    });
  }
  changed();
}

/** Where the host is in its song right now, by this PC's clock. */
function hostPosition() {
  if (!shared.playing) return shared.position;
  return shared.position + (Date.now() + offset - shared.at) / 1000;
}

/** Plays, pauses or jumps so this PC sounds where the host does. */
function keepInStep() {
  if (session.role !== 'guest' || !shared || session.detached || turnShown !== shared.turn) return;
  // While the host's new song is being looked for, the one loaded is still the last one.
  if (!session.via || session.via.via === 'none') return;
  const track = player.current();
  const { state } = player;
  if (!track || track.nowhere || track.source === 'together' || state.error) return;
  // A faster guest may finish buffering first. Hold it until the host clock starts.
  if (!shared.playing) {
    if (state.playing) {
      track.played = true;
      quietly(() => player.toggle());
    }
    return;
  }
  if (!state.playing) {
    // Still starting is fine (services can say "paused" for a moment while they get a song ready);
    // stopped, paused, or never started needs a nudge.
    const starting = startedAt > 0 && performance.now() - startedAt < START_GRACE_MS && !track.played;
    if (!state.loading && !session.waiting && !starting) quietly(() => player.toggle());
    return;
  }
  track.played = true;
  if (shared.loading || performance.now() < settleUntil) return;
  const target = hostPosition();
  const duration = state.duration || track.duration || 0;
  if (duration && target > duration - 2) return; // the song is ending anyway
  const behind = target - position();
  diagnostics.offset(behind);
  // How far the last start or jump landed from where it aimed teaches the next one.
  if (learning?.source === track.source) {
    const { kind } = learning;
    learning = null;
    if (Math.abs(behind) < 5) lead[kind][track.source] = Math.min(5, Math.max(0, (lead[kind][track.source] ?? 0) + behind));
  }
  if (Math.abs(behind) > DRIFT) {
    settleUntil = performance.now() + SETTLE_MS;
    learning = { kind: 'seek', source: track.source };
    quietly(() => player.seek(target + (lead.seek[track.source] ?? 0.25)));
  }
}

let lastControl = 0;
function control(message) {
  // A burst of presses (a held key) goes as one.
  if (message.action !== 'seek' && Date.now() - lastControl < 300) return;
  lastControl = Date.now();
  send({ type: 'control', ...message });
}

let toldNotHost = 0;
function notHost() {
  if (Date.now() - toldNotHost < 6000) return;
  toldNotHost = Date.now();
  toast(session.jam.open
    ? `${session.hostName || 'The host'} looks after the queue. You can add songs, play, pause and skip.`
    : `${session.hostName || 'The host'} is choosing the music. You can add songs to the queue.`, { icon: 'info' });
}

function suggest(tracks, mode) {
  const list = tracks.filter((t) => t && t.playable !== false && t.source !== 'together').slice(0, 50);
  if (!list.length) return;
  send({ type: 'suggest', mode, tracks: list.map(toWire) });
  const to = session.hostName || 'the host';
  toast(list.length === 1 ? `Sent "${list[0].title}" to ${to}'s queue.` : `Sent ${list.length} songs to ${to}'s queue.`, { icon: 'listPlus' });
}

/** What a guest's own controls do instead (see setGuard in player.js). */
function guard(action, ...details) {
  // Following someone, nothing is saved: the queue kept for next time stays this PC's own.
  if (action === 'save') return session.role === 'guest';
  if (action === 'fallback') {
    // Don't override a guest's choice on a playback error or reuse the host's account.
    if (session.role === 'host' && prefs.mainService === 'spotify') return true;
    return session.role === 'guest' && (sameSpotify || prefs.mainService === 'spotify' || player.current()?.source === prefs.mainService);
  }
  if (inside || session.role !== 'guest') return false;
  switch (action) {
    case 'advance':
      return true;
    case 'ended':
      // A slightly shorter copy of the song ran out first: wait for the host's next one.
      session.waiting = true;
      changed();
      return true;
    case 'toggle':
      if (session.jam.open && !session.detached) {
        // In a Jam everyone steers: the host's player does it, and everyone follows.
        control({ action: shared && (shared.playing || shared.loading) ? 'pause' : 'play' });
        return true;
      }
      if (player.state.playing || player.state.loading) {
        session.detached = true;
        quietly(() => player.toggle());
        toast('Paused here. The others carry on; press play to catch up with them.', { ms: 5000, icon: 'info' });
      } else {
        session.detached = false;
        settleUntil = 0;
        if (shared && !(shared.playing || shared.loading)) toast(`${session.hostName || 'The host'} has paused.`, { icon: 'info' });
        else keepInStep();
      }
      changed();
      return true;
    case 'playList':
      suggest([details[0]?.[details[1] ?? 0]], 'next');
      return true;
    case 'playNext':
      suggest(details[0] || [], 'next');
      return true;
    case 'addToQueue':
      suggest(details[0] || [], 'end');
      return true;
    case 'next':
    case 'prev':
      if (!session.jam.open) { notHost(); return true; }
      control({ action });
      return true;
    case 'seek':
      if (!session.jam.open) { notHost(); return true; }
      control({ action, at: Math.max(0, Number(details[0]) || 0) });
      return true;
    case 'jump':
      if (!session.jam.open) { notHost(); return true; }
      if (details[0]?.source === 'together') control({ action, key: details[0].id.slice('together:'.length) });
      return true;
    default: // remove, clear, shuffle, repeat
      notHost();
      return true;
  }
}

// ---- leaving ------------------------------------------------------------------------------------

/** Leaves the session, handing off hosting if others are listening unless `endAll` is true. */
export function leave({ quiet = false, endAll = false } = {}) {
  const was = session.role;
  if (!was) return;
  if (was === 'host' && !endAll && guests.size > 0) {
    const nextId = pickNextHost();
    if (nextId && transferHost(nextId, { leaving: true, quiet })) return;
  }
  send({ type: was === 'host' ? 'end' : 'bye' });
  const name = session.hostName;
  // Give the goodbye a moment to go out before the relays are let go.
  const closing = room;
  room = null;
  setTimeout(() => closing?.close(), 800);
  guests.clear();
  addedBy = new WeakMap();
  const wasFollowing = !!hostId;
  reset();
  if (wasFollowing && before) {
    player.reinstate(before);
    before = null;
  }
  if (!quiet && was === 'guest') toast(`Left ${name || 'the'} session.`, { icon: 'users' });
  if (!quiet && was === 'host') toast('Ended Music Together.', { icon: 'users' });
  changed();
}

/** Saves the current Jam so Tint rejoins right after an update restart. Returns a cancel fn. */
export function prepareRestart() {
  if (!session.code || (session.role !== 'host' && session.role !== 'guest')) return null;
  restarting = true;
  const resume = session.role === 'host' && guests.size > 0
    ? { code: session.code, role: 'guest', at: Date.now() }
    : { code: session.code, role: session.role, jam: session.jam, at: Date.now() };
  try { localStorage.setItem(RESUME_KEY, JSON.stringify(resume)); } catch { /* ignore */ }
  if (session.role === 'host' && guests.size > 0) {
    const nextId = pickNextHost();
    if (nextId) send({ type: 'handoff', to: nextId, fromHost: room.me, leaving: true, state: handoffPayload({ leaving: true }) });
  }
  return () => {
    restarting = false;
    try { localStorage.removeItem(RESUME_KEY); } catch { /* ignore */ }
  };
}

// ---- start --------------------------------------------------------------------------------------

function needsSpotify(track) {
  return session.role === 'host' && prefs.mainService === 'spotify'
    && (track?.source === 'apple' || (track?.source === 'youtube' && services().includes('spotify')));
}

function hostRoute(track) {
  if (!needsSpotify(track)) return null;
  if (!services().includes('spotify')) return Promise.resolve(null);
  const active = room;
  spotify.connectPlayer().catch(() => {});
  return resolve(toWire(track)).then(result => {
    if (active !== room || !needsSpotify(track)) return track;
    if (result?.service !== 'spotify') return null;
    const replacement = { ...result.track };
    if (addedBy.has(track)) addedBy.set(replacement, addedBy.get(track));
    return replacement;
  });
}

export function initTogether() {
  player.setGuard(guard, hostRoute, () => arrange(false));
  let main = prefs.mainService;
  onPrefs(() => {
    if (main === prefs.mainService) return;
    main = prefs.mainService;
    if (needsSpotify(player.current())) player.routeCurrent();
    if (session.role === 'guest' && shared && player.current()?.source !== main) {
      turnShown = null;
      follow();
    }
  });
  player.on((kind) => {
    if (kind === 'time' || kind === 'seek' || kind === 'track' || (kind === 'state' && player.state.playing !== mark.running)) remark();
    if (session.role === 'host') {
      if (kind === 'track') {
        turn++;
        arrange();
        tellSoon(); // Send loading immediately. Enrich the description independently.
        const { state } = player;
        const ahead = [player.current(), ...state.queue.slice(state.index + 1, state.index + 3)];
        for (const track of ahead.slice(1)) {
          if (needsSpotify(track)) resolve(toWire(track));
        }
        Promise.race([Promise.all(ahead.map(withIsrc)), new Promise((r) => setTimeout(r, 1500))]).then(tellSoon);
      }
      else if (kind === 'state' || kind === 'seek' || kind === 'queue') tellSoon();
    } else if (session.role === 'guest' && kind === 'state') {
      if (player.state.playing) session.waiting = false;
      // A song that has just started sounding is put in step at once.
      setTimeout(keepInStep, 300);
    }
  });
  window.addEventListener('pagehide', () => { if (!restarting) leave({ quiet: true }); });
  update.setBeforeRestart(prepareRestart);
  // Resume a Jam that was active when restarting to apply an update.
  try {
    const raw = localStorage.getItem(RESUME_KEY);
    if (raw) {
      localStorage.removeItem(RESUME_KEY);
      const saved = JSON.parse(raw);
      const code = codeIn(saved?.code);
      if (code && Date.now() - (Number(saved.at) || 0) < RESUME_MAX_MS) {
        setTimeout(() => {
          if (session.role) return;
          if (saved.role === 'host') host({ code, jam: saved.jam, toastText: 'Reopened your Jam after updating.' }).catch(() => {});
          else join(code, { toastText: 'Rejoined your Jam after updating.' }).catch(() => {});
        }, 600);
      }
    }
  } catch { /* corrupt resume state: ignore */ }
}

/** A word on how this PC is playing the host's song, for the page. */
export function viaText() {
  const via = session.via;
  if (!session.now) return 'Nothing is playing yet.';
  if (!via) return 'Looking for this song on your services…';
  if (via.via === 'none') return "This one isn't on your services or this PC, so you'll sit it out. You'll join in with the next song.";
  const where = SERVICE_NAMES[via.service];
  if (via.via === 'same') return `Playing the same song from your ${where}.`;
  if (via.via === 'file') return 'Playing your own copy, a file on this PC.';
  return `Playing a matching recording from your ${where}.`;
}

export { SERVICE_NAMES };
