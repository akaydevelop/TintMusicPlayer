// Apple Music, through Apple's own MusicKit library. MusicKit handles sign-in, streaming and
// the DRM; this module loads it on demand and turns its responses into the app's plain objects.

import { get } from './api.js';
import { bestMatch, sameName } from './match.js';
import { libraryShelf } from './library-shelf.js';
import { prefs } from './prefs.js';

const MUSICKIT_URL = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';

let music = null;
let status = 'off'; // off | loading | ready | error
let problem = null;
let tokenSource = null; // pasted | key | web
const wired = new WeakSet();
const listeners = new Set();

export const isEnabled = () => prefs.apple?.enabled !== false;
export const instance = () => (isEnabled() ? music : null);
export const getStatus = () => (isEnabled() ? status : 'off');
export const getProblem = () => (isEnabled() ? problem : null);
export const isAuthorized = () => !!music?.isAuthorized;
export const isSignedIn = () => isEnabled() && !!music?.isAuthorized;
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const changed = () => listeners.forEach((fn) => fn());

/** Resolves once MusicKit has finished setting up (or failed to), straight away if it isn't. */
export function settled() {
  if (status !== 'loading') return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onChange(() => { if (status !== 'loading') { stop(); resolve(); } });
  });
}

function loadMusicKit() {
  if (window.MusicKit) return Promise.resolve();
  // An earlier build switched MusicKit to its experimental HLS song route to get around refused
  // explicit songs. It didn't help (Apple's licence server makes the same refusal) and it started
  // playback less reliably, so make sure the switch is gone before the script reads it.
  try { localStorage.removeItem('mk-hlsjs-song-playback'); } catch { /* storage unavailable */ }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Apple's player didn't load. Check your internet connection.")), 20000);
    document.addEventListener('musickitloaded', () => { clearTimeout(timer); resolve(); }, { once: true });
    const script = document.createElement('script');
    script.src = MUSICKIT_URL;
    script.async = true;
    script.onerror = () => { clearTimeout(timer); reject(new Error("Apple's player didn't load. Check your internet connection.")); };
    document.head.append(script);
  });
}

async function configure(token) {
  music = await window.MusicKit.configure({
    developerToken: token,
    app: { name: 'Tint', build: '0.1.0' },
  });
  try { music.bitrate = window.MusicKit.PlaybackBitrate.HIGH; } catch { /* older builds */ }
  if (!wired.has(music)) {
    wired.add(music);
    music.addEventListener('authorizationStatusDidChange', () => { clearLibrary(); changed(); });
  }
}

/** Sets MusicKit up if a developer token is available. Safe to call again after settings change. */
export async function init({ reuse = false } = {}) {
  if (status === 'loading') return;
  if (!isEnabled()) {
    if (music) {
      try { music.pause?.()?.catch?.(() => {}); } catch { /* nothing was playing */ }
    }
    status = 'off';
    problem = null;
    changed();
    return;
  }
  if (reuse && music && tokenSource) {
    status = 'ready';
    problem = null;
    changed();
    return;
  }
  status = 'loading';
  problem = null;
  changed();
  try {
    let { token, error, source } = await get('/api/apple-token');
    if (!token) {
      status = 'off';
      problem = error || null;
      return;
    }
    tokenSource = source;
    await loadMusicKit();
    await configure(token);
    // One cheap request proves Apple accepts the token, so a bad one shows up here and not at sign-in.
    try {
      await call('/v1/storefronts/us');
    } catch (e) {
      if (source !== 'web') throw e;
      // Apple rotates the web player's token now and then. Read the current one and try once more.
      ({ token, error } = await get('/api/apple-token?fresh=1'));
      if (!token) throw new Error(error || e.message);
      await configure(token);
      await call('/v1/storefronts/us');
    }
    status = 'ready';
  } catch (e) {
    music = null;
    status = 'error';
    problem = e?.message || String(e);
  } finally {
    changed();
  }
}

export async function signIn() {
  if (!isEnabled()) throw new Error('Apple Music is turned off in Settings.');
  if (!music) throw new Error('Apple Music is not set up yet.');
  await music.authorize();
  clearLibrary({ forget: true });
  changed();
}

export async function signOut() {
  if (!music) return;
  await music.unauthorize();
  clearLibrary({ forget: true });
  changed();
}

// ---- explicit songs -----------------------------------------------------------------------------

// Apple's player keeps explicit songs switched off by default for accounts in some countries
// (Brazil among them) and remembers the choice per sign-in. Apple's servers hold a second,
// account-wide restriction that only Apple's own settings can lift.

export const explicitAllowed = () => isEnabled() && !!music && music.restrictedEnabled !== true;

export function setExplicitAllowed(on) {
  if (!music) return;
  music.restrictedEnabled = !on;
  changed();
}

// ---- requests -----------------------------------------------------------------------------------

/** MusicKit reports failures as bare status codes. Say what they mean and what to do. */
function explain(e) {
  const text = String(e?.message || e?.errorCode || e);
  const code = Number(e?.status || e?.response?.status || (/^\d{3}$/.test(text) ? text : 0));
  if (code === 401) {
    return new Error(tokenSource === 'web'
      ? "Apple didn't accept the web player's token. Their site may have changed; try again later."
      : "Apple didn't accept the developer token. Check the Team ID, the Key ID and the key in Settings.");
  }
  if (code === 403) return new Error(isSignedIn() ? "Apple Music refused that. Your sign-in may have expired: sign out and in again in Settings." : 'Sign in to Apple Music first.');
  if (code === 404) return new Error("Apple Music doesn't have that any more.");
  if (code === 429) return new Error('Apple Music is asking us to slow down. Try again in a moment.');
  if (code >= 500) return new Error('Apple Music is having trouble right now. Try again in a moment.');
  if (/failed to fetch|network/i.test(text)) return new Error("Can't reach Apple Music. Check your internet connection.");
  return e instanceof Error ? e : new Error(text);
}

async function call(path, params) {
  if (!isEnabled()) throw new Error('Apple Music is turned off in Settings.');
  if (!music) throw new Error('Apple Music is not set up yet.');
  try {
    const res = await music.api.music(path, params);
    return res.data;
  } catch (e) {
    throw explain(e);
  }
}

/** Authenticated write request (PUT / POST / DELETE) to Apple Music's REST API using MusicKit's active tokens. */
async function mutate(path, { method = 'POST', body = null } = {}) {
  if (!music || !isSignedIn()) throw new Error('Sign in to Apple Music first.');
  const url = 'https://api.music.apple.com' + path.replace('{{storefrontId}}', music.storefrontId || 'us');
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${music.developerToken}`,
      'Music-User-Token': music.musicUserToken,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) throw explain({ status: res.status, message: json?.errors?.[0]?.detail || json?.errors?.[0]?.title || String(res.status) });
  return json;
}

const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const usableEnglish = (track, text) => {
  const name = text?.trim();
  return name && name !== track.title.trim() && /[A-Za-z]/.test(name) && !JAPANESE.test(name) ? name : null;
};

const englishTitles = new Map();
/** Read the official English catalog name for the same recording, without delaying playback. */
export async function englishTitle(track) {
  if (!JAPANESE.test(track?.title || '')) return null;
  if (track.englishTitle) return track.englishTitle;
  if (track.source !== 'apple' || !/^\d+$/.test(track.appleId || '') || !instance()) return null;
  const id = track.appleId;
  if (!englishTitles.has(id)) {
    if (englishTitles.size >= 200) englishTitles.delete(englishTitles.keys().next().value);
    const pending = call(`/v1/catalog/us/songs/${id}`, { l: 'en-US' })
      .then((res) => usableEnglish(track, res.data?.[0]?.attributes?.name))
      .catch(() => { englishTitles.delete(id); return null; });
    englishTitles.set(id, pending);
  }
  return englishTitles.get(id);
}

/** Those names for a whole album in as few requests as it takes, kept on the songs. True if any turned up. */
export async function findEnglishTitles(tracks) {
  if (!instance()) return false;
  const wanted = tracks.filter((t) => !t.englishTitle && t.source === 'apple' && JAPANESE.test(t.title) && /^\d+$/.test(t.appleId || ''));
  let found = false;
  for (let i = 0; i < wanted.length; i += 100) {
    const some = wanted.slice(i, i + 100);
    const res = await call('/v1/catalog/us/songs', { ids: some.map((t) => t.appleId).join(','), l: 'en-US' }).catch(() => null);
    const names = new Map((res?.data || []).map((r) => [r.id, r.attributes?.name]));
    for (const track of some) {
      track.englishTitle = usableEnglish(track, names.get(track.appleId)) || undefined;
      if (track.englishTitle) found = true;
    }
  }
  return found;
}

/**
 * A catalog song's lyrics as Apple keeps them: a TTML document, timed line by line when Apple has
 * the times. Null for a song Apple has no lyrics for, and for one this sign-in can't read them for.
 */
export async function lyricsOf(track) {
  if (track?.source !== 'apple' || !/^\d+$/.test(track.appleId || '') || !isSignedIn()) return null;
  for (const kind of ['syncedLyrics', 'lyrics']) {
    try {
      const res = await call(`/v1/catalog/{{storefrontId}}/songs/${track.appleId}/${kind}`);
      const ttml = res.data?.[0]?.attributes?.ttml;
      if (ttml) return ttml;
    } catch {
      // Not there, or not allowed; the other kind, or another service, may have them.
    }
  }
  return null;
}

/** Walks a paged collection, handing each page to `onPage` as it arrives. */
async function eachPage(path, params, onPage, { max = 20000 } = {}) {
  let offset = 0;
  while (offset < max) {
    const page = await call(path, { ...params, limit: 100, offset });
    const items = page.data || [];
    if (items.length && onPage(items) === false) break;
    if (!page.next || !items.length) break;
    offset += items.length;
  }
}

// ---- normalising --------------------------------------------------------------------------------

function artOf(artwork) {
  if (!artwork?.url) return null;
  return { url: artwork.url, bg: artwork.bgColor, fg: artwork.textColor1 };
}

function toSong(r) {
  const a = r.attributes || {};
  const play = a.playParams;
  return {
    id: 'a:' + r.id,
    source: 'apple',
    // Catalogue ids stream most reliably; library-only uploads fall back to their library id.
    appleId: play?.catalogId || play?.id || r.id,
    title: a.name || 'Untitled',
    artist: a.artistName || '',
    album: a.albumName || '',
    duration: (a.durationInMillis || 0) / 1000,
    trackNo: a.trackNumber || 0,
    discNo: a.discNumber || 1,
    art: artOf(a.artwork),
    explicit: a.contentRating === 'explicit',
    isrc: a.isrc || null,
    playable: !!play,
    reason: play ? null : "This song isn't available to stream.",
  };
}

function toAlbum(r) {
  const a = r.attributes || {};
  return {
    id: r.id,
    source: 'apple',
    title: a.name || 'Untitled',
    artist: a.artistName || '',
    year: (a.releaseDate || '').slice(0, 4),
    added: a.dateAdded ? Date.parse(a.dateAdded) / 1000 : 0,
    count: a.trackCount || 0,
    art: artOf(a.artwork),
    href: `#/album/a/${encodeURIComponent(r.id)}`,
  };
}

const FAVORITE_ART_TOKEN = '47a3c06a-ab88-4d36-a040-41d730e71d45';
const FAVORITE_NAMES = new Set([
  'favorite songs', 'favourite songs', 'músicas favoritas', 'canciones favoritas',
  'chansons favorites', 'lieblingstitel', 'brani preferiti', 'お気に入りの曲', '즐겨찾는 노래', '喜爱的歌曲',
]);

function isFavoriteAttributes(a) {
  if (!a || a.canEdit) return false;
  if (a.artwork?.url?.includes(FAVORITE_ART_TOKEN)) return true;
  return !a.hasCatalog && !a.isPublic && FAVORITE_NAMES.has((a.name || '').trim().toLowerCase());
}

export const isFavoritePlaylist = (item) => !!item && item.source === 'apple' && !!item.isFavorites;

function toPlaylist(r) {
  const a = r.attributes || {};
  return {
    id: r.id,
    source: 'apple',
    title: a.name || 'Untitled',
    artist: a.curatorName || (r.type === 'library-playlists' ? 'Your playlist' : ''),
    description: a.description?.short || a.description?.standard || '',
    art: artOf(a.artwork),
    canEdit: !!a.canEdit,
    isFavorites: isFavoriteAttributes(a),
    href: `#/playlist/a/${encodeURIComponent(r.id)}`,
  };
}

function toArtist(r) {
  const a = r.attributes || {};
  return {
    id: r.id,
    title: a.name || '',
    art: artOf(a.artwork),
    href: `#/artist/a/${encodeURIComponent(r.id)}`,
  };
}

const isSong = (r) => r.type === 'songs' || r.type === 'library-songs';

function toCard(r) {
  if (r.type === 'albums' || r.type === 'library-albums') return toAlbum(r);
  if (r.type === 'playlists' || r.type === 'library-playlists') return toPlaylist(r);
  return null;
}

// ---- the signed-in library ----------------------------------------------------------------------

const lib = { favorites: { items: [], state: 'idle', playlistId: null } };

const shelf = (kind, path, map) => libraryShelf('apple', kind, {
  signedIn: isSignedIn,
  changed: () => changed(),
  fetchAll: (add) => eachPage(path, {}, (items) => add(items.map(map).filter(Boolean))),
});
const shelves = {
  albums: shelf('albums', '/v1/me/library/albums', toAlbum),
  songs: shelf('songs', '/v1/me/library/songs', (r) => (isSong(r) ? toSong(r) : null)),
  playlists: shelf('playlists', '/v1/me/library/playlists', toPlaylist),
};

function clearLibrary({ forget = false } = {}) {
  for (const s of Object.values(shelves)) s.clear({ forget });
  Object.assign(lib.favorites, { items: [], state: 'idle', error: null, playlistId: null });
}

/** Each returns { items, state } straight away: the copy saved last time, or filled in as pages arrive. */
export const libraryAlbums = () => shelves.albums.read();
export const librarySongs = () => shelves.songs.read();
export const libraryPlaylists = () => shelves.playlists.read();
/** Asks Apple Music for the whole library again. */
export function refreshLibrary() {
  for (const s of Object.values(shelves)) s.refresh();
}

/** Loads the user's Apple Music Favorite Songs playlist (for Tint's unified Liked songs). */
export function favoriteSongs() {
  const part = lib.favorites;
  if (part.state !== 'idle' || !isSignedIn()) return part;
  part.state = 'loading';
  (async () => {
    // Wait for playlists or fetch them directly to find the Favorite Songs playlist ID.
    let fav = libraryPlaylists().items.find((p) => p.isFavorites);
    if (!fav) {
      const found = [];
      await eachPage('/v1/me/library/playlists', {}, (items) => {
        for (const r of items) {
          const p = toPlaylist(r);
          if (p.isFavorites) found.push(p);
        }
      }, { max: 500 });
      fav = found[0] || null;
    }
    if (!fav) {
      part.state = 'done';
      changed();
      return;
    }
    part.playlistId = fav.id;
    const pl = await playlist(fav.id);
    part.items = pl.tracks || [];
    part.state = 'done';
    changed();
  })().catch((e) => {
    part.state = 'error';
    part.error = e?.message || String(e);
    changed();
  });
  return part;
}

/** User-owned editable Apple Music playlists. */
export function editablePlaylists() {
  if (!isSignedIn()) return [];
  return libraryPlaylists().items.filter((p) => p.canEdit);
}

/** Favorites or unfavorites a song on Apple Music and updates the local cached Favorite Songs list. */
export async function setLiked(track, liked) {
  if (!isSignedIn()) throw new Error('Sign in to Apple Music first.');
  const id = track?.appleId;
  if (!id) throw new Error("This song doesn't have an Apple Music ID.");
  const kind = /^\d+$/.test(id) ? 'songs' : 'library-songs';
  await mutate(`/v1/me/ratings/${kind}/${encodeURIComponent(id)}`, liked
    ? { method: 'PUT', body: { type: 'rating', attributes: { value: 1 } } }
    : { method: 'DELETE' });
  const list = lib.favorites.items;
  const exists = list.some((t) => t.appleId === id || t.id === track.id);
  if (liked && !exists) lib.favorites.items = [track, ...list];
  else if (!liked && exists) lib.favorites.items = list.filter((t) => t.appleId !== id && t.id !== track.id);
  changed();
}

/** Adds one or more songs to an Apple Music library playlist (matching cross-platform songs by name). */
export async function addToPlaylist(playlistId, tracks) {
  if (!isSignedIn()) throw new Error('Sign in to Apple Music first.');
  const data = [];
  const seen = new Set();
  for (const t of tracks) {
    let id = t?.source === 'apple' ? t.appleId : null;
    if (!id && t?.title) {
      const match = await findSong(t).catch(() => null);
      id = match?.appleId || null;
    }
    if (id && !seen.has(id)) {
      seen.add(id);
      data.push({ id, type: /^\d+$/.test(id) ? 'songs' : 'library-songs' });
    }
  }
  if (!data.length) throw new Error("Couldn't find matching songs on Apple Music.");
  await mutate(`/v1/me/library/playlists/${encodeURIComponent(playlistId)}/tracks`, { method: 'POST', body: { data } });
  return data.length;
}

/** Creates a new Apple Music library playlist, optionally seeded with songs. */
export async function createPlaylist(title, tracks = []) {
  if (!isSignedIn()) throw new Error('Sign in to Apple Music first.');
  const clean = String(title || '').trim().slice(0, 80);
  if (!clean) return null;
  const data = [];
  const seen = new Set();
  for (const t of tracks) {
    let id = t?.source === 'apple' ? t.appleId : null;
    if (!id && t?.title) {
      const match = await findSong(t).catch(() => null);
      id = match?.appleId || null;
    }
    if (id && !seen.has(id)) {
      seen.add(id);
      data.push({ id, type: /^\d+$/.test(id) ? 'songs' : 'library-songs' });
    }
  }
  const body = { attributes: { name: clean } };
  if (data.length) body.relationships = { tracks: { data } };
  const res = await mutate('/v1/me/library/playlists', { method: 'POST', body });
  const created = res?.data?.[0];
  const card = created ? toPlaylist(created) : null;
  if (card) {
    card.canEdit = true;
    shelves.playlists.edit((items) => [card, ...items]);
  }
  return card;
}

/** Adds an Apple Music catalog playlist to the user's Apple Music library. */
export async function savePlaylist(playlistId) {
  if (!isSignedIn()) throw new Error('Sign in to Apple Music first.');
  if (String(playlistId).startsWith('p.')) return; // already a library playlist
  await mutate(`/v1/me/library?ids[playlists]=${encodeURIComponent(playlistId)}`, { method: 'POST' });
}

/** Removes a playlist from the user's Apple Music library (best-effort; Apple restricts API deletion on some accounts). */
export async function removePlaylist(playlistId) {
  if (!isSignedIn()) throw new Error('Sign in to Apple Music first.');
  try {
    await mutate(`/v1/me/library/playlists/${encodeURIComponent(playlistId)}`, { method: 'DELETE' });
  } catch (e) {
    throw new Error("Apple Music doesn't allow third-party apps to delete library playlists. Delete it in Apple Music, or remove its saved copy from Tint.");
  }
  shelves.playlists.edit((items) => items.filter((p) => p.id !== playlistId));
}

// ---- detail pages -------------------------------------------------------------------------------

export async function album(id) {
  const inLibrary = id.startsWith('l.');
  const base = inLibrary ? `/v1/me/library/albums/${id}` : `/v1/catalog/{{storefrontId}}/albums/${id}`;
  const res = await call(base, { include: 'tracks,artists' });
  const r = res.data[0];
  const info = toAlbum(r);
  let rows = r.relationships?.tracks?.data || [];
  if (r.relationships?.tracks?.next) {
    rows = [];
    await eachPage(`${base}/tracks`, {}, (items) => { rows = rows.concat(items); });
  }
  const tracks = rows.filter(isSong).map((row) => {
    const song = toSong(row);
    if (!song.art) song.art = info.art;
    if (!song.album) song.album = info.title;
    return song;
  });
  const artistId = !inLibrary ? r.relationships?.artists?.data?.[0]?.id : null;
  return { ...info, tracks, artistHref: artistId ? `#/artist/a/${encodeURIComponent(artistId)}` : null };
}

export async function playlist(id) {
  const inLibrary = id.startsWith('p.');
  const base = inLibrary ? `/v1/me/library/playlists/${id}` : `/v1/catalog/{{storefrontId}}/playlists/${id}`;
  const res = await call(base, inLibrary ? {} : { include: 'tracks' });
  const r = res.data[0];
  const info = toPlaylist(r);
  let rows = r.relationships?.tracks?.data || [];
  if (inLibrary || r.relationships?.tracks?.next) {
    rows = [];
    await eachPage(`${base}/tracks`, {}, (items) => { rows = rows.concat(items); });
  }
  return { ...info, tracks: rows.filter(isSong).map(toSong) };
}

export async function artist(id) {
  const res = await call(`/v1/catalog/{{storefrontId}}/artists/${id}`, { views: 'top-songs,full-albums,singles' });
  const r = res.data[0];
  const views = r.views || {};
  return {
    ...toArtist(r),
    songs: (views['top-songs']?.data || []).filter(isSong).map(toSong),
    albums: (views['full-albums']?.data || []).map(toAlbum),
    singles: (views.singles?.data || []).map(toAlbum),
  };
}

/**
 * Everything an artist profile takes from Apple Music: the photo, the genres, the top songs and the
 * whole discography, with albums, EPs and singles apart (Apple lists EPs among the singles, with
 * " - EP" after the name), then live albums, compilations and similar artists.
 */
export async function artistProfile(id) {
  const base = `/v1/catalog/{{storefrontId}}/artists/${id}`;
  const res = await call(base, { views: 'top-songs,full-albums,singles,live-albums,compilation-albums,similar-artists' });
  const r = res.data[0];
  const views = r.views || {};
  // A view brings its first few; the rest of a long one is fetched in full.
  const whole = async (name) => {
    if (!views[name]?.next) return views[name]?.data || [];
    let rows = [];
    await eachPage(`${base}/view/${name}`, {}, (items) => { rows = rows.concat(items); }, { max: 500 });
    return rows;
  };
  const [albums, singles, live, compilations] = await Promise.all(['full-albums', 'singles', 'live-albums', 'compilation-albums'].map(whole));
  const releases = singles.map(toAlbum);
  const plainTitle = (album) => ({ ...album, title: album.title.replace(/ - (EP|Single)$/, '') });
  return {
    ...toArtist(r),
    genres: r.attributes?.genreNames || [],
    songs: (views['top-songs']?.data || []).filter(isSong).map(toSong),
    albums: albums.map(toAlbum),
    eps: releases.filter((a) => / - EP$/.test(a.title)).map(plainTitle),
    singles: releases.filter((a) => !/ - EP$/.test(a.title)).map(plainTitle),
    live: live.map(toAlbum),
    compilations: compilations.map(toAlbum),
    similar: (views['similar-artists']?.data || []).map(toArtist),
  };
}

/** The Apple Music artist going by `name`, or null. Only the same name counts. */
export async function findArtist(name) {
  return (await findArtists(name))[0] || null;
}

/** Up to 5 Apple Music artist IDs going by `name` (handles shared names like "Eve"). */
export async function findArtists(name) {
  const res = await call('/v1/catalog/{{storefrontId}}/search', { term: name, types: 'artists', limit: 10 });
  return [...new Set((res.results?.artists?.data || [])
    .filter((r) => sameName(r.attributes?.name, name))
    .map((r) => r.id))].slice(0, 5);
}

/** The Apple Music artist of a catalog song, or null. */
export async function artistOfSong(song) {
  if (!/^\d+$/.test(song?.appleId || '')) return null;
  const res = await call(`/v1/catalog/{{storefrontId}}/songs/${song.appleId}`, { include: 'artists' });
  return res.data?.[0]?.relationships?.artists?.data?.[0]?.id || null;
}

export async function search(term) {
  const res = await call('/v1/catalog/{{storefrontId}}/search', { term, types: 'songs,albums,playlists,artists', limit: 20 });
  const r = res.results || {};
  return {
    songs: (r.songs?.data || []).map(toSong),
    albums: (r.albums?.data || []).map(toAlbum),
    playlists: (r.playlists?.data || []).map(toPlaylist),
    artists: (r.artists?.data || []).map(toArtist),
  };
}

/** The same recording as `song` (a song from somewhere else) in Apple Music's catalog, or null. */
/** A catalog song's ISRC (the recording's code, the same on every service), or null. */
export async function isrcOf(appleId) {
  if (!isSignedIn() || !/^\d+$/.test(appleId || '')) return null;
  const res = await call(`/v1/catalog/{{storefrontId}}/songs/${appleId}`, {}).catch(() => null);
  return res?.data?.[0]?.attributes?.isrc || null;
}

/** Fetches multiple catalog songs by ID (batching up to 50), returning a Map keyed by song ID. */
export async function songs(ids) {
  const unique = [...new Set((ids || []).filter((id) => /^\d+$/.test(id || '')))];
  const out = new Map();
  if (!instance()) return out;
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    const res = await call('/v1/catalog/{{storefrontId}}/songs', { ids: batch.join(',') }).catch(() => null);
    for (const r of res?.data || []) {
      const found = toSong(r);
      if (found) out.set(r.id, found);
    }
  }
  return out;
}

export async function findSong(song) {
  // A recording has the same ISRC on every service that lists it, so that is asked first.
  if (song.isrc) {
    const same = await call('/v1/catalog/{{storefrontId}}/songs', { 'filter[isrc]': song.isrc })
      .then((res) => (res.data || []).map(toSong).filter((found) => found.playable), () => []);
    if (same.length) return bestMatch(song, same) || same[0];
  }
  const res = await call('/v1/catalog/{{storefrontId}}/search', { term: `${song.title} ${song.artist}`.trim(), types: 'songs', limit: 15 });
  return bestMatch(song, (res.results?.songs?.data || []).map(toSong).filter((found) => found.playable));
}

/** Shelves for the Listen now page: what was played lately, then Apple's picks for this person. */
export async function home() {
  const shelves = [];
  const [recent, picks] = await Promise.allSettled([
    call('/v1/me/recent/played', { limit: 10 }),
    call('/v1/me/recommendations', {}),
  ]);
  if (recent.status === 'fulfilled') {
    const items = (recent.value.data || []).map(toCard).filter(Boolean);
    if (items.length) shelves.push({ title: 'Recently played', items });
  }
  if (picks.status === 'fulfilled') {
    for (const shelf of picks.value.data || []) {
      const items = (shelf.relationships?.contents?.data || []).map(toCard).filter(Boolean);
      const title = shelf.attributes?.title?.stringForDisplay;
      if (items.length && title) shelves.push({ title, items });
    }
  }
  if (!shelves.length && recent.status === 'rejected' && picks.status === 'rejected') throw recent.reason;
  return shelves;
}
