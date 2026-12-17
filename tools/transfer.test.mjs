import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../wwwroot/js/transfer.js', import.meta.url));
const { matchPlaylist, transfer, markDuplicates } = await import('data:text/javascript;base64,' + src.toString('base64'));
const tracks = Array.from({ length: 103 }, (_, i) => ({ source: 'spotify', spotifyId: String(i), title: String(i) }));
const noop = () => {};

test('an unavailable source can migrate, preserving order and reporting skips', async () => {
  const input = ['0','1','0','missing','error'].map(title => ({ title, playable: false }));
  const rows = await matchPlaylist(input, 'spotify', async t => {
    if (t.title === 'error') throw Error('offline');
    return tracks[t.title];
  }, noop, () => false);
  assert.deepEqual(rows.map(r => r.reason), ['', '', 'Duplicate', 'No match', 'Search failed']);
  assert.deepEqual(rows.slice(0,2).map(r => r.match.spotifyId), ['0','1']);
});

test('cancel prevents remaining searches', async () => {
  let stopped = false;
  const result = await matchPlaylist(tracks, 'spotify', noop, () => stopped = true, () => stopped);
  assert.equal(result, null);
});

function fake(fail) {
  const stored = [];
  return {
    stored,
    createPlaylist: async () => ({ id: 'new', source: 'spotify' }),
    async addToPlaylist(id, batch) {
      assert.equal(id, 'new');
      assert.ok(batch.length <= 50);
      if (fail && stored.length === 50) throw Error('offline');
      stored.push(...batch);
    },
    playlist: async () => ({ tracks: stored.slice(1) }),
  };
}
test('writes batches in order and verifies missing IDs', async () => {
  const service = fake(false);
  const result = await transfer(service, 'Test', tracks, noop);
  assert.deepEqual(service.stored, tracks);
  assert.deepEqual(result.missing, [tracks[0]]);
});
test('a partial transfer returns the new playlist without repeating a write', async () => {
  const result = await transfer(fake(true), 'Test', tracks, noop);
  assert.equal(result.sent, 50);
  assert.equal(result.card.id, 'new');
  assert.equal(result.error, 'offline');
});

test('manual corrections release duplicates and preserve playlist order', () => {
  const rows = [{ match: tracks[0] }, { match: tracks[0] }, { reason: 'No match' }];
  markDuplicates(rows, 'spotify');
  assert.equal(rows[1].reason, 'Duplicate');
  rows[0].match = tracks[1];
  markDuplicates(rows, 'spotify');
  assert.equal(rows[1].reason, '');
  assert.equal(rows[2].reason, 'No match');
  assert.deepEqual(rows.filter(r => !r.reason).map(r => r.match.spotifyId), ['1', '0']);
});
