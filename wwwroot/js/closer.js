// The song playing, up close: its cover as large as the window allows, over a blur of itself, with
// its title (click to copy), artist and album, and a way to save the cover. Opened by clicking the
// cover or title in the now-playing panel; it follows the music if the song changes while open.
// An artist's "About" opens in the same kind of window (openAbout).

import { h, fill, cover, copyText, artAt, artFull, artFallback, closeMenu, toast } from './ui.js';
import * as player from './player.js';
import * as likes from './likes.js';
import { artistHref } from './artist.js';
import { post } from './api.js';

let current = null;

export const isOpen = () => !!current;

/** The mini player has no room for this, or for the library: the window is made whole first. */
function leaveMini() {
  if (getComputedStyle(document.getElementById('browse')).display === 'none') post('/api/mini', { on: false }).catch(() => {});
}

function go(hash) {
  leaveMini();
  location.hash = hash;
}

/**
 * The window both views share: a blurred picture filling the window behind, a close button,
 * Escape and a click on the empty space to close, and keyboard focus kept inside.
 * `onClose` runs once it is closing.
 */
function frame(label, { bodyClass = '', onClose = null } = {}) {
  closeMenu();
  leaveMini();
  const returnFocus = document.activeElement;
  const backdrop = h('div', { class: 'closer-backdrop', 'aria-hidden': 'true' });
  const body = h('div', { class: 'closer-body' + (bodyClass ? ' ' + bodyClass : '') });
  const closeButton = h('button', { class: 'icon-btn closer-close', icon: 'close', 'aria-label': 'Close', title: 'Close (Esc)', onclick: () => close() });
  const el = h('div', { class: 'closer', role: 'dialog', 'aria-modal': 'true', 'aria-label': label }, backdrop, body, closeButton);
  // A click on the empty space around the picture closes it, like a lightbox.
  el.addEventListener('click', (e) => { if (e.target === el || e.target === body || e.target === backdrop) close(); });

  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    // Keyboard focus stays inside while it is open.
    if (e.key === 'Tab') {
      const stops = [...el.querySelectorAll('button:not(:disabled), [tabindex="0"]')];
      const at = stops.indexOf(document.activeElement);
      if (e.shiftKey && at <= 0) { e.preventDefault(); stops.at(-1)?.focus(); }
      else if (!e.shiftKey && at === stops.length - 1) { e.preventDefault(); stops[0]?.focus(); }
    }
  };

  function close() {
    if (current?.el !== el) return;
    current = null;
    onClose?.();
    document.removeEventListener('keydown', onKey, true);
    el.classList.remove('is-open');
    el.classList.add('is-closing');
    setTimeout(() => el.remove(), 260);
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  function show() {
    document.addEventListener('keydown', onKey, true);
    document.body.append(el);
    current = { el, close };
    void el.offsetWidth;
    el.classList.add('is-open');
    closeButton.focus({ preventScroll: true });
  }

  return { el, backdrop, body, close, show };
}

export function open() {
  const first = player.current();
  if (current || !first) return;
  const { backdrop, body, close, show } = frame('The song playing, up close', { onClose: () => { off(); offLikes(); } });

  let shownId = null;
  let savedTo = null; // where this song's cover was saved, once it is

  function draw() {
    const track = player.current();
    if (!track) { close(); return; }
    const changed = track.id !== shownId;
    shownId = track.id;
    if (changed) savedTo = null;

    const small = artAt(track.art, 160);
    backdrop.style.backgroundImage = small ? `url("${small}")` : '';
    const big = artAt(track.art, 1000);
    const art = big
      ? h('img', { class: 'closer-img', src: big, alt: `Cover of ${track.album || track.title}`, draggable: false })
      : h('div', { class: 'closer-img is-blank' }, cover(null, 400));
    // Not every video has its big thumbnail; then the small one it was listed with.
    if (big && artFallback(track.art)) art.addEventListener('error', () => { art.src = artFallback(track.art); }, { once: true });

    const saveCover = async (button) => {
      if (savedTo) { post('/api/show-saved-art').catch(() => {}); return; }
      button.disabled = true;
      button.lastChild.textContent = 'Saving…';
      try {
        const name = [track.artist, track.album || track.title].filter(Boolean).join(' - ');
        let { path } = await post('/api/save-art', { url: artFull(track.art), name });
        if (!path && artFallback(track.art)) ({ path } = await post('/api/save-art', { url: artFallback(track.art), name }));
        if (!path) throw new Error();
        savedTo = path;
      } catch (e) {
        button.disabled = false;
        button.lastChild.textContent = 'Save cover';
        toast(e?.message || "Couldn't save the cover. Try again.", { ms: 6000, icon: 'alert' });
        return;
      }
      draw();
    };

    fill(body,
      h('figure', { class: 'closer-art' + (changed ? ' is-new' : '') }, art),
      h('div', { class: 'closer-text' },
        h('button', {
          class: 'closer-title', title: 'Copy the title',
          onclick: () => copyText(track.title, 'Title copied'),
        }, h('span', {}, track.title), h('span', { class: 'closer-copy', icon: 'copy', 'aria-hidden': 'true' })),
        h('p', { class: 'closer-by' },
          track.artist && h('button', { class: 'closer-link', onclick: () => { close(); go(artistHref(track)); } }, track.artist),
          track.artist && track.album && h('span', { class: 'closer-dot', 'aria-hidden': 'true' }, '·'),
          track.album && (track.albumHref
            ? h('button', { class: 'closer-link', onclick: () => { close(); go(track.albumHref); } }, track.album)
            : h('span', {}, track.album)))),
      h('div', { class: 'closer-actions' },
        h('button', {
          class: 'btn' + (likes.isLiked(track) ? ' is-liked' : ''),
          'aria-pressed': String(likes.isLiked(track)),
          onclick: async () => {
            try {
              const res = await likes.toggleLike(track);
              toast(res.liked ? `Liked "${track.title}" on ${res.syncedTo.join(', ')}` : `Removed "${track.title}" from Liked (${res.syncedTo.join(', ')})`, { icon: res.liked ? 'heartFilled' : 'heart' });
            } catch (e) {
              toast(e?.message || "Couldn't sync like.", { ms: 5000, icon: 'alert' });
            }
            draw();
          },
        }, h('span', { class: 'btn-icon', icon: likes.isLiked(track) ? 'heartFilled' : 'heart' }), likes.isLiked(track) ? 'Liked' : 'Like'),
        track.art && h('button', {
          class: 'btn' + (savedTo ? ' is-done' : ''),
          title: savedTo ? `Saved as ${savedTo}` : 'Save the cover to Pictures\\Tint',
          onclick: (e) => saveCover(e.currentTarget),
        }, h('span', { class: 'btn-icon', icon: savedTo ? 'folder' : 'download' }), h('span', {}, savedTo ? 'Saved · Show in folder' : 'Save cover')),
        h('button', { class: 'btn', onclick: () => copyText(`${track.title}${track.artist ? ' - ' + track.artist : ''}`, 'Title and artist copied') },
          h('span', { class: 'btn-icon', icon: 'copy' }), 'Copy title and artist'),
        h('button', { class: 'btn', onclick: () => { close(); go('#/lyrics'); } },
          h('span', { class: 'btn-icon', icon: 'lyrics' }), 'Lyrics')));
  }

  const off = player.on((kind) => { if (kind === 'track') draw(); });
  const offLikes = likes.onChange(() => draw());

  draw();
  show();
}

/**
 * An artist's "About" in full, over a blur of their photo: the photo on one side, the words on
 * the other. Opened from the artist page, where only the first lines show.
 */
export function openAbout(artist) {
  if (current || !artist?.about) return;
  const { backdrop, body, show } = frame(`About ${artist.name}`, { bodyClass: 'is-about' });
  const small = artAt(artist.art, 160);
  backdrop.style.backgroundImage = small ? `url("${small}")` : '';
  const big = artAt(artist.art, 600);
  const facts = [artist.genres?.slice(0, 2).join(', '), artist.audience].filter(Boolean).join(' · ');
  fill(body,
    h('figure', { class: 'closer-art about-photo' },
      big ? h('img', { class: 'closer-img', src: big, alt: artist.name, draggable: false }) : h('div', { class: 'closer-img is-blank' }, cover(null, 300))),
    h('div', { class: 'about-side' },
      h('p', { class: 'about-kind' }, 'About'),
      h('h2', { class: 'about-name' }, artist.name),
      facts && h('p', { class: 'about-facts' }, facts),
      h('div', { class: 'about-text', tabindex: '0' },
        h('p', {}, artist.about),
        artist.aboutFrom && h('p', { class: 'about-from' }, artist.aboutFrom))));
  show();
}

export const close = () => current?.close();
