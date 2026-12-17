// Only one speculative lookup may run. A new plan discards everything still
// waiting, while foreground requests go straight to the shared server cache.
export function createPreloader(players, active, lookup, usePage, warmPage, warmSpotify) {
  let generation = 0, ready = null, tail = Promise.resolve(), timer, expiry;
  const key = t => t.source === 'local' ? 'file:' + t.fileId : 'yt:' + t.youtubeId;

  function clear() {
    clearTimeout(expiry);
    if (ready && ready.el !== active()) {
      ready.el.removeAttribute('src');
      ready.el.load();
    }
    ready = null;
  }

  function cancel() {
    ++generation;
    clearTimeout(timer);
    clear();
  }

  function take(track) {
    const item = ready;
    if (item && key(track) === item.key && !item.el.error && performance.now() < item.until) {
      clearTimeout(expiry);
      ready = null;
      return item;
    }
    return null;
  }

  function plan(tracks, delay) {
    const id = ++generation;
    clearTimeout(timer);
    timer = setTimeout(() => {
      tail = tail.then(async () => {
        if (id !== generation) return;
        if (!tracks[0] || ready?.key !== key(tracks[0])) clear();
        for (const [i, t] of tracks.entries()) {
          if (id !== generation) return;
          if (!t || t.playable === false) continue;
          if (t.source === 'spotify') { warmSpotify(); continue; }
          if (t.source !== 'local' && t.source !== 'youtube') continue;
          if (t.source === 'youtube' && usePage(t)) { warmPage(); continue; }
          if (i === 0 && ready && !ready.el.error) continue;
          const info = t.source === 'local' ? { url: 'media/' + t.fileId } : await lookup(t.youtubeId, { ahead: true });
          if (id !== generation) return;
          if (i !== 0) continue;
          const el = players.find(p => p !== active() && p.paused);
          if (!el) continue;
          ready = { el, info, key: key(t), until: performance.now() + 540000 };
          expiry = setTimeout(clear, 540000);
          el.preload = 'auto';
          el.src = info.url;
        }
      }).catch(() => {}); // A failed prediction never skips a song.
    }, delay);
  }
  return { plan, take, cancel };
}
