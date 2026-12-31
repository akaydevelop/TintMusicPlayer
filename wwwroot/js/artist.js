// An artist's profile, put together across Apple Music, Spotify, and YouTube Music.
// The main service selected in Settings decides which catalog the page shows; when it
// cannot provide the artist, YouTube Music stands in (never Apple Music unless it is the main).
// Cross-platform matches are ALWAYS verified against overlapping songs or releases so two artists
// who share a name (e.g., Japanese J-pop "Eve" vs. American rapper "Eve") are never mixed together.

import * as apple from './apple.js';
import * as youtube from './youtube.js';
import * as spotify from './spotify.js';
import { local, compareText } from './library.js';
import { prefs } from './prefs.js';

const profiles = new Map();

const SERVICES = ['apple', 'youtube', 'spotify'];
const VALID_MAIN = ['apple', 'youtube', 'spotify', 'pc'];
const SERVICE_NAME = { apple: 'Apple Music', youtube: 'YouTube Music', spotify: 'Spotify' };

function resolveMain(ref) {
  if (VALID_MAIN.includes(ref.main)) return ref.main;
  if (VALID_MAIN.includes(prefs.mainService)) return prefs.mainService;
  if (ref.youtube) return 'youtube';
  if (ref.spotify) return 'spotify';
  if (ref.apple) return 'apple';
  return 'pc';
}

function serviceApi(key) {
  if (key === 'apple') return {
    settled: () => apple.settled(), ready: () => !!apple.instance(), load: apple.artistProfile,
    findSong: apple.findSong, artistOfSong: apple.artistOfSong, findArtists: apple.findArtists,
  };
  if (key === 'youtube') return {
    settled: () => youtube.settled(), ready: () => youtube.isReady(), load: youtube.artist,
    findSong: youtube.findSong, artistOfSong: async (song) => song.artistId, findArtists: youtube.findArtists,
  };
  return {
    settled: () => spotify.settled(), ready: () => spotify.isSignedIn(), load: spotify.artist,
    findSong: spotify.findSong, artistOfSong: async (song) => song.artistId, findArtists: spotify.findArtists,
  };
}

// Keep the recommendation's identity for verification. Choose the destination
// when the card opens, including when the original profile came from cache.
export function similarCard(item) {
  const match = /^#\/artist\/([ysal])\//.exec(item.href || '');
  const source = match ? match[1] : 'a';
  return { ...item, href: `#/artist/similar/${source}/${encodeURIComponent(item.id)}/${encodeURIComponent(item.title)}` };
}

export function similarProfile([source, id, name]) {
  const anchor = source === 'y' ? { youtube: id } : source === 's' ? { spotify: id }
    : source === 'a' ? { apple: id } : { name: name || id };
  const main = VALID_MAIN.includes(prefs.mainService) ? prefs.mainService : undefined;
  return profile({ ...anchor, name, main });
}

/** `ref` is { apple }, { youtube }, { spotify } (an artist id there) or { name } (an artist on this PC). */
export async function profile(ref) {
  const main = resolveMain(ref);
  const resolvedRef = { ...ref, main };
  const settles = [youtube.settled()];
  if (main === 'apple' || !!ref.apple) settles.push(apple.settled());
  if (main === 'spotify' || !!ref.spotify) settles.push(spotify.settled());
  await Promise.all(settles);
  const on = {
    apple: (main === 'apple' || !!ref.apple) && serviceApi('apple').ready(),
    youtube: serviceApi('youtube').ready(),
    spotify: (main === 'spotify' || !!ref.spotify) && serviceApi('spotify').ready(),
  };
  const key = JSON.stringify([resolvedRef, on]);
  if (!profiles.has(key)) {
    if (profiles.size >= 20) profiles.delete(profiles.keys().next().value);
    const made = build(resolvedRef, on);
    made.catch(() => profiles.delete(key));
    profiles.set(key, made);
  }
  return profiles.get(key);
}

// A miss on another service, or that service being off or offline, still leaves a page to show.
const quietly = (promise) => promise.catch(() => null);

/** Normalizes a song or album title for cross-platform identity verification. */
function normTitle(text) {
  return String(text || '').toLowerCase()
    .replace(/\s*[\(\[](?:feat\.?|ft\.?|with|remaster(?:ed)?|live|version|radio edit|deluxe|bonus|single|ep)[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*-\s*(?:ep|single|deluxe.*|remaster.*)$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Collects normalized song + release titles from an artist profile (or local tracks/albums). */
function catalogOf(p) {
  const out = new Set();
  if (!p) return out;
  for (const s of p.songs || []) {
    const n = normTitle(s?.title);
    if (n.length >= 2) out.add(n);
    const en = normTitle(s?.englishTitle);
    if (en.length >= 2) out.add(en);
    const alb = normTitle(s?.album);
    if (alb.length >= 2) out.add(alb);
  }
  for (const list of [p.albums, p.eps, p.singles, p.live, p.compilations]) {
    for (const item of list || []) {
      const n = normTitle(item?.title);
      if (n.length >= 2) out.add(n);
    }
  }
  for (const shelf of p.shelves || []) {
    for (const item of shelf.items || []) {
      if (item?.href?.includes('#/album/')) {
        const n = normTitle(item.title);
        if (n.length >= 2) out.add(n);
      }
    }
  }
  return out;
}

/** Returns true if `candidate` shares at least one song or album title with `anchor` (or anchor has no catalog). */
function verifiedMatch(anchorTitles, candidate) {
  if (!candidate) return false;
  if (!anchorTitles.size) return true;
  const candTitles = catalogOf(candidate);
  if (!candTitles.size) return false;
  for (const t of candTitles) {
    if (anchorTitles.has(t)) return true;
  }
  return false;
}

/**
 * Resolves the same artist on another service:
 * 1) First via the primary artist's songs (pinpoints the exact artist even for shared names like "Eve").
 * 2) Otherwise checks same-name candidates one by one, accepting ONLY one whose catalog overlaps.
 */
async function resolveVerified({ name, seedSongs, anchorTitles, findSong, artistOfSong, findArtists, loadProfile }) {
  // 1. Song-anchored lookup first (handles Japanese vs. English artists with identical names).
  if (seedSongs?.length) {
    const viaId = await quietly(viaSongs(seedSongs, findSong, artistOfSong));
    if (viaId) {
      const loaded = await quietly(loadProfile(viaId));
      if (loaded && verifiedMatch(anchorTitles, loaded)) return loaded;
    }
  }
  // 2. Fallback: check up to 3 same-name artist candidates and verify catalog overlap.
  const first = name.split(/\s*(?:,|&|\bfeat\.?|\bft\.|\bwith\b|×)\s*/i)[0].trim();
  const ids = [
    ...(await quietly(findArtists(name)) || []),
    ...(first && first !== name ? (await quietly(findArtists(first)) || []) : []),
  ].filter((id, i, arr) => id && arr.indexOf(id) === i).slice(0, 3);

  for (const id of ids) {
    const loaded = await quietly(loadProfile(id));
    if (loaded && verifiedMatch(anchorTitles, loaded)) return loaded;
  }
  return null;
}

/** Local albums and songs by any of `names`. */
function localForNames(names) {
  const list = names.filter(Boolean);
  const mine = (text) => list.some((name) => compareText(text, name) === 0);
  return {
    albums: local.albums.filter((a) => mine(a.artist)),
    songs: local.tracks.filter((t) => mine(t.artist) || mine(t.albumArtist)),
  };
}

/** YouTube shelves split into sections (album cards) and similar artists. */
function youtubeParts(profile) {
  const shelves = profile?.shelves || [];
  const releases = shelves.filter((s) => (s.items || []).length
    && s.items.every((item) => item.href?.includes('#/album/')));
  const similar = shelves.find((s) => (s.items || []).length
    && s.items.every((item) => item.href?.includes('#/artist/')))?.items || [];
  return { sections: releases.map((s) => [s.title, s.items]), similar };
}

const appleSections = (p) => [
  ['Albums', p.albums || []], ['EPs', p.eps || []], ['Singles', p.singles || []],
  ['Live albums', p.live || []], ['Compilations', p.compilations || []],
].filter(([, items]) => items.length);

const spotifySections = (p) => [
  ['Albums', p.albums || []], ['Singles & EPs', p.singles || []],
].filter(([, items]) => items.length);

async function findYouTube({ name, seedSongs, anchorTitles, on, anchorService, anchorProfile }) {
  if (!on.youtube) return null;
  if (anchorService === 'youtube' && anchorProfile) return anchorProfile;
  if (!name) return null;
  return resolveVerified({
    name, seedSongs, anchorTitles,
    findSong: youtube.findSong, artistOfSong: async (song) => song.artistId,
    findArtists: youtube.findArtists, loadProfile: youtube.artist,
  });
}

function youtubePage({ main, ytProfile, names, fallback, note }) {
  const yt = youtubeParts(ytProfile);
  const allNames = [ytProfile.title, ...names];
  return {
    name: ytProfile.title || names.find(Boolean) || '',
    art: ytProfile.art || null,
    genres: [],
    about: ytProfile.about || '',
    aboutFrom: ytProfile.aboutFrom || null,
    audience: ytProfile.audience || '',
    subscribers: ytProfile.subscribers || '',
    songs: ytProfile.songs || [],
    sections: yt.sections,
    similar: yt.similar,
    local: localForNames(allNames),
    from: { youtube: true },
    fallback: fallback ? 'youtube' : null,
    unavailable: false,
    note: note || null,
    main,
  };
}

function unavailablePage({ main, reason, on, names }) {
  const list = names.filter(Boolean);
  const youtubeOff = !on.youtube;
  let note;
  if (main === 'youtube') {
    note = youtubeOff
      ? 'YouTube Music is off. Switch it on in Settings to open this artist.'
      : "This artist wasn't found on YouTube Music.";
  } else if (main === 'pc') {
    note = youtubeOff
      ? 'Nothing by this artist on this PC, and YouTube Music is off.'
      : 'Not found on this PC or YouTube Music.';
  } else {
    const label = SERVICE_NAME[main];
    const mainPart = reason === 'off' ? `Not available on ${label}` : `Not found on ${label}`;
    note = youtubeOff ? `${mainPart}, and YouTube Music is off.` : `${mainPart} or YouTube Music.`;
  }
  return {
    name: list[0] || '',
    art: null,
    genres: [],
    about: '',
    aboutFrom: null,
    audience: '',
    subscribers: '',
    songs: [],
    sections: [],
    similar: [],
    local: localForNames(list),
    from: {},
    fallback: null,
    unavailable: true,
    note,
    main,
  };
}

async function youtubeFallback({ main, reason, name, ref, on, anchorProfile, anchorService }) {
  const seedNames = [name, anchorProfile?.title, ref.name];
  const localPart = localForNames(seedNames);
  const displayName = seedNames.find(Boolean) || '';
  const anchorTitles = new Set([...catalogOf(anchorProfile), ...catalogOf(localPart)]);
  const seedSongs = anchorProfile?.songs?.length ? anchorProfile.songs : localPart.songs;
  const ytProfile = await findYouTube({ name: displayName, seedSongs, anchorTitles, on, anchorService, anchorProfile });
  if (ytProfile) {
    const mainPart = main === 'pc' ? 'Nothing by this artist on this PC'
      : reason === 'off' ? `Not available on ${SERVICE_NAME[main]}`
        : `Not found on ${SERVICE_NAME[main]}`;
    return youtubePage({
      main, ytProfile, names: seedNames, fallback: true,
      note: `${mainPart} — showing YouTube Music instead.`,
    });
  }
  return unavailablePage({ main, reason, on, names: seedNames });
}

async function buildStreaming(main, primary, { ref, on, anchorProfile, anchorService }) {
  const name = primary.title || ref.name || anchorProfile?.title || '';
  const localPart = localForNames([name, primary.title, ref.name, anchorProfile?.title]);
  let ytProfile = null;
  if (main === 'youtube') {
    ytProfile = primary;
  } else {
    ytProfile = await findYouTube({
      name,
      seedSongs: primary.songs?.length ? primary.songs : localPart.songs,
      anchorTitles: new Set([...catalogOf(primary), ...catalogOf(localPart)]),
      on, anchorService, anchorProfile: anchorService === 'youtube' ? anchorProfile : null,
    });
  }
  const yt = youtubeParts(ytProfile);
  let songs, sections, similar, genres, from, note = null;
  if (main === 'apple') {
    genres = primary.genres || [];
    songs = primary.songs || [];
    sections = appleSections(primary);
    similar = primary.similar || [];
    from = { apple: true, youtube: !!ytProfile };
  } else if (main === 'spotify') {
    genres = primary.genres || [];
    songs = primary.songs || [];
    sections = spotifySections(primary);
    similar = yt.similar;
    if (similar.length) note = 'Similar artists from YouTube Music.';
    from = { spotify: true, youtube: !!ytProfile };
  } else {
    genres = [];
    songs = ytProfile?.songs || [];
    sections = yt.sections;
    similar = yt.similar;
    from = { youtube: true };
  }
  return {
    name: primary.title || name,
    art: primary.art || ytProfile?.art || null,
    genres,
    about: ytProfile?.about || '',
    aboutFrom: ytProfile?.aboutFrom || null,
    audience: ytProfile?.audience || '',
    subscribers: ytProfile?.subscribers || '',
    songs,
    sections,
    similar,
    local: localPart,
    from,
    fallback: null,
    unavailable: false,
    note,
    main,
  };
}

async function build(ref, on) {
  const main = ref.main;
  let mainProfile = null;
  let anchorProfile = null;
  let anchorService = null;

  // The route's own artist id is the anchor; it seeds identity when the main service is another.
  if (main !== 'pc' && ref[main] && on[main]) {
    anchorService = main;
    mainProfile = await quietly(serviceApi(main).load(ref[main]));
    anchorProfile = mainProfile;
  } else {
    const order = main === 'pc' && ref.youtube && on.youtube ? ['youtube', ...SERVICES] : SERVICES;
    const key = order.find((k) => ref[k] && on[k]);
    if (key) {
      anchorService = key;
      anchorProfile = await quietly(serviceApi(key).load(ref[key]));
    }
  }

  const name = anchorProfile?.title || ref.name || '';

  if (main === 'pc') {
    const localPart = localForNames([name]);
    if (localPart.albums.length || localPart.songs.length) {
      const ytProfile = await findYouTube({
        name,
        seedSongs: localPart.songs,
        anchorTitles: new Set([...catalogOf(localPart), ...catalogOf(anchorProfile)]),
        on, anchorService, anchorProfile,
      });
      const similar = youtubeParts(ytProfile).similar;
      return {
        name,
        art: localPart.albums[0]?.art || localPart.songs[0]?.art || null,
        genres: [],
        about: '',
        aboutFrom: null,
        audience: '',
        subscribers: '',
        songs: [],
        sections: [],
        similar,
        local: localPart,
        from: {},
        fallback: null,
        unavailable: false,
        note: similar.length ? 'Similar artists from YouTube Music.' : null,
        main,
      };
    }
    return youtubeFallback({ main, reason: 'pc', name, ref, on, anchorProfile, anchorService });
  }

  // The main service is not reached through the route's own id: resolve it by verified identity.
  if (!mainProfile && on[main] && !ref[main] && name) {
    const api = serviceApi(main);
    const localPart = localForNames([name]);
    mainProfile = await resolveVerified({
      name,
      seedSongs: anchorProfile?.songs?.length ? anchorProfile.songs : localPart.songs,
      anchorTitles: new Set([...catalogOf(anchorProfile), ...catalogOf(localPart)]),
      findSong: api.findSong, artistOfSong: api.artistOfSong,
      findArtists: api.findArtists, loadProfile: api.load,
    });
  }

  if (mainProfile) {
    return buildStreaming(main, mainProfile, { ref, on, anchorProfile, anchorService });
  }

  const reason = !on[main] ? 'off' : 'missing';
  if (main === 'youtube') {
    return unavailablePage({ main, reason, on, names: [name, ref.name] });
  }
  return youtubeFallback({ main, reason, name, ref, on, anchorProfile, anchorService });
}

/** Where an artist page for the singer of `track` is. Songs from YouTube Music and Spotify know their artist's page. */
export const artistHref = (track) => {
  if (track.artistId && track.source === 'spotify') return `#/artist/s/${encodeURIComponent(track.artistId)}`;
  if (track.artistId) return `#/artist/y/${encodeURIComponent(track.artistId)}`;
  return `#/artist/l/${encodeURIComponent(track.albumArtist || track.artist)}`;
};

/**
 * The artist who sings `songs` on the other service. A song can be credited to a guest first, so
 * two of the top three agreeing wins, or the first confident match when only one is available.
 */
async function viaSongs(songs, find, artistOf) {
  const tried = (songs || []).slice(0, 4);
  const ids = await Promise.all(tried.map(async (song) => {
    const found = await quietly(find(song));
    return found ? quietly(artistOf(found)) : null;
  }));
  const counts = new Map();
  for (const id of ids.filter(Boolean)) counts.set(id, (counts.get(id) || 0) + 1);
  const [best, times] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
  return best && (times >= 2 || counts.size === 1) ? best : null;
}
