export function shuffled(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Shared by the deck and Jam. The player owns engine transitions and persistence.
export function queueControls({ state, order, guarded, current, emit, save, playList }) {
  function playNext(tracks) {
    if (guarded('playNext', tracks)) return;
    tracks = tracks.filter((t) => t.playable !== false);
    if (!tracks.length) return;
    if (!state.queue.length) return playList(tracks, 0);
    state.queue.splice(state.index + 1, 0, ...tracks);
    order.original?.push(...tracks);
    emit('queue');
    save();
  }

  function addToQueue(tracks) {
    if (guarded('addToQueue', tracks)) return;
    tracks = tracks.filter((t) => t.playable !== false);
    if (!tracks.length) return;
    if (!state.queue.length) return playList(tracks, 0);
    state.queue.push(...tracks);
    order.original?.push(...tracks);
    emit('queue');
    save();
  }

  function removeAt(index) {
    if (guarded('remove', index)) return;
    if (index === state.index || index < 0 || index >= state.queue.length) return;
    const [gone] = state.queue.splice(index, 1);
    if (order.original) {
      const at = order.original.indexOf(gone);
      if (at >= 0) order.original.splice(at, 1);
    }
    if (index < state.index) state.index--;
    emit('queue');
    save();
  }

  /** Drops everything waiting after the current song. */
  function clearUpcoming() {
    if (guarded('clear')) return;
    const kept = state.queue.slice(0, state.index + 1);
    if (order.original) order.original = order.original.filter((t) => kept.includes(t));
    state.queue = kept;
    emit('queue');
    save();
  }

  function setShuffle(on) {
    if (guarded('shuffle', on)) return;
    if (on === state.shuffle) return;
    state.shuffle = on;
    const now = current();
    if (now) {
      if (on) {
        order.original = state.queue.slice();
        state.queue = [...state.queue.slice(0, state.index + 1), ...shuffled(state.queue.slice(state.index + 1))];
      } else if (order.original) {
        state.queue = order.original;
        state.index = Math.max(0, state.queue.indexOf(now));
        order.original = null;
      }
      emit('queue');
    }
    emit('modes');
    save();
  }

  function cycleRepeat() {
    if (guarded('repeat')) return;
    state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
    emit('modes');
    save();
  }

  /** Puts `tracks` in line after the current song, in place of whatever was there. */
  function replaceUpcoming(tracks) {
    state.queue = [...state.queue.slice(0, state.index + 1), ...tracks];
    order.original = null;
    emit('queue');
    save();
  }

  return { playNext, addToQueue, removeAt, clearUpcoming, setShuffle, cycleRepeat, replaceUpcoming };
}
