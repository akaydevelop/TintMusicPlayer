export async function matchPlaylist(tracks, destination, find, progress, stopped) {
  const field = destination + 'Id';
  const rows = new Array(tracks.length);
  const requests = new Map();
  let cursor = 0, done = 0;
  async function worker() {
    while (!stopped() && cursor < tracks.length) {
      const i = cursor++, original = tracks[i];
      let match = null, reason = '';
      try {
        if (original.source === destination && original[field] && original.playable !== false) match = original;
        else if (original.title) {
          const key = JSON.stringify([original.isrc, original.title, original.artist, original.duration, original.explicit]);
          if (!requests.has(key)) requests.set(key, find(original));
          match = await requests.get(key);
        }
        if (!match?.[field] || match.playable === false) reason = 'No match';
      } catch { reason = 'Search failed'; }
      if (stopped()) return;
      rows[i] = { original, match, reason };
      progress(++done);
    }
  }
  await Promise.all([worker(), worker()]);
  if (stopped()) return null;
  return markDuplicates(rows, destination);
}

export function markDuplicates(rows, destination) {
  const field = destination + 'Id';
  const seen = new Set();
  for (const row of rows) {
    if (row.reason === 'Duplicate') row.reason = '';
    if (row.reason) continue;
    const id = row.match[field];
    if (seen.has(id)) row.reason = 'Duplicate';
    seen.add(id);
  }
  return rows;
}

// Create once. Never retry a write automatically after an ambiguous response.
export async function transfer(service, title, tracks, progress) {
  const card = await service.createPlaylist(title);
  if (!card?.id) throw new Error('Check your library before trying again. No playlist ID was returned.');
  let sent = 0;
  try {
    while (sent < tracks.length) {
      const batch = tracks.slice(sent, sent + 50);
      await service.addToPlaylist(card.id, batch);
      sent += batch.length;
      progress(sent);
    }
    const actual = await service.playlist(card.id);
    const field = card.source + 'Id';
    const saved = new Set(actual.tracks.map(t => t[field]));
    const missing = tracks.filter(t => !saved.has(t[field]));
    return { card, sent, missing };
  } catch (error) {
    return { card, sent, error: error.message || 'The service did not respond.' };
  }
}
