// YouTube Music. The catalog (search, albums, artists, playlists) comes from the service behind
// music.youtube.com, asked through the host. Its answers are pages described for YouTube's own
// site, nested many layers deep, so this module looks for the few pieces it knows by name wherever
// they sit and turns them into the app's plain objects. The audio itself is fetched by yt-dlp.

import { get, post } from './api.js';
import { prefs } from './prefs.js';
import { bestMatch, sameName } from './match.js';
import { shareLink, toast } from './ui.js';
import { englishTitle } from './apple.js';
import { libraryShelf } from './library-shelf.js';

/** The address that opens a song on YouTube Music, for sharing it. Null for a song that isn't playing from there. */
export const songLink = (track) => track?.youtubeId ? `https://music.youtube.com/watch?v=${encodeURIComponent(track.youtubeId)}` : null;

// Songs from Apple Music or this PC, and the YouTube Music link found for each (null: no match).
const linksFound = new Map();

/** A link to `track` on YouTube Music: its own, or else the same recording's, looked up by name. */
export function linkFor(track) {
  const own = songLink(track);
  if (own || !track?.title) return Promise.resolve(own);
  if (!linksFound.has(track.id)) {
    const lookup = (async () => {
      const found = await findSong(track);
      if (found) return songLink(found);
      // A Japanese title often turns up on YouTube Music only under its English name.
      const english = await englishTitle(track);
      return english ? songLink(await findSong({ ...track, title: english })) : null;
    })();
    // A failed lookup (offline, YouTube busy) is tried again next time; a song not found isn't.
    lookup.catch(() => linksFound.delete(track.id));
    linksFound.set(track.id, lookup);
  }
  return linksFound.get(track.id);
}

/** Copies the song's YouTube Music link, whichever service it plays from. */
export async function share(track) {
  let link;
  try { link = await linkFor(track); } catch { return toast("YouTube Music didn't answer, so there's no link yet. Try again in a moment.", { icon: 'alert' }); }
  if (!link) return toast("This song wasn't found on YouTube Music, so there's no link to share.", { icon: 'alert' });
  await shareLink(link);
}

let status = null; // what the host found: { tool, version, runtime, deno, signedIn, expired, premium, tokens }
let advertSeen = false; // the site's player started an advert this session
const listeners = new Set();

export const getStatus = () => status;
/** Browser playback needs a Google sign-in; yt-dlp remains an optional playback route. */
export const isReady = () => !!prefs.youtube && (!!status?.tool || (prefs.youtubePlayer !== 'ytdlp' && !!status?.signedIn && !!window.chrome?.webview));
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

const changed = () => listeners.forEach((fn) => fn());

let checking;
export const settled = () => checking;
export function init({ quick = false } = {}) {
  const pending = checkStatus(quick);
  checking = pending;
  return pending.finally(() => { if (checking === pending) checking = null; });
}

let revision = 0;
async function checkStatus(quick) {
  const request = ++revision;
  const was = !!status?.signedIn;
  try {
    const result = await get('/api/youtube/status' + (quick ? '?quick=1' : ''));
    if (request !== revision) return;
    status = { ...result, versionPending: quick && !!result.tool };
  } catch {
    if (request !== revision) return;
    status = null;
  }
  // A different sign-in, or none, means a different library.
  if (was !== !!status?.signedIn) { clearLibrary(); advertSeen = false; }
  changed();
}

/**
 * The site's player would play adverts here: the account has no Premium, or the player has
 * started one this session anyway. Songs then go through yt-dlp, which plays none.
 */
export const getsAdverts = () => advertSeen || status?.premium === false;
export function sawAdvert() { advertSeen = true; }

/** Google has ended the kept sign-in: the site's player would play as signed out, adverts and all. */
export const isExpired = () => !!status?.expired;

/** The person's own YouTube Music library can be read once YouTube Music is on and they are signed in to Google. */
export const isSignedIn = () => isReady() && !!status?.signedIn;

/** Has the host download the current yt-dlp into Tint's own folder. */
export async function install() {
  const res = await post('/api/youtube/install');
  await init();
  if (!res.ok) throw new Error(res.error || "yt-dlp couldn't be downloaded.");
}

/** Opens Google's sign-in window. Resolves to whether a sign-in came out of it. */
export async function signIn() {
  const res = await post('/api/youtube/signin');
  // The site's page still holds the old sign-in until it is loaded afresh.
  if (res.ok) { reloadPage = true; clearLibrary({ forget: true }); }
  await init();
  return !!res.ok;
}

/** Takes a sign-in from outside (a cookies.txt, or the default browser once, on a click). The answer never carries a cookie. */
async function adoptSession(path, body) {
  const res = await post(path, body);
  // The site's page still holds the old sign-in until it is loaded afresh.
  if (res.ok) { reloadPage = true; clearLibrary({ forget: true }); }
  await init();
  return res;
}

export const importCookies = () => adoptSession('/api/youtube/import-cookies');
/** `browser` is a menu id from browserChoices(), or 'auto' for the system's default browser. */
export const useBrowserSession = (browser = 'auto') => adoptSession('/api/youtube/browser-session', { browser });

/** The browsers the menu offers and whether Tint can read each here. Looks at folders only; no cookie is read. */
export const browserChoices = () => get('/api/youtube/browsers');

export async function signOut() {
  await post('/api/youtube/signout');
  clearLibrary({ forget: true });
  await init();
}

/** Has the host download the helper that makes the tokens YouTube Music asks a player for. */
export async function installTokens() {
  const res = await post('/api/youtube/tokens');
  await init();
  if (!res.ok) throw new Error(res.error || "The token helper couldn't be set up.");
}

// ---- the site's own player ----------------------------------------------------------------------

let page = null;
let reloadPage = false;

/**
 * Has the host open music.youtube.com out of sight, so its player can play songs for Tint.
 * Resolves to whether it came up. Asking again while it is open costs nothing.
 */
export function openPage({ again = false } = {}) {
  if (reloadPage) { reloadPage = false; again = true; }
  if (again) page = null; // loads the site afresh, which is when it picks up a changed setting
  page ??= post('/api/youtube/page', { again }).then((res) => !!res.ok, () => false).then((open) => {
    if (!open) page = null;
    return open;
  });
  return page;
}

/** The page stopped answering; the next song should have it opened again. */
export function forgetPage() {
  page = null;
}

/** Opens the page ahead of the first song, when a page of YouTube music is being looked at. */
export function warm() {
  if (isSignedIn() && !isExpired() && prefs.youtubePlayer !== 'ytdlp' && !(getsAdverts() && status?.tool)) openPage();
}

/** Where a song's audio is right now: { url, codec, kbps }. The address stops working after a few hours. */
export async function stream(id, { fresh = false, ahead = false } = {}) {
  const res = await get(`/api/youtube/stream?id=${encodeURIComponent(id)}${fresh ? '&fresh=1' : ''}${ahead ? '&ahead=1' : ''}`);
  // `refused` marks YouTube turning the whole connection away, not just this one song.
  if (res.error) throw Object.assign(new Error(res.error), { refused: !!res.refused });
  return res;
}

const call = (endpoint, body, next) => post('/api/youtube/call', { endpoint, body, next });

// ---- reading YouTube's answers ------------------------------------------------------------------

/** Every value stored under `key`, at any depth. */
function findAll(node, key, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, key, out);
  } else if (node && typeof node === 'object') {
    for (const [name, value] of Object.entries(node)) {
      if (name === key) out.push(value);
      findAll(value, key, out);
    }
  }
  return out;
}

const textOf = (node) => (node?.runs || []).map((run) => run.text).join('');
const pageOf = (endpoint) => endpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
const isArtistPage = (page) => page === 'MUSIC_PAGE_TYPE_ARTIST' || page === 'MUSIC_PAGE_TYPE_USER_CHANNEL';

function artOf(node) {
  const best = findAll(node, 'thumbnails')[0]?.at(-1)?.url;
  if (!best) return null;
  // Google's image addresses end in the size wanted, so any size can be asked for.
  return { url: best.replace(/=w\d+-h\d+/, '=w{w}-h{h}') };
}

function seconds(text) {
  if (!/^\d+(:\d\d){1,2}$/.test(text || '')) return 0;
  return text.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
}

// A row's second line mixes names with facts such as "Song", "7.1M plays" or "2023".
const NOT_A_NAME = /^(song|video|album|single|ep|playlist|auto playlist|artist|episode|podcast|\d{4}|[\d.,]+[kmb]? (plays|views|songs?|tracks?|subscribers|monthly audience))$/i;

/** A row in a list of songs. `known` fills in what an album page doesn't repeat on every row. */
function toSong(row, known = {}) {
  const columns = [...(row.flexColumns || []), ...(row.fixedColumns || [])].map((column) => Object.values(column)[0]?.text);
  const runs = columns.flatMap((text) => text?.runs || []);
  const videoId = row.playlistItemData?.videoId || runs.find((run) => run.navigationEndpoint?.watchEndpoint)?.navigationEndpoint.watchEndpoint.videoId;
  if (!videoId) return null;

  const others = runs.slice((columns[0]?.runs || []).length);
  const artistRuns = others.filter((run) => isArtistPage(pageOf(run.navigationEndpoint)));
  let artists = artistRuns.map((run) => run.text);
  const albumRun = others.find((run) => pageOf(run.navigationEndpoint) === 'MUSIC_PAGE_TYPE_ALBUM');
  if (!artists.length && !known.artist) {
    // Artists without a page of their own are plain text: the first thing on the line that isn't a fact.
    const name = others.map((run) => run.text.trim()).find((text) => text && text !== '•' && !NOT_A_NAME.test(text) && !seconds(text));
    if (name) artists = [name];
  }
  const badges = findAll(row.badges, 'iconType');

  return {
    id: 'y:' + videoId,
    source: 'youtube',
    youtubeId: videoId,
    title: textOf(columns[0]) || 'Untitled',
    artist: artists.join(', ') || known.artist || '',
    artistId: artistRuns[0]?.navigationEndpoint.browseEndpoint.browseId || null,
    album: albumRun?.text || known.album || '',
    albumHref: albumRun ? `#/album/y/${encodeURIComponent(albumRun.navigationEndpoint.browseEndpoint.browseId)}` : known.albumHref || null,
    duration: runs.map((run) => seconds(run.text)).find(Boolean) || 0,
    trackNo: known.trackNo || 0,
    discNo: 1,
    art: artOf(row.thumbnail) || known.art || null,
    explicit: badges.includes('MUSIC_EXPLICIT_BADGE'),
    playable: true,
  };
}

/** An album, artist or playlist, from either of the two shapes YouTube lists them in. */
function toCard(item) {
  const endpoint = item.navigationEndpoint;
  const id = endpoint?.browseEndpoint?.browseId;
  const page = pageOf(endpoint);
  if (!id) return null;

  // Search rows put everything in columns; shelves use a title and a subtitle.
  const columns = (item.flexColumns || []).map((column) => Object.values(column)[0]?.text);
  const title = item.title ? textOf(item.title) : textOf(columns[0]);
  const facts = (item.subtitle?.runs || columns.slice(1).flatMap((text) => text?.runs || [])).map((run) => run.text.trim()).filter((text) => text && text !== '•');
  const art = artOf(item.thumbnailRenderer || item.thumbnail);
  const names = facts.filter((text) => !NOT_A_NAME.test(text));

  if (page === 'MUSIC_PAGE_TYPE_ALBUM') {
    return {
      id, source: 'youtube', title, art, artist: names.join(', '),
      year: facts.find((text) => /^\d{4}$/.test(text)) || '',
      href: `#/album/y/${encodeURIComponent(id)}`,
    };
  }
  if (isArtistPage(page)) return { id, source: 'youtube', title, art, href: `#/artist/y/${encodeURIComponent(id)}` };
  if (page === 'MUSIC_PAGE_TYPE_PLAYLIST') return { id, source: 'youtube', title, art, artist: names.join(', '), href: `#/playlist/y/${encodeURIComponent(id)}` };
  return null;
}

const rowsOf = (answer) => findAll(answer, 'musicResponsiveListItemRenderer');

/** The heading of an album, playlist or artist page, whichever of YouTube's layouts it came in. */
function headOf(answer) {
  for (const key of ['musicResponsiveHeaderRenderer', 'musicImmersiveHeaderRenderer', 'musicDetailHeaderRenderer', 'musicVisualHeaderRenderer']) {
    const head = findAll(answer, key)[0];
    if (head) return head;
  }
  return null;
}

// ---- long lists ---------------------------------------------------------------------------------

// YouTube sends a long list a page at a time. These are its names for a list, and for "more of one".
const SONG_LISTS = ['musicPlaylistShelfRenderer', 'musicShelfRenderer', 'musicPlaylistShelfContinuation', 'musicShelfContinuation'];
const CARD_LISTS = ['gridRenderer', 'gridContinuation', 'musicShelfRenderer', 'musicShelfContinuation'];

function listIn(answer, kinds) {
  for (const kind of kinds) {
    const list = findAll(answer, kind)[0];
    if (list) return list;
  }
  // The newer answer to "more, please" is a bare run of items.
  const appended = findAll(answer, 'continuationItems')[0];
  return appended ? { contents: appended } : null;
}

/** How to ask for the rest of a list, in whichever of YouTube's two styles it was offered. */
function moreOf(list) {
  const older = list.continuations?.[0]?.nextContinuationData?.continuation;
  if (older) return { next: older };
  const token = findAll(findAll(list.contents || list.items, 'continuationItemRenderer'), 'token')[0];
  return token ? { body: { continuation: token } } : null;
}

/** Hands `onPage` the list in an answer, then each further page of it. Returns whether a list was found. */
async function eachPage(answer, kinds, onPage, { max = 80 } = {}) {
  let found = false;
  for (let pages = 0; pages < max; pages++) {
    const list = listIn(answer, kinds);
    if (!list) break;
    found = true;
    if (onPage(list) === false) break;
    const more = moreOf(list);
    if (!more) break;
    answer = await call('browse', more.body || {}, more.next);
  }
  return found;
}

// ---- the signed-in library ----------------------------------------------------------------------

const shelf = (kind, browseId, kinds, read) => libraryShelf('youtube', kind, {
  signedIn: isSignedIn,
  changed: () => changed(),
  fetchAll: async (add) => {
    const answer = await call('browse', { browseId });
    // Library pages are walked until LIBRARY_MAX items, like the other services.
    await eachPage(answer, kinds, (list) => add(read(list)), { max: 1000 });
  },
});

function clearLibrary({ forget = false } = {}) {
  for (const s of Object.values(shelves)) s.clear({ forget });
}

const cardsIn = (list, kind) => [...findAll(list, 'musicTwoRowItemRenderer'), ...rowsOf(list)]
  .map(toCard).filter((item) => item?.href.includes(kind));

const shelves = {
  albums: shelf('albums', 'FEmusic_liked_albums', CARD_LISTS, (list) => cardsIn(list, '#/album/')),
  songs: shelf('songs', 'FEmusic_liked_videos', SONG_LISTS, (list) => rowsOf(list).map((row) => toSong(row)).filter(Boolean)),
  playlists: shelf('playlists', 'FEmusic_liked_playlists', CARD_LISTS, (list) => cardsIn(list, '#/playlist/')
  // "Episodes for Later" is YouTube's queue of podcast episodes, which isn't music.
  .filter((item) => item.id !== 'VLSE')
  // The owner of your own playlists is you, so say where the playlist lives instead.
  .map((item) => ({ ...item, artist: 'YouTube Music' }))),
};

/** Each returns { items, state } straight away: the copy saved last time, or filled in as pages arrive. */
export const libraryAlbums = () => shelves.albums.read();
export const librarySongs = () => shelves.songs.read();
export const libraryPlaylists = () => shelves.playlists.read();
/** Asks YouTube Music for the whole library again. */
export function refreshLibrary() {
  for (const s of Object.values(shelves)) s.refresh();
}

// ---- search -------------------------------------------------------------------------------------

// YouTube's own names for "only songs", "only albums" and "only artists".
const ONLY = {
  songs: 'EgWKAQIIAWoMEA4QChADEAQQCRAF',
  albums: 'EgWKAQIYAWoMEA4QChADEAQQCRAF',
  artists: 'EgWKAQIgAWoMEA4QChADEAQQCRAF',
};

export async function search(term) {
  const [songs, albums, artists] = await Promise.allSettled(
    Object.values(ONLY).map((params) => call('search', { query: term, params })));
  if (songs.status === 'rejected' && albums.status === 'rejected' && artists.status === 'rejected') throw songs.reason;
  const cards = (result) => (result.status === 'fulfilled' ? rowsOf(result.value).map(toCard).filter(Boolean) : []);
  return {
    songs: songs.status === 'fulfilled' ? rowsOf(songs.value).map((row) => toSong(row)).filter(Boolean) : [],
    albums: cards(albums),
    artists: cards(artists),
  };
}

/** The same recording as `song` (a song from somewhere else) on YouTube Music, or null. */
export async function findSong(song) {
  const answer = await call('search', { query: `${song.title} ${song.artist}`.trim(), params: ONLY.songs });
  return bestMatch(song, rowsOf(answer).map((row) => toSong(row)).filter(Boolean));
}

/** The video a YouTube or YouTube Music link points at, or null when `text` isn't such a link. */
export function videoIn(text) {
  let url;
  try { url = new URL(text.trim()); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  const id = host === 'youtu.be' ? url.pathname.slice(1)
    : host === 'youtube.com' ? url.searchParams.get('v') || url.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/)?.[2]
    : null;
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

/**
 * The playlist a YouTube or YouTube Music link points at, or null. A song link that only names the
 * mix YouTube made around it (a "list=RD…") is left to videoIn, so the song itself opens.
 */
export function playlistIn(text) {
  let url;
  try { url = new URL(text.trim()); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  if (host !== 'youtube.com' && host !== 'youtu.be') return null;
  const id = url.searchParams.get('list') || (url.pathname.startsWith('/browse/VL') ? url.pathname.slice(10) : null);
  if (!/^[\w-]{10,}$/.test(id || '')) return null;
  if (id.startsWith('RD') && videoIn(text)) return null;
  return id;
}

/**
 * The song a link points at. Search doesn't always turn up a video YouTube Music can play, so this
 * asks for the video itself, the way the site does when a link is opened.
 */
export async function fromLink(id) {
  const answer = await call('next', { videoId: id });
  const item = findAll(answer, 'playlistPanelVideoRenderer').find((video) => video.videoId === id);
  if (!item) return null;
  const runs = item.longBylineText?.runs || [];
  const artists = runs.filter((run) => isArtistPage(pageOf(run.navigationEndpoint))).map((run) => run.text);
  const albumRun = runs.find((run) => pageOf(run.navigationEndpoint) === 'MUSIC_PAGE_TYPE_ALBUM');
  return {
    id: 'y:' + id,
    source: 'youtube',
    youtubeId: id,
    title: textOf(item.title) || 'Untitled',
    artist: artists.join(', ') || textOf(item.shortBylineText),
    album: albumRun?.text || '',
    albumHref: albumRun ? `#/album/y/${encodeURIComponent(albumRun.navigationEndpoint.browseEndpoint.browseId)}` : null,
    duration: seconds(textOf(item.lengthText)),
    trackNo: 0,
    discNo: 1,
    art: artOf(item.thumbnail),
    explicit: findAll(item.badges, 'iconType').includes('MUSIC_EXPLICIT_BADGE'),
    playable: true,
  };
}

// ---- detail pages -------------------------------------------------------------------------------

export async function album(id) {
  const answer = await call('browse', { browseId: id });
  const head = headOf(answer);
  if (!head) throw new Error("YouTube Music doesn't have that album any more.");

  const title = textOf(head.title) || 'Untitled';
  const by = head.straplineTextOne?.runs?.find((run) => isArtistPage(pageOf(run.navigationEndpoint)));
  const artist = textOf(head.straplineTextOne);
  const art = artOf(head.thumbnail);
  const href = `#/album/y/${encodeURIComponent(id)}`;
  const tracks = rowsOf(answer)
    .map((row, i) => toSong(row, { artist, album: title, art, albumHref: href, trackNo: i + 1 }))
    .filter(Boolean)
    // On its own album a song shows the album's cover, like the rest of the page.
    .map((song) => ({ ...song, album: title, albumHref: href, art: art || song.art }));

  return {
    id, source: 'youtube', title, artist, art, href, tracks,
    year: (head.subtitle?.runs || []).map((run) => run.text).find((text) => /^\d{4}$/.test(text)) || '',
    artistHref: by ? `#/artist/y/${encodeURIComponent(by.navigationEndpoint.browseEndpoint.browseId)}` : null,
  };
}

export async function playlist(id) {
  const answer = await call('browse', { browseId: id.startsWith('VL') ? id : 'VL' + id });
  const head = headOf(answer);
  let rows = [];
  // A long playlist arrives a page at a time.
  if (!await eachPage(answer, SONG_LISTS, (list) => { rows = rows.concat(rowsOf(list)); })) rows = rowsOf(answer);
  const tracks = rows.map((row) => toSong(row)).filter(Boolean);
  if (!head && !tracks.length) throw new Error("YouTube Music doesn't have that playlist any more.");
  return {
    id, source: 'youtube', tracks,
    title: textOf(head?.title) || 'Playlist',
    artist: textOf(head?.straplineTextOne) || '',
    description: textOf(findAll(head?.description, 'description')[0] || head?.description) || '',
    art: artOf(head?.thumbnail) || tracks[0]?.art || null,
    href: `#/playlist/y/${encodeURIComponent(id)}`,
  };
}

export async function artist(id) {
  const answer = await call('browse', { browseId: id });
  const head = headOf(answer);
  if (!head) throw new Error("YouTube Music doesn't have that artist any more.");
  const name = textOf(head.title);

  // The page is a column of shelves: the top songs as rows, then albums, singles and so on as cards.
  const songs = rowsOf(findAll(answer, 'musicShelfRenderer')[0]).map((row) => toSong(row, { artist: name })).filter(Boolean);
  const shelves = findAll(answer, 'musicCarouselShelfRenderer').map((shelf) => ({
    title: textOf(findAll(shelf.header, 'title')[0]),
    items: findAll(shelf.contents, 'musicTwoRowItemRenderer').map(toCard).filter(Boolean),
  })).filter((shelf) => shelf.title && shelf.items.length);

  // The "About" text is often Wikipedia's, with a line saying so at the end.
  const about = textOf(head.description).trim();
  const credit = about.match(/\n+(From Wikipedia\b.*)$/s);
  return {
    id, title: name, art: artOf(head.thumbnail), songs, shelves,
    about: credit ? about.slice(0, credit.index).trim() : about,
    aboutFrom: credit ? 'From Wikipedia' : null,
    audience: textOf(head.monthlyListenerCount),
    subscribers: textOf(findAll(head, 'subscriberCountText')[0]),
  };
}

/** The YouTube Music artist going by `name`, or null. Only the same name counts. */
export async function findArtist(name) {
  return (await findArtists(name))[0] || null;
}

/** Up to 5 YouTube Music artist IDs going by `name` (handles shared names like "Eve"). */
export async function findArtists(name) {
  const answer = await call('search', { query: name, params: ONLY.artists });
  return [...new Set(rowsOf(answer).map(toCard)
    .filter((item) => item?.href.includes('#/artist/') && sameName(item.title, name))
    .map((item) => item.id))].slice(0, 5);
}

// ---- Listen now ---------------------------------------------------------------------------------

/** A song tile from a Home shelf: YouTube's two-row item that plays a video instead of opening a page. */
function toWatchTile(item) {
  const videoId = item.navigationEndpoint?.watchEndpoint?.videoId;
  const title = textOf(item.title).trim();
  if (!videoId || !title) return null;
  const facts = (item.subtitle?.runs || []).map((run) => run.text.trim()).filter((text) => text && text !== '•');
  const artist = facts.find((text) => !NOT_A_NAME.test(text) && !seconds(text)) || '';
  return {
    id: 'y:' + videoId, source: 'youtube', youtubeId: videoId, title, artist,
    album: '', artistId: null, albumHref: null,
    duration: facts.map(seconds).find(Boolean) || 0,
    trackNo: 0, discNo: 1,
    art: artOf(item.thumbnailRenderer || item.thumbnail),
    explicit: false, playable: true,
  };
}

/** Shelves for the Listen now page: YouTube Music's own personalized Home feed. */
export async function home() {
  if (!isSignedIn()) return [];
  const answer = await call('browse', { browseId: 'FEmusic_home' });
  const shelves = [];
  const seenShelves = new Set();
  for (const kind of ['musicCarouselShelfRenderer', 'musicShelfRenderer']) {
    for (const shelf of findAll(answer, kind)) {
      if (!shelf || seenShelves.has(shelf)) continue;
      seenShelves.add(shelf);
      const header = shelf.header || findAll(shelf, 'musicCarouselShelfBasicHeaderRenderer')[0];
      const title = (textOf(findAll(header, 'title')[0]) || textOf(findAll(shelf, 'title')[0]) || '').trim();
      if (!title) continue;
      const items = [];
      const ids = new Set();
      const add = (item) => {
        if (item?.id && !ids.has(item.id)) { ids.add(item.id); items.push(item); }
      };
      for (const node of findAll(shelf.contents, 'musicTwoRowItemRenderer')) add(toCard(node) || toWatchTile(node));
      for (const row of rowsOf(shelf.contents)) add(toSong(row));
      if (items.length) shelves.push({ title, items: items.slice(0, 24) });
      if (shelves.length >= 12) return shelves;
    }
  }
  return shelves;
}

// ---- syncing likes and playlists with YouTube Music ---------------------------------------------

/** Editable playlists owned by the user (excludes Liked Music and Episodes for Later). */
export function editablePlaylists() {
  if (!isSignedIn()) return [];
  return libraryPlaylists().items.filter((p) => p.id !== 'VLLM' && p.id !== 'VLSE');
}

/** Likes or unlikes a song on YouTube Music and updates the local cached Liked Music list. */
export async function setLiked(track, liked) {
  if (!isSignedIn()) throw new Error('Sign in to Google in Settings to sync YouTube Music likes.');
  const videoId = track?.youtubeId;
  if (!videoId) throw new Error("This song doesn't have a YouTube Music ID.");
  await call(liked ? 'like/like' : 'like/removelike', { target: { videoId } });
  shelves.songs.edit((list) => {
    const exists = list.some((t) => t.youtubeId === videoId);
    if (liked && !exists) return [track, ...list];
    if (!liked && exists) return list.filter((t) => t.youtubeId !== videoId);
    return list;
  });
}

/** Adds one or more songs to a YouTube Music playlist (matching cross-platform songs by name). */
export async function addToPlaylist(playlistId, tracks) {
  if (!isSignedIn()) throw new Error('Sign in to Google in Settings to edit YouTube Music playlists.');
  const cleanId = String(playlistId || '').replace(/^VL/, '');
  const resolved = [];
  for (const t of tracks) {
    if (t?.youtubeId) resolved.push(t.youtubeId);
    else if (t?.title) {
      const match = await findSong(t).catch(() => null);
      if (match?.youtubeId) resolved.push(match.youtubeId);
    }
  }
  const unique = [...new Set(resolved)];
  if (!unique.length) throw new Error("Couldn't find matching songs on YouTube Music.");
  await call('browse/edit_playlist', {
    playlistId: cleanId,
    actions: unique.map((addedVideoId) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId, dedupeOption: 'DEDUPE_OPTION_SKIP' })),
  });
  return unique.length;
}

/** Removes a song from a YouTube Music playlist. */
export async function removeFromPlaylist(playlistId, track) {
  if (!isSignedIn()) throw new Error('Sign in to Google in Settings to edit YouTube Music playlists.');
  if (!track?.youtubeId) throw new Error("This song isn't from YouTube Music.");
  const cleanId = String(playlistId || '').replace(/^VL/, '');
  await call('browse/edit_playlist', {
    playlistId: cleanId,
    actions: [{ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: track.youtubeId }],
  });
}

/** Saves (follows) a YouTube Music playlist into the user's YouTube Music library. */
export async function savePlaylist(playlistId) {
  if (!isSignedIn()) throw new Error('Sign in to Google in Settings first.');
  const cleanId = String(playlistId || '').replace(/^VL/, '');
  await call('like/like', { target: { playlistId: cleanId } });
}

/** Removes a playlist from the user's YouTube Music library (deletes if owned, otherwise unfollows). */
export async function removePlaylist(playlistId) {
  if (!isSignedIn()) throw new Error('Sign in to Google in Settings first.');
  const cleanId = String(playlistId || '').replace(/^VL/, '');
  try {
    await call('playlist/delete', { playlistId: cleanId });
  } catch {
    await call('like/removelike', { target: { playlistId: cleanId } });
  }
  shelves.playlists.edit((items) => items.filter((p) => p.id !== playlistId && p.id.replace(/^VL/, '') !== cleanId));
}

/** Creates a new private YouTube Music playlist, optionally seeded with songs. */
export async function createPlaylist(title, tracks = []) {
  if (!isSignedIn()) throw new Error('Sign in to Google in Settings to create YouTube Music playlists.');
  const clean = String(title || '').trim().slice(0, 80);
  if (!clean) return null;
  const videoIds = [];
  for (const t of tracks) {
    if (t?.youtubeId) videoIds.push(t.youtubeId);
    else if (t?.title) {
      const match = await findSong(t).catch(() => null);
      if (match?.youtubeId) videoIds.push(match.youtubeId);
    }
  }
  const res = await call('playlist/create', {
    title: clean,
    description: '',
    privacyStatus: 'PRIVATE',
    ...(videoIds.length ? { videoIds: [...new Set(videoIds)] } : {}),
  });
  const id = res?.playlistId;
  if (!id) throw new Error("YouTube Music didn't return the new playlist.");
  const card = {
    id: 'VL' + id,
    source: 'youtube',
    title: clean,
    artist: 'YouTube Music',
    art: tracks[0]?.art || null,
    href: `#/playlist/y/${encodeURIComponent('VL' + id)}`,
  };
  shelves.playlists.edit((items) => [card, ...items]);
  return card;
}
