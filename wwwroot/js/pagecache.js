// Copies of the playlist and album pages opened lately, kept by the host (PageCache.cs), so a page
// opened again shows at once while the service is asked for anything new. Settings can empty it,
// and copies not opened or played from for a while are forgotten on their own.

import { get, post } from './api.js';

const key = (href) => encodeURIComponent(href);

// This run's copies, bounded and oldest-first, so going back and forth between pages doesn't even
// ask the host and long sessions don't pile up every page they ever saw in RAM.
const memory = new Map();
const MAX_MEMORY = 50;

function remember(href, value) {
  memory.delete(href);
  memory.set(href, value);
  if (memory.size > MAX_MEMORY) memory.delete(memory.keys().next().value);
}

// Touching a file's last-write time only matters for expiry measured in days: once per run (and then
// every few hours) is plenty instead of a disk write and HTTP call on every page revisit.
const touchedAt = new Map();
const TOUCH_EVERY_MS = 6 * 60 * 60 * 1000;

function markTouched(href) {
  touchedAt.delete(href);
  touchedAt.set(href, Date.now());
  if (touchedAt.size > 256) touchedAt.delete(touchedAt.keys().next().value);
}

function touch(href, force = false) {
  if (!href) return;
  const last = touchedAt.get(href) || 0;
  const now = Date.now();
  if (!force && now - last < TOUCH_EVERY_MS) return;
  markTouched(href);
  post(`/api/cache/touch?key=${key(href)}`).catch(() => {});
}

/** The copy kept for a page (by its address), or null. Reading it counts as using it. */
export async function read(href) {
  if (memory.has(href)) {
    touch(href);
    const kept = memory.get(href);
    memory.delete(href);
    memory.set(href, kept);
    return kept;
  }
  try {
    const kept = await get(`/api/cache?key=${key(href)}`);
    if (!kept || kept.missing) return null;
    remember(href, kept);
    markTouched(href);
    return kept;
  } catch {
    return null;
  }
}

/** Keeps the copy of a page as it is now. */
export function keep(href, page) {
  remember(href, page);
  post(`/api/cache?key=${key(href)}`, page).catch(() => {});
}

/** Something was played from a page, which keeps its copy from being forgotten. */
export function used(href) {
  touch(href, true);
}

/** Drops one page's copy (a library after signing out). */
export function forget(href) {
  memory.delete(href);
  touchedAt.delete(href);
  post(`/api/cache/forget?key=${key(href)}`).catch(() => {});
}

export const size = () => get('/api/cache/size');

export async function clear() {
  memory.clear();
  touchedAt.clear();
  return post('/api/cache/clear');
}
