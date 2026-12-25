// Drags the border between the now-playing deck and the library to resize the deck.
// The width is remembered locally; double-click (or Home/Enter) returns to the CSS default.

export const DECK_MIN = 240;
export const DECK_MAX = 480;
const WIDTH_KEY = 'tint.deck.width';
const KEY_STEP = 16;

export function clampDeckWidth(px) {
  const n = Math.round(Number(px));
  if (!Number.isFinite(n)) return DECK_MIN;
  return Math.min(DECK_MAX, Math.max(DECK_MIN, n));
}

export function loadDeckWidth(storage) {
  try {
    storage ??= globalThis.localStorage;
    const raw = storage.getItem(WIDTH_KEY);
    if (raw == null || String(raw).trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? clampDeckWidth(n) : null;
  } catch { return null; }
}

function storeDeckWidth(px, storage) {
  try {
    storage ??= globalThis.localStorage;
    storage.setItem(WIDTH_KEY, String(clampDeckWidth(px)));
  } catch { /* storage blocked or full: keep the width for this run */ }
}

function forgetDeckWidth(storage) {
  try {
    storage ??= globalThis.localStorage;
    storage.removeItem(WIDTH_KEY);
  } catch { /* storage blocked */ }
}

export function applyDeckWidth(root, px) {
  if (!root?.style) return;
  if (px == null) root.style.removeProperty('--deck-w');
  else root.style.setProperty('--deck-w', clampDeckWidth(px) + 'px');
}

export function initDeckResize() {
  const root = document.documentElement;
  const app = document.getElementById('app');
  const deck = document.getElementById('deck');
  const handle = document.getElementById('deck-resizer');
  if (!root || !app || !deck || !handle) return;

  const measured = () => {
    const rect = deck.getBoundingClientRect();
    return Math.round(rect.width) || DECK_MIN;
  };
  const syncAria = (px) => handle.setAttribute('aria-valuenow', String(px));

  const saved = loadDeckWidth();
  if (saved != null) applyDeckWidth(root, saved);
  syncAria(saved ?? measured());

  let drag = null;

  const setWidth = (px) => {
    const w = clampDeckWidth(px);
    applyDeckWidth(root, w);
    syncAria(w);
    return w;
  };

  const resetWidth = () => {
    forgetDeckWidth();
    applyDeckWidth(root, null);
    syncAria(measured());
  };

  const onMove = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    drag.width = setWidth(ev.clientX - drag.left);
  };

  const finish = (ev) => {
    if (!drag || (ev && ev.pointerId != null && ev.pointerId !== drag.id)) return;
    const done = drag;
    drag = null;
    root.classList.remove('is-resizing-deck');
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', finish);
    handle.removeEventListener('pointercancel', finish);
    handle.removeEventListener('lostpointercapture', finish);
    try { handle.releasePointerCapture?.(done.id); } catch { /* already released */ }
    // Only a real drag fixes a width; a simple click leaves the responsive default alone.
    if (done.width != null) storeDeckWidth(done.width);
  };

  handle.addEventListener('pointerdown', (e) => {
    if (drag || (e.button ?? 0) !== 0 || e.isPrimary === false) return;
    const id = e.pointerId;
    drag = { id, left: app.getBoundingClientRect().left, width: null };
    try { handle.setPointerCapture?.(id); } catch { /* pointer may be gone */ }
    root.classList.add('is-resizing-deck');
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('lostpointercapture', finish);
  });

  handle.addEventListener('dblclick', resetWidth);

  handle.addEventListener('keydown', (e) => {
    let next = null;
    if (e.key === 'ArrowLeft') next = measured() - KEY_STEP;
    else if (e.key === 'ArrowRight') next = measured() + KEY_STEP;
    else if (e.key === 'Home') next = DECK_MIN;
    else if (e.key === 'End') next = DECK_MAX;
    else if (e.key === 'Enter') { e.preventDefault(); resetWidth(); return; }
    else return;
    e.preventDefault();
    storeDeckWidth(setWidth(next));
  });

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => { if (!drag) syncAria(measured()); }).observe(deck);
  } else if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => { if (!drag) syncAria(measured()); });
  }
}
