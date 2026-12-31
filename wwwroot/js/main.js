// Starts everything and moves between pages.

import { $, h, fill, icon, iconPair, debounce, closeMenu, showPopover, faces, toast } from './ui.js';
import * as player from './player.js';
import * as apple from './apple.js';
import * as youtube from './youtube.js';
import * as spotify from './spotify.js';
import * as library from './library.js';
import * as prefs from './prefs.js';
import * as update from './update.js';
import * as collection from './collection.js';
import * as likes from './likes.js';
import * as backup from './backup.js';
import * as played from './history.js';
import { initDeck, themeNow } from './deck.js';
import { initDeckResize } from './deck-resize.js';
import { initPresence } from './presence.js';
import { initSystem } from './system.js';
import * as together from './together.js';
import { codeIn, showCode } from './relay.js';
import { routes, notePasted, playlistPanel } from './views.js';
import { get, post } from './api.js';

const scroller = $('scroller');
const viewHost = $('view');
const searchBox = $('q');
const HOME = '#/home';

let view = null;
let viewHash = null;
let viewName = null;
let traversing = false;
const scrollMemory = new Map();

// ---- routing ------------------------------------------------------------------------------------

function parse(hash) {
  const parts = hash.replace(/^#\/?/, '').split('/');
  try {
    const two = parts.slice(0, 2).join('/');
    if (routes[two]) return { name: two, params: parts.slice(2).map(decodeURIComponent) };
    if (routes[parts[0]]) return { name: parts[0], params: parts.slice(1).map(decodeURIComponent) };
  } catch { /* a mangled address falls through to the albums page */ }
  return null;
}

function show() {
  const hash = location.hash || HOME;
  const route = parse(hash);
  if (!route) {
    location.replace(HOME);
    return;
  }

  closeMenu();
  if (view) {
    scrollMemory.set(viewHash, scroller.scrollTop);
    view.destroy?.();
  }
  view = routes[route.name]({ scroller, params: route.params });
  viewHash = hash;
  // Pages rise into view. Typing in the search box redraws one page, which shouldn't flash each time.
  view.el.classList.toggle('arrive', !(route.name === 'search' && viewName === 'search'));
  viewName = route.name;
  viewHost.replaceChildren(view.el);
  // Going back returns to where you were on the page; going somewhere new starts at the top.
  scroller.scrollTop = traversing ? scrollMemory.get(hash) || 0 : 0;
  traversing = false;

  for (const tab of document.querySelectorAll('#tabs button[data-href]')) {
    if (tab.dataset.href === '#/' + route.name) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  moveInk();
  $('b-settings').classList.toggle('is-here', route.name === 'settings');
  $('b-lyrics').classList.toggle('is-here', route.name === 'lyrics');
  $('b-together').classList.toggle('is-here', route.name === 'together');
  // The welcome is a page of its own: nothing to search or browse to until it is answered.
  document.body.classList.toggle('is-welcoming', route.name === 'welcome');
  $('b-back').disabled = !(window.navigation?.canGoBack ?? history.length > 1);
  // Home is where everything starts, so there is nothing to go back to from it.
  const atHome = route.name === 'home';
  $('b-back').classList.toggle('is-gone', atHome);
  $('b-back').tabIndex = atHome ? -1 : 0;
  $('b-back').toggleAttribute('aria-hidden', atHome);

  if (route.name === 'search') {
    if (document.activeElement !== searchBox) searchBox.value = route.params[0] || '';
  } else if (document.activeElement !== searchBox) {
    searchBox.value = '';
  }
}

window.navigation?.addEventListener('navigate', (e) => { traversing = e.navigationType === 'traverse'; });
window.addEventListener('hashchange', show);

// Tell the open page when its data changed. Bursts (a scan, library pages arriving) are merged.
const refreshSoon = {};
function refresh(why) {
  if (why === 'track') return view?.refresh?.('track');
  refreshSoon[why] ??= debounce(() => view?.refresh?.(why), 140);
  refreshSoon[why]();
}

// ---- top bar ------------------------------------------------------------------------------------

function initTitlebar() {
  const bar = $('titlebar');
  // Integrated frameless titlebar runs on Windows WebView2; Linux ChromeHost keeps its browser window frame.
  if (!bar || window.tintBrowserHost || !window.chrome?.webview) return;
  bar.hidden = false;
  document.documentElement.classList.add('has-titlebar');

  const tell = (action) => window.chrome.webview.postMessage({ to: 'window', do: action });
  const drag = $('tb-drag');
  drag.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.detail >= 2) return;
    tell('drag');
  });
  drag.addEventListener('dblclick', () => tell('max'));
  $('tb-min').addEventListener('click', () => tell('min'));
  $('tb-max').addEventListener('click', () => tell('max'));
  $('tb-close').addEventListener('click', () => tell('close'));

  const maxBtn = $('tb-max');
  const setMax = (on) => {
    maxBtn.setAttribute('aria-label', on ? 'Restore' : 'Maximize');
    maxBtn.title = on ? 'Restore' : 'Maximize';
    maxBtn.innerHTML = on
      ? '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3.5 4.2V2.8a.8.8 0 0 1 .8-.8h4.9a.8.8 0 0 1 .8.8v4.9a.8.8 0 0 1-.8.8H7.8" stroke="currentColor" stroke-width="1.1" fill="none"/><rect x="2" y="4.2" width="5.8" height="5.8" rx=".8" stroke="currentColor" stroke-width="1.15" fill="none"/></svg>'
      : '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" stroke="currentColor" stroke-width="1.15" fill="none"/></svg>';
  };
  window.chrome.webview.addEventListener('message', ({ data }) => {
    if (data?.is === 'window') setMax(!!data.maximized);
  });
  tell('ready');

  const titleEl = $('tb-title');
  const syncTitle = () => {
    const t = player.current();
    titleEl.textContent = t && player.state.playing ? `${t.title} – ${t.artist}` : 'Tint';
  };
  player.on((kind) => { if (kind === 'track' || kind === 'state') syncTitle(); });
  syncTitle();
}

// ---- the Jam menu: the Music Together button, while in a session -------------------------------

let jamPanel = null;
let jamClosedAt = 0;

/** What the Jam menu shows: who is in, the host's two switches (a guest sees how it runs), the way out. */
function fillJam() {
  const s = together.session;
  if (!jamPanel || !(s.role === 'host' || s.role === 'guest')) { if (jamPanel) closeMenu(); return; }
  const host = s.role === 'host';
  const onPage = location.hash.startsWith('#/together');
  const toggle = (checked, label, change) => h('label', { class: 'switch' },
    h('input', { type: 'checkbox', checked, 'aria-label': label, onchange: (e) => change(e.target.checked) }),
    h('span', { class: 'switch-track', 'aria-hidden': 'true' }));
  const option = (title, desc, control) => h('div', { class: 'jam-opt' },
    h('span', { class: 'jam-opt-text' }, h('b', {}, title), h('span', {}, desc)), control);
  const people = together.everyone();
  fill(jamPanel,
    h('div', { class: 'jam-head' },
      h('b', {}, host ? 'Your Jam' : `${s.hostName || 'A friend'}'s Jam`),
      faces(people, null, 6)),
    host
      ? [option('Take turns', 'Up next alternates between people', toggle(s.jam.turns, 'Take turns', (on) => together.setJam({ turns: on }))),
        option('Everyone can control', 'Play, pause and skip for everyone', toggle(s.jam.open, 'Everyone can control', (on) => together.setJam({ open: on })))]
      : h('p', { class: 'jam-note' },
        (s.jam.turns ? 'Songs take turns between everyone. ' : 'Songs play in the order they were added. ')
        + (s.jam.open ? 'Everyone can play, pause and skip.' : `${s.hostName || 'The host'} plays, pauses and skips; you can add songs.`)),
    h('div', { class: 'jam-actions' },
      !onPage && h('button', { class: 'btn primary', type: 'button', onclick: () => { closeMenu(); location.hash = '#/together'; } }, 'Open Jam'),
      h('button', { class: 'btn', type: 'button', onclick: () => { closeMenu(); together.leave(); } }, host ? 'End Jam' : 'Leave')));
}

function initJamMenu() {
  const button = $('b-together');
  button.addEventListener('click', (e) => {
    const role = together.session.role;
    if (role !== 'host' && role !== 'guest') { location.hash = '#/together'; return; } // not in one: the page, to start or join
    e.preventDefault();
    // A click on the button while the menu is open closes it (the press already did).
    if (jamPanel || Date.now() - jamClosedAt < 300) return;
    jamPanel = h('div', { class: 'jam-menu', role: 'dialog', 'aria-label': 'Jam' });
    fillJam();
    const r = button.getBoundingClientRect();
    showPopover(r.right, r.bottom + 6, jamPanel, { anchor: r, align: 'right', onClose: () => { jamPanel = null; jamClosedAt = Date.now(); } });
  });
  together.onChange(() => { if (jamPanel) fillJam(); });
}

function initBar() {
  initTitlebar();
  $('b-back').innerHTML = icon('back');
  $('tab-start').innerHTML = iconPair('home');
  $('b-mini').innerHTML = icon('mini');
  $('b-together').innerHTML = iconPair('users');
  together.onChange(() => $('b-together').classList.toggle('is-live', !!together.session.role));
  initJamMenu();
  $('b-settings').innerHTML = iconPair('settings');
  $('search-icon').innerHTML = icon('search');
  $('search-close').innerHTML = icon('close');

  $('b-back').addEventListener('click', () => history.back());
  $('b-mini').addEventListener('click', () => post('/api/mini', { on: true }).catch(() => {}));
  for (const tab of document.querySelectorAll('#tabs button[data-href]')) {
    tab.addEventListener('click', () => { location.hash = tab.dataset.href; });
  }
  $('b-settings').addEventListener('click', () => { location.hash = '#/settings'; });
  $('skip-link').addEventListener('click', () => { $('scroller').focus(); });

  const search = debounce(() => {
    const raw = searchBox.value.trim();
    // A Music Together invite pasted here opens the page to join it.
    const invite = codeIn(raw);
    if (invite) {
      searchBox.value = '';
      searchBox.blur();
      location.hash = '#/together/' + showCode(invite);
      return;
    }
    if (openMusicLink(raw, { fromSearch: true })) return;
    const target = '#/search/' + encodeURIComponent(raw);
    // Typing refines one search; it shouldn't leave a trail of history entries.
    if (location.hash.startsWith('#/search')) location.replace(target);
    else location.hash = target;
  }, 260);
  const closeSearch = () => {
    const hadQuery = !!searchBox.value.trim();
    const onSearch = location.hash.startsWith('#/search');
    searchBox.value = '';
    searchBox.blur();
    if (hadQuery || onSearch) search();
  };
  searchBox.addEventListener('input', search);
  searchBox.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
  });
  $('search-close').addEventListener('mousedown', (e) => e.preventDefault());
  $('search-close').addEventListener('click', (e) => { e.preventDefault(); closeSearch(); });
}

/** Unwraps tint:// links and routes Spotify, YouTube Music, or Apple Music URLs into the right Tint page. */
function unwrapTintLink(raw) {
  let s = (raw || '').trim();
  if (!s) return '';
  if (/^tint:/i.test(s)) {
    try {
      const u = new URL(s);
      const param = u.searchParams.get('url') || u.searchParams.get('q');
      if (param) return param.trim();
      const rest = s.replace(/^tint:\/*(open\/?)?/i, '').trim();
      return decodeURIComponent(rest);
    } catch {
      return s.replace(/^tint:\/*/i, '').trim();
    }
  }
  return s;
}

function appleLinkIn(text) {
  let s = (text || '').trim();
  if (/^(music|itmss):\/\//i.test(s)) s = 'https://' + s.replace(/^(music|itmss):\/\//i, '');
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!/(^|\.)music\.apple\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i].toLowerCase();
    if (seg === 'playlist') {
      const id = parts.slice(i + 1).reverse().find((p) => /^pl\.[A-Za-z0-9._-]+$/.test(p));
      if (id) return { kind: 'playlist', id };
    }
    if (seg === 'album') {
      const id = parts.slice(i + 1).reverse().find((p) => /^\d+$/.test(p));
      if (id) return { kind: 'album', id };
    }
    if (seg === 'artist') {
      const id = parts.slice(i + 1).reverse().find((p) => /^\d+$/.test(p));
      if (id) return { kind: 'artist', id };
    }
  }
  return null;
}

function spotifyArtistIn(text) {
  const s = (text || '').trim();
  const uri = s.match(/^spotify:artist:([A-Za-z0-9]{22})$/i);
  if (uri) return uri[1];
  try {
    const u = new URL(s);
    if (!/(^|\.)spotify\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/\/artist\/([A-Za-z0-9]{22})\b/);
    return m ? m[1] : null;
  } catch { return null; }
}

function openMusicLink(raw, { fromSearch = false, notify = false } = {}) {
  const s = unwrapTintLink(raw);
  if (!s) return false;
  const clearBox = () => { if (fromSearch) { searchBox.value = ''; searchBox.blur(); } };

  // YouTube / YouTube Music playlist
  const listed = youtube.playlistIn(s);
  if (listed) {
    clearBox();
    notePasted(listed);
    location.hash = '#/playlist/y/' + encodeURIComponent(listed);
    if (notify) toast('Opened YouTube Music playlist in Tint', { icon: 'link' });
    return true;
  }

  // Spotify playlist, album, artist, or track
  const spotted = spotify.linkIn(s);
  const spottedArtist = !spotted ? spotifyArtistIn(s) : null;
  if (spotted && spotify.isSignedIn() && (spotted.kind === 'playlist' || spotted.kind === 'album')) {
    clearBox();
    location.hash = `#/${spotted.kind}/s/${encodeURIComponent(spotted.id)}`;
    if (notify) toast(`Opened Spotify ${spotted.kind} in Tint`, { icon: 'link' });
    return true;
  }
  if (spottedArtist && spotify.isSignedIn()) {
    clearBox();
    location.hash = `#/artist/s/${encodeURIComponent(spottedArtist)}`;
    if (notify) toast('Opened Spotify artist in Tint', { icon: 'link' });
    return true;
  }

  // Apple Music playlist, album, or artist
  const appleLink = appleLinkIn(s);
  if (appleLink && apple.isSignedIn()) {
    clearBox();
    location.hash = `#/${appleLink.kind}/a/${encodeURIComponent(appleLink.id)}`;
    if (notify) toast(`Opened Apple Music ${appleLink.kind} in Tint`, { icon: 'link' });
    return true;
  }

  // Any other external link (tracks, signed-out Spotify/Apple links, YouTube songs) opens via search.
  if (!fromSearch) {
    location.hash = '#/search/' + encodeURIComponent(s);
    if (notify) toast('Opened link in Tint', { icon: 'link' });
    return true;
  }
  return false;
}

let lastExternalLink = '';
let lastExternalAt = 0;

function isMusicLink(raw) {
  const s = unwrapTintLink(raw);
  if (!s || /^tint:/i.test(s)) return false;
  if (/^spotify:(track|album|playlist|artist):[A-Za-z0-9]{22}$/i.test(s)) return true;
  let norm = s;
  if (/^(music|itmss):\/\//i.test(norm)) norm = 'https://' + norm.replace(/^(music|itmss):\/\//i, '');
  let u;
  try { u = new URL(norm); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'open.spotify.com' || host === 'play.spotify.com' || host === 'spotify.link') return true;
  if (host === 'music.apple.com' || host.endsWith('.music.apple.com')) return true;
  if (host === 'music.youtube.com' || host === 'youtu.be') return true;
  if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
    const p = u.pathname.toLowerCase();
    return p === '/watch' || p === '/playlist';
  }
  return false;
}

function handleExternalLink(raw) {
  const url = (raw || '').trim();
  if (!url) return;
  const invite = codeIn(url);
  if (invite) {
    location.hash = '#/together/' + showCode(invite);
    return;
  }
  if (!isMusicLink(url)) {
    toast('Only Spotify, Apple Music, and YouTube Music links can be opened.', { ms: 4000, icon: 'alert' });
    return;
  }
  const now = Date.now();
  if (url === lastExternalLink && now - lastExternalAt < 1500) return;
  lastExternalLink = url;
  lastExternalAt = now;
  openMusicLink(url, { notify: true });
}

async function checkPendingLink() {
  try {
    const res = await get('/api/pending-link');
    if (res?.url) handleExternalLink(res.url);
  } catch { }
}

function drawAppleTabs() {
  // "Listen now" follows the person's main service: it opens with whichever source that is, and
  // also shows their other connected services' picks alongside it.
  const wanted = prefs.prefs.mainService;
  const main = ['apple', 'youtube', 'spotify', 'pc'].includes(wanted)
    ? wanted
    : apple.isSignedIn() ? 'apple' : youtube.isSignedIn() ? 'youtube' : spotify.isSignedIn() ? 'spotify' : 'pc';
  const available = main === 'pc'
    || (main === 'apple' && (apple.getStatus() === 'ready' || apple.isSignedIn()))
    || (main === 'youtube' && (prefs.prefs.youtube || youtube.isSignedIn()))
    || (main === 'spotify' && (prefs.prefs.spotify?.enabled || spotify.isSignedIn()));
  $('tab-home').hidden = !available;
  moveInk();
}

/**
 * Glides the underline to the open page's tab, as wide as the tab's words. On a page without a tab
 * (an album, settings) it fades away, and fades back in place rather than sliding from where it was.
 */
function moveInk() {
  const ink = $('tab-ink');
  const tab = document.querySelector('#tabs button[aria-current="page"]');
  if (!tab || tab.hidden) { ink.classList.remove('is-on'); return; }
  const wasOn = ink.classList.contains('is-on');
  if (!wasOn) ink.classList.add('no-slide');
  const pad = parseFloat(getComputedStyle(tab).paddingLeft) || 0;
  ink.style.width = `${tab.offsetWidth - pad * 2}px`;
  ink.style.translate = `${tab.offsetLeft + pad}px 0`;
  if (!wasOn) {
    void ink.offsetWidth; // takes the new place before transitions return
    ink.classList.remove('no-slide');
  }
  ink.classList.add('is-on');
}
window.addEventListener('resize', () => moveInk());
document.fonts?.ready.then(() => moveInk());

// Keep the app feeling native: block the browser's default right-click menu outside text fields
// and text selections. Cards, songs, lyrics and the deck provide Tint's own context menus.
document.addEventListener('contextmenu', (e) => {
  if (e.defaultPrevented) return;
  const target = e.target;
  if (target?.closest?.('input, textarea, [contenteditable]')) return;
  if (window.getSelection?.()?.toString().trim()) return;
  e.preventDefault();
});

// ---- keyboard -----------------------------------------------------------------------------------

document.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  const typing = tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox' || tag === 'TEXTAREA' || tag === 'SELECT';

  if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.key === '/' && !typing)) {
    e.preventDefault();
    searchBox.focus();
    searchBox.select();
    return;
  }
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); history.back(); return; }
  if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); history.forward(); return; }
  if (typing) return;

  if (e.key === ' ' && !e.defaultPrevented && tag !== 'BUTTON' && tag !== 'A' && tag !== 'SUMMARY') {
    e.preventDefault();
    player.toggle();
  } else if (e.ctrlKey && e.key === 'ArrowRight') {
    e.preventDefault();
    player.next();
  } else if (e.ctrlKey && e.key === 'ArrowLeft') {
    e.preventDefault();
    player.prev();
  }
});

// ---- start --------------------------------------------------------------------------------------

async function boot() {
  // Start the independent round trips together before doing the synchronous DOM setup, so
  // preferences, collection and local library load alongside each other instead of in a chain.
  const prefsReady = prefs.load().catch(() => {});
  const libraryReady = library.start();
  const collectionReady = collection.load();
  await prefsReady;
  initBar();
  initDeckResize();
  initDeck({ onAddToPlaylist: playlistPanel });
  initPresence();
  initSystem();
  together.initTogether();
  player.restore();
  themeNow().catch(() => {});

  library.onChange(() => refresh('local'));
  prefs.onChange(() => { drawAppleTabs(); refresh('prefs'); });
  apple.onChange(() => { drawAppleTabs(); refresh('apple'); });
  youtube.onChange(() => { drawAppleTabs(); refresh('youtube'); });
  spotify.onChange(() => { drawAppleTabs(); refresh('spotify'); });
  update.onChange(() => refresh('update'));
  // Before the page hears of a new song, so Home already lists it.
  played.init();
  collection.onChange(() => refresh('collection'));
  likes.onChange(() => refresh('collection'));
  player.on((kind) => { if (kind === 'track') refresh('track'); });

  const services = Promise.all([youtube.init({ quick: true }).then(() => {
    // Don't open the hidden YouTube site page on launch while nothing is sounding; row hover,
    // search and playback warm it just ahead of need.
    if (player.current()?.source === 'youtube' && (player.state.playing || player.state.loading)) youtube.warm();
  }), spotify.init().then(() => {
    if (prefs.prefs.mainService === 'spotify') spotify.warm();
  })]);
  await Promise.all([libraryReady, collectionReady]);
  // A first start opens on the welcome, which asks where the music comes from.
  if (!prefs.prefs.welcomed) history.replaceState(null, '', '#/welcome');
  show();
  drawAppleTabs();
  performance.mark('tint-view');
  apple.init().then(() => { likes.warm(); warmPlaylists(); });
  update.init();
  await services;
  likes.warm();

  // Receive links opened from other apps (via tint://, spotify:, music:, or CLI handoff).
  window.chrome?.webview?.addEventListener('message', ({ data }) => {
    if (data?.is === 'open-link' && data.url) {
      handleExternalLink(data.url);
      get('/api/pending-link').catch(() => {}); // drain queue copy
    }
  });
  function warmPlaylists() {
    for (const service of [apple, youtube, spotify]) {
      if (service.isSignedIn()) service.libraryPlaylists();
    }
  }
  warmPlaylists();
  window.addEventListener('focus', () => { checkPendingLink(); warmPlaylists(); });
  setInterval(() => { if (!document.hidden) warmPlaylists(); }, 30 * 60 * 1000);
  checkPendingLink();
}

// A handle for poking at the app from DevTools.
window.tint = { player, apple, youtube, spotify, library, prefs, update, collection, likes, backup, together };

boot();
