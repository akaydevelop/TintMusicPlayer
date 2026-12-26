// Unified Liked songs across Apple Music, Spotify, YouTube Music, and Tint's own local collection.
// Likes sync straight back to the song's native platform when signed in; local PC tracks stay in Tint.

import * as collection from './collection.js';
import * as apple from './apple.js';
import * as youtube from './youtube.js';
import * as spotify from './spotify.js';
import { prefs } from './prefs.js';

export const LIKED_HREF = collection.LIKED_HREF;

const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
let rev = 0; // bumps on every like/shelf change so derived indexes can be cached between them
const emit = () => { rev++; listeners.forEach((fn) => fn()); };

// Optimistic heart state while a platform API call is in flight (keyed by track.id).
const pending = new Map();

// Forward changes from every underlying source.
collection.onChange(emit);
apple.onChange(() => { if (apple.isSignedIn()) apple.favoriteSongs(); emit(); });
youtube.onChange(() => { if (youtube.isSignedIn()) youtube.librarySongs(); emit(); });
spotify.onChange(() => { if (spotify.isSignedIn()) spotify.librarySongs(); emit(); });

/** Triggers loading of every signed-in platform's Liked playlist in the background. */
export function warm() {
  if (apple.isSignedIn()) apple.favoriteSongs();
  if (youtube.isSignedIn()) youtube.librarySongs();
  if (spotify.isSignedIn()) spotify.librarySongs();
}

function songKeyRaw(t) {
  const title = t.title.toLowerCase()
    .replace(/\s*[\(\[](?:feat\.?|ft\.?|with|remaster(?:ed)?|live|version|radio edit|deluxe|bonus)[^\)\]]*[\)\]]/gi, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const artist = (t.artist || '').toLowerCase()
    .split(/\s*(?:,|&|\bfeat\.?|\bft\.|\bwith\b|×)\s*/i)[0]
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return title ? `${title}\u0001${artist}` : '';
}

function songKeyMemo(t) {
  if (!t?.title) return '';
  const cached = keyMemo.get(t);
  if (cached !== undefined) return cached;
  const key = songKeyRaw(t);
  keyMemo.set(t, key);
  return key;
}
const keyMemo = new WeakMap();

/** Raw per-source liked tracks (triggering loads when signed in). */
let rawCache = { rev: -1, value: null };
function rawSources() {
  if (rawCache.rev !== rev) {
    rawCache = {
      rev,
      value: {
        local: collection.liked()?.tracks || [],
        apple: apple.isSignedIn() ? apple.favoriteSongs() : null,
        youtube: youtube.isSignedIn() ? youtube.librarySongs() : null,
        spotify: spotify.isSignedIn() ? spotify.librarySongs() : null,
      },
    };
  }
  return rawCache.value;
}

// O(1) lookup indexes, rebuilt once per change instead of scanning thousands of likes per row.
let indexCache = { rev: -1 };
function buildIndex(list) {
  const ids = new Set(), apple = new Set(), yt = new Set(), sp = new Set();
  const keys = new Set();
  for (const t of list || []) {
    if (!t) continue;
    if (t.id) ids.add(t.id);
    if (t.appleId) apple.add(t.appleId);
    if (t.youtubeId) yt.add(t.youtubeId);
    if (t.spotifyId) sp.add(t.spotifyId);
    const key = songKeyMemo(t);
    if (key) keys.add(key);
  }
  return { ids, apple, yt, sp, keys };
}
function indexes() {
  if (indexCache.rev === rev) return indexCache;
  const raw = rawSources();
  const am = raw.apple ? buildIndex(raw.apple.items) : null;
  const yt = raw.youtube ? buildIndex(raw.youtube.items) : null;
  const sp = raw.spotify ? buildIndex(raw.spotify.items) : null;
  const crossKeys = new Set();
  for (const part of [am, sp, yt]) if (part) for (const key of part.keys) crossKeys.add(key);
  indexCache = { rev, local: buildIndex(raw.local), am, yt, sp, crossKeys };
  return indexCache;
}
const hasAnyId = (ix, track) => !!ix && (
  (track.id && ix.ids.has(track.id)) ||
  (track.appleId && ix.apple.has(track.appleId)) ||
  (track.youtubeId && ix.yt.has(track.youtubeId)) ||
  (track.spotifyId && ix.sp.has(track.spotifyId))
);

/** Whether `track` is liked on its native platform, in Tint, or in another signed-in platform's Liked list. */
export function isLiked(track) {
  if (!track?.id) return false;
  if (pending.has(track.id)) return pending.get(track.id);
  const ix = indexes();
  if (hasAnyId(ix.local, track)) return true;
  if (track.source === 'apple' && hasAnyId(ix.am, track)) return true;
  if (track.source === 'youtube' && hasAnyId(ix.yt, track)) return true;
  if (track.source === 'spotify' && hasAnyId(ix.sp, track)) return true;
  const key = songKeyMemo(track);
  return !!key && ix.crossKeys.has(key);
}

/**
 * Returns the merged Liked songs across all signed-in platforms + Tint's local likes,
 * deduplicated while preferring the user's main service.
 */
const mergedCache = new Map();
let mergedRev = -1;
export function merged({ source = 'all' } = {}) {
  if (mergedRev !== rev) { mergedCache.clear(); mergedRev = rev; }
  const cacheKey = `${source}\u0000${prefs.mainService}`;
  let result = mergedCache.get(cacheKey);
  if (!result) {
    result = computeMerged(source);
    mergedCache.set(cacheKey, result);
  }
  return {
    ...result,
    tracks: result.tracks.slice(),
    activeSources: result.activeSources.slice(),
    loading: result.loading.slice(),
    counts: { ...result.counts },
  };
}

function computeMerged(source) {
  const raw = rawSources();
  const order = [prefs.mainService, 'apple', 'spotify', 'youtube', 'local']
    .filter((s, i, arr) => s && ['apple', 'spotify', 'youtube', 'local'].includes(s) && arr.indexOf(s) === i);

  const buckets = {
    local: raw.local,
    apple: raw.apple?.items || [],
    youtube: raw.youtube?.items || [],
    spotify: raw.spotify?.items || [],
  };

  const activeSources = [
    raw.apple && 'Apple Music',
    raw.spotify && 'Spotify',
    raw.youtube && 'YouTube Music',
    raw.local.length && 'This PC',
  ].filter(Boolean);

  const loading = [
    raw.apple?.state === 'loading' && 'Apple Music',
    raw.spotify?.state === 'loading' && 'Spotify',
    raw.youtube?.state === 'loading' && 'YouTube Music',
  ].filter(Boolean);

  if (source !== 'all') {
    return {
      tracks: (buckets[source] || []).filter((t) => pending.get(t.id) !== false),
      activeSources,
      loading,
      counts: {
        local: buckets.local.length,
        apple: buckets.apple.length,
        youtube: buckets.youtube.length,
        spotify: buckets.spotify.length,
      },
    };
  }

  const byKey = new Map();
  const tracks = [];
  for (const src of order) {
    for (const track of buckets[src] || []) {
      if (pending.get(track.id) === false) continue;
      const key = songKeyMemo(track) || track.id;
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.likedSources.includes(src)) existing.likedSources.push(src);
        continue;
      }
      const entry = { track, likedSources: [src] };
      byKey.set(key, entry);
      tracks.push(entry);
    }
  }

  return {
    tracks: tracks.map((e) => e.track),
    activeSources,
    loading,
    counts: {
      local: buckets.local.length,
      apple: buckets.apple.length,
      youtube: buckets.youtube.length,
      spotify: buckets.spotify.length,
    },
  };
}

/** True when any signed-in service or local collection can supply Liked songs. */
export function hasUnifiedLiked() {
  const { local, apple: am, youtube: yt, spotify: sp } = rawSources();
  return local.length > 0 || !!am || !!yt || !!sp;
}

/** Synthetic pinned card for the unified Liked songs playlist shown in Home and Playlists. */
export function likedCard() {
  if (!hasUnifiedLiked()) return null;
  const info = merged();
  const saved = collection.liked();
  const subtitle = info.activeSources.length
    ? info.activeSources.join(' · ')
    : 'In Tint';
  return {
    id: 'liked',
    source: 'tint',
    href: LIKED_HREF,
    kind: 'liked',
    title: 'Liked songs',
    artist: subtitle,
    art: null,
    tracks: info.tracks,
    pinned: saved ? !!saved.pinned : true,
    pinnedAt: saved?.pinnedAt || 1,
    tags: saved?.tags || [],
  };
}

/** Identifies a platform's standalone Liked playlist so Playlists can replace it with the unified one. */
export function isPlatformLikedPlaylist(item) {
  if (!item) return false;
  if (item.source === 'youtube' && item.id === 'VLLM') return true;
  if (apple.isFavoritePlaylist(item)) return true;
  return false;
}

const SERVICE_LABEL = { apple: 'Apple Music', youtube: 'YouTube Music', spotify: 'Spotify', local: 'Tint' };

/**
 * Likes or unlikes a song and syncs it to the song's native platform (or Tint for local tracks).
 * When unliking a track that's liked on multiple signed-in platforms, removes it across them too.
 */
export async function toggleLike(track) {
  if (!track?.id) return { liked: false, syncedTo: [] };
  const next = !isLiked(track);
  pending.set(track.id, next);
  emit();

  const synced = [];
  const tasks = [];

  try {
    if (next) {
      if (track.source === 'apple' && apple.isSignedIn()) {
        tasks.push(apple.setLiked(track, true).then(() => synced.push('Apple Music')));
      } else if (track.source === 'youtube' && youtube.isSignedIn()) {
        tasks.push(youtube.setLiked(track, true).then(() => synced.push('YouTube Music')));
      } else if (track.source === 'spotify' && spotify.isSignedIn()) {
        tasks.push(spotify.setLiked(track, true).then(() => synced.push('Spotify')));
      } else {
        if (!collection.isLiked(track)) collection.toggleLike(track);
        synced.push('Tint');
      }
    } else {
      const { local, apple: am, youtube: yt, spotify: sp } = rawSources();
      const key = songKeyMemo(track);
      const sameIds = (a, b) => (a.id && b.id && a.id === b.id)
        || (a.appleId && b.appleId && a.appleId === b.appleId)
        || (a.youtubeId && b.youtubeId && a.youtubeId === b.youtubeId)
        || (a.spotifyId && b.spotifyId && a.spotifyId === b.spotifyId);
      const matchIn = (list) => list?.find((t) => sameIds(t, track) || (key && songKeyMemo(t) === key));

      if (local.some((t) => sameIds(t, track) || (key && songKeyMemo(t) === key))) {
        const hit = matchIn(local);
        if (hit) collection.removeTrack(LIKED_HREF, hit.id);
        synced.push('Tint');
      }
      if (apple.isSignedIn()) {
        const hit = track.source === 'apple' ? track : matchIn(am?.items);
        if (hit) tasks.push(apple.setLiked(hit, false).then(() => synced.push('Apple Music')));
      }
      if (youtube.isSignedIn()) {
        const hit = track.source === 'youtube' ? track : matchIn(yt?.items);
        if (hit) tasks.push(youtube.setLiked(hit, false).then(() => synced.push('YouTube Music')));
      }
      if (spotify.isSignedIn()) {
        const hit = track.source === 'spotify' ? track : matchIn(sp?.items);
        if (hit) tasks.push(spotify.setLiked(hit, false).then(() => synced.push('Spotify')));
      }
    }

    if (tasks.length) await Promise.all(tasks);
    pending.delete(track.id);
    emit();
    return { liked: next, syncedTo: synced.length ? synced : [SERVICE_LABEL[track.source] || 'Tint'] };
  } catch (e) {
    pending.delete(track.id);
    emit();
    throw e;
  }
}
