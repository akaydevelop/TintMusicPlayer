// The SDK may expose the playable market version instead of the requested ID.
export function matchesSpotifyTrack(item, track, allowMetadata = false) {
  if (!item || !track?.spotifyId) return false;
  const id = track.spotifyId;
  if (item.id === id || item.uri === 'spotify:track:' + id ||
      item.linked_from?.id === id || item.linked_from?.uri === 'spotify:track:' + id) return true;
  if (!allowMetadata || !item.duration_ms || !track.duration) return false;
  const norm = value => (value || '').normalize('NFKC').toLowerCase().trim();
  const artist = norm(item.artists?.[0]?.name);
  return !!artist && !!track.title && norm(item.name) === norm(track.title)
    && (norm(track.artist) === artist || norm(track.artist).startsWith(artist + ', '))
    && Math.abs(item.duration_ms - track.duration * 1000) <= 1500;
}

export function spotifyEnded(previous, state, duration) {
  if (!previous || previous.paused || !state.paused || state.loading || state.position !== 0 || !duration) return false;
  const position = previous.positionMs + (performance.now() - previous.at);
  return position >= duration - 1200;
}

// A Spotify request can succeed before the device starts rendering audio.
export function queueIds(queue, index, single) {
  const ids = [queue[index].spotifyId];
  if (!single) {
    for (const t of queue.slice(index + 1, index + 3)) {
      if (t.source !== 'spotify' || !t.spotifyId || t.playable === false || ids.includes(t.spotifyId)) break;
      ids.push(t.spotifyId);
    }
  }
  return ids;
}

export async function watchStart({ valid, read, id, accept, retry, timing, wait = ms => new Promise(r => setTimeout(r, ms)) }) {
  let previous;
  for (const delay of [2500, 650, 2500]) {
    await wait(delay);
    if (!valid()) return;
    const state = await read();
    if (!valid()) return;
    const same = state?.track_window?.current_track?.id === id;
    const status = !state ? 'no state' : !same ? 'different track' : state.loading ? 'loading'
      : state.paused ? 'paused' : 'playing';
    if (status === 'playing') {
      timing?.probe(status, 'sync');
      accept(state);
      return;
    }
    // Never restart a paused song or take over another active device.
    if (status === 'paused' || status === 'different track') {
      timing?.probe(status, 'leave alone');
      return;
    }
    const position = state?.position ?? 0;
    if (previous?.status === status && position === previous.position && position === 0) {
      timing?.probe(status, 'retry once');
      await retry();
      return;
    }
    timing?.probe(status, 'observe');
    previous = { status, position };
  }
}
