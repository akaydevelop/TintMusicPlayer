// One part of a signed-in library (albums, songs or playlists from one service), shared by Apple
// Music, YouTube Music and Spotify so the three behave the same:
// - cached rows show immediately while stale shelves refresh in the background;
// - a fetch fills the list in page by page the first time, and swaps the whole list when it ends
//   on a refresh, so a saved list never shrinks half-way;
// - every service stops at the same number of items;
// - a failed fetch keeps whatever was shown, and refresh tries again.

import * as pagecache from './pagecache.js';

/** The most items any service's library part holds. */
export const LIBRARY_MAX = 20000;

/**
 * `fetchAll(add)` walks the service's pages and calls `add(items)` for each; `add` returns false
 * once LIBRARY_MAX is reached, and the walk should stop then.
 */
export function libraryShelf(service, kind, { fetchAll, signedIn, changed }) {
  const href = `library:${service}:${kind}`;
  const part = { items: [], state: 'idle', error: null, savedAt: 0 };
  let run = 0; // goes up on each fetch and each clear, so an old fetch's pages are dropped
  let fetching = false;
  let lastAttempt = 0;
  const stale = () => Date.now() - Math.max(part.savedAt, lastAttempt) >= 6 * 60 * 60 * 1000;

  async function fetchNow() {
    const mine = ++run;
    fetching = true;
    lastAttempt = Date.now();
    const first = !part.items.length;
    let got = [];
    part.state = 'loading';
    part.error = null;
    changed();
    try {
      await fetchAll((items) => {
        if (mine !== run) return false;
        const room = LIBRARY_MAX - got.length;
        if (room <= 0) return false;
        const count = Math.min(room, items.length);
        for (let i = 0; i < count; i++) got.push(items[i]);
        // A fresh array keeps callers holding an earlier page's list from seeing it mutate.
        if (first) { part.items = got.slice(); changed(); }
        return got.length < LIBRARY_MAX;
      });
      if (mine !== run) return;
      part.items = got;
      part.state = 'done';
      part.savedAt = Date.now();
      pagecache.keep(href, { items: got, savedAt: part.savedAt });
    } catch (e) {
      if (mine !== run) return;
      part.state = 'error';
      part.error = e?.message || String(e);
    } finally {
      if (mine === run) fetching = false;
    }
    changed();
  }

  async function open() {
    const mine = ++run;
    part.state = 'loading';
    const kept = await pagecache.read(href);
    if (mine !== run) return;
    if (Array.isArray(kept?.items) && kept.items.length) {
      part.items = kept.items;
      part.savedAt = kept.savedAt || 0;
      part.state = 'done';
      changed();
      if (mine === run && signedIn() && stale()) fetchNow();
    } else {
      fetchNow();
    }
  }

  return {
    /** The part as it stands ({ items, state, error, savedAt }); the first read opens it. */
    read() {
      if (part.state === 'idle' && signedIn()) open();
      else if (!fetching && (part.state === 'done' || part.state === 'error') && stale() && signedIn()) fetchNow();
      return part;
    },
    /** Asks the service again. Whatever is shown stays until the new list is complete. */
    refresh() {
      if (!signedIn() || fetching) return part;
      fetchNow();
      return part;
    },
    /** Changes the list here (a playlist made or removed in Tint), keeping the saved copy in step. */
    edit(change) {
      part.items = change(part.items);
      if (part.state === 'done') pagecache.keep(href, { items: part.items, savedAt: part.savedAt });
      changed();
    },
    /** Forgets this run's copy (a sign-in changed); `forget` also drops the saved one (signed out). */
    clear({ forget = false } = {}) {
      run++;
      lastAttempt = 0;
      fetching = false;
      part.items = [];
      part.state = 'idle';
      part.error = null;
      part.savedAt = 0;
      if (forget) pagecache.forget(href);
    },
  };
}
