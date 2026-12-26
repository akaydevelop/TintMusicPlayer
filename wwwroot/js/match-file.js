// Sends one local song from this PC to another Tint in a Music Together Jam, so a Tint Match can
// use the same recording on both PCs. Signaling rides the room's encrypted relay messages; the
// audio goes straight between the two copies over an ordered WebRTC data channel. Nothing passes
// through a server of Tint's (there isn't one), and only a song its owner shared as a pick is served.

const CHUNK = 16 * 1024;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const MAX_BYTES = 128 * 1024 * 1024;
const SIGNAL_MS = 15000;
const STALL_MS = 45000;
const GATHER_MS = 2500;
const ICE = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
};
const MIME_EXT = [
  [/^audio\/mpeg\b/i, '.mp3'],
  [/^audio\/mp4\b/i, '.m4a'],
  [/^audio\/x-m4a\b/i, '.m4a'],
  [/^audio\/aac\b/i, '.aac'],
  [/^audio\/flac\b/i, '.flac'],
  [/^audio\/wav\b|^audio\/x-wav/i, '.wav'],
  [/^audio\/ogg\b/i, '.ogg'],
  [/^audio\/opus\b/i, '.opus'],
];

const text = (value, max) => String(value ?? '').slice(0, max);
const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

function safeName(value) {
  return text(value, 160).replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function extension(mime, ext) {
  const own = text(ext, 8).replace(/^\./, '').toLowerCase();
  if (/^[a-z0-9]{1,5}$/.test(own) && own !== 'm4p') return `.${own}`;
  for (const [pattern, fallback] of MIME_EXT) if (pattern.test(mime || '')) return fallback;
  return '.mp3';
}

function readSong(value) {
  if (!value || typeof value !== 'object' || typeof value.title !== 'string') return null;
  return {
    title: text(value.title, 300),
    artist: text(value.artist, 300),
    album: text(value.album, 300),
    duration: number(value.duration),
    isrc: value.isrc ? text(value.isrc, 12) : undefined,
    from: value.from === 'local' ? 'local' : 'other',
  };
}

/** Waits until the local description carries its ICE candidates, or a short grace runs out. */
function gathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
    const timer = setTimeout(finish, GATHER_MS);
    pc.addEventListener('icegatheringstatechange', check);
    check();
  });
}

/**
 * `send(message)` posts one encrypted room message; `me()` is this PC's id in the room;
 * `findLocal(song)` finds the local track for a pick this PC shared, or null.
 */
export function createMatchFiles({ send, me, findLocal }) {
  const transfers = new Map();
  let seq = 0;

  const newRequestId = () => `${text(me(), 8)}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;

  function closeChannel(st) {
    const { pc, dc } = st;
    st.pc = null;
    st.dc = null;
    if (dc) {
      try {
        dc.onopen = dc.onclose = dc.onmessage = dc.onerror = null;
        dc.close();
      } catch { /* already closed */ }
    }
    if (pc) {
      try {
        pc.onicecandidate = pc.onconnectionstatechange = pc.ondatachannel = null;
        pc.close();
      } catch { /* already closed */ }
    }
  }

  function settle(st, value) {
    if (st.done) return;
    st.done = true;
    clearTimeout(st.timer);
    closeChannel(st);
    transfers.delete(st.req);
    st.resolve?.(value);
  }

  function tell(st, step, extra = {}) {
    send({ type: 'match-file', step, to: st.peer, req: st.req, ...extra });
  }

  function fail(st, message) {
    if (st.done) return;
    tell(st, 'error', { message: text(message || 'failed', 100) });
    settle(st, null);
  }

  function arm(st, ms) {
    clearTimeout(st.timer);
    st.timer = setTimeout(() => {
      if (st.done) return;
      tell(st, 'cancel');
      settle(st, null);
    }, ms);
  }

  function makePeer(st) {
    const pc = new RTCPeerConnection(ICE);
    st.pc = pc;
    pc.onconnectionstatechange = () => {
      if (!st.done && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) fail(st);
    };
    return pc;
  }

  function waitForOpen(dc) {
    return new Promise((resolve) => {
      if (dc.readyState === 'open') { resolve(true); return; }
      const finish = (ok) => {
        dc.removeEventListener('open', onOpen);
        dc.removeEventListener('close', onClose);
        dc.removeEventListener('error', onClose);
        resolve(ok);
      };
      const onOpen = () => finish(true);
      const onClose = () => finish(false);
      dc.addEventListener('open', onOpen, { once: true });
      dc.addEventListener('close', onClose, { once: true });
      dc.addEventListener('error', onClose, { once: true });
    });
  }

  async function waitDrain(dc) {
    while (dc.bufferedAmount > HIGH_WATER) {
      if (dc.readyState !== 'open') throw new Error('The file connection closed.');
      await new Promise((resolve) => {
        let timer = 0;
        const done = () => {
          clearTimeout(timer);
          dc.removeEventListener('bufferedamountlow', done);
          dc.removeEventListener('close', done);
          resolve();
        };
        dc.addEventListener('bufferedamountlow', done, { once: true });
        dc.addEventListener('close', done, { once: true });
        timer = setTimeout(done, 1000);
      });
    }
    if (dc.readyState !== 'open') throw new Error('The file connection closed.');
  }

  async function sendFile(st) {
    const track = st.track;
    const res = await fetch(`media/${encodeURIComponent(track.fileId)}`);
    if (!res.ok || !res.body) throw new Error('The local file could not be read.');
    const mime = text(res.headers.get('content-type'), 80) || 'application/octet-stream';
    const size = Number(res.headers.get('content-length')) || 0;
    if (!size || size > MAX_BYTES) throw new Error('That song is too large to send.');
    const stem = safeName(`${track.artist || ''} - ${track.title || 'Song'}`) || 'Song';
    const name = `${stem}${extension(mime, track.ext)}`;

    const dc = st.dc;
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.send(JSON.stringify({ kind: 'meta', name, mime, size }));
    arm(st, STALL_MS);
    const reader = res.body.getReader();
    let sent = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      for (let offset = 0; offset < value.byteLength; offset += CHUNK) {
        await waitDrain(dc);
        const piece = value.subarray(offset, Math.min(value.byteLength, offset + CHUNK));
        dc.send(piece);
        sent += piece.byteLength;
        arm(st, STALL_MS);
      }
    }
    if (sent !== size) throw new Error('The local file changed while sending.');
  }

  function bindSender(st) {
    const dc = st.dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onmessage = (event) => {
      if (typeof event.data !== 'string' || st.done) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg?.kind === 'saved') settle(st, true);
      else if (msg?.kind === 'error') settle(st, null);
    };
    waitForOpen(dc).then(async (open) => {
      if (st.done) return;
      if (!open) { settle(st, null); return; }
      try {
        await sendFile(st);
      } catch (e) {
        fail(st, e?.message);
      }
    });
  }

  async function saveReceived(st) {
    const dc = st.dc;
    try {
      const blob = new Blob(st.chunks, { type: st.meta.mime || 'application/octet-stream' });
      st.chunks = [];
      const res = await fetch(`api/match/song?name=${encodeURIComponent(st.meta.name || 'Song.mp3')}`, {
        method: 'POST',
        headers: { 'X-Tint': '1' },
        body: blob,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.fileId) throw new Error(data?.error || `Saving answered ${res.status}.`);
      try { dc?.send(JSON.stringify({ kind: 'saved' })); } catch { /* sender already gone */ }
      await new Promise((resolve) => setTimeout(resolve, 80));
      settle(st, data);
    } catch (e) {
      try { dc?.send(JSON.stringify({ kind: 'error', message: text(e?.message, 160) })); } catch { /* closed */ }
      settle(st, null);
    }
  }

  function bindReceiver(st) {
    const dc = st.dc;
    dc.binaryType = 'arraybuffer';
    st.meta = null;
    st.chunks = [];
    st.got = 0;
    st.saving = false;
    dc.onmessage = (event) => {
      if (st.done) return;
      arm(st, STALL_MS);
      if (typeof event.data === 'string') {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg?.kind !== 'meta' || st.meta) return;
        const size = Number(msg.size);
        if (!Number.isFinite(size) || size <= 0 || size > MAX_BYTES) { fail(st, 'That song is too large.'); return; }
        st.meta = { size, name: text(msg.name, 180) || 'Song.mp3', mime: text(msg.mime, 80) };
        return;
      }
      if (!(event.data instanceof ArrayBuffer) || !st.meta || st.saving) return;
      const bytes = new Uint8Array(event.data);
      st.chunks.push(bytes);
      st.got += bytes.byteLength;
      if (st.got > st.meta.size) { fail(st, 'The song arrived too large.'); return; }
      if (st.got === st.meta.size) {
        st.saving = true;
        saveReceived(st);
      }
    };
    dc.onclose = () => { if (!st.done && !st.saving) settle(st, null); };
  }

  function receiveWant(message, from) {
    if (typeof message.req !== 'string' || !message.req || message.req.length > 100) return;
    const req = message.req;
    if (from === me() || transfers.has(req)) return;
    const song = readSong(message.song);
    const track = song ? findLocal(song) : null;
    if (!track?.fileId) {
      send({ type: 'match-file', step: 'error', to: from, req, message: 'not found' });
      return;
    }
    if (typeof RTCPeerConnection === 'undefined') {
      send({ type: 'match-file', step: 'error', to: from, req, message: 'no WebRTC here' });
      return;
    }
    const st = { role: 'owner', req, peer: from, track, resolve: null, timer: 0, pc: null, dc: null, done: false };
    transfers.set(req, st);
    try {
      const pc = makePeer(st);
      st.dc = pc.createDataChannel('tint-file', { ordered: true });
      bindSender(st);
      arm(st, SIGNAL_MS);
      (async () => {
        const offer = await pc.createOffer();
        if (st.done) return;
        await pc.setLocalDescription(offer);
        await gathered(pc);
        if (st.done) return;
        tell(st, 'offer', { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
      })().catch((e) => fail(st, e?.message));
    } catch (e) {
      fail(st, e?.message);
    }
  }

  function receiveOffer(st, message) {
    if (st.role !== 'asker' || st.pc || !message.sdp?.sdp) return;
    (async () => {
      const pc = makePeer(st);
      st.ice = [];
      pc.ondatachannel = (event) => {
        st.dc = event.channel;
        bindReceiver(st);
      };
      await pc.setRemoteDescription(message.sdp);
      const answer = await pc.createAnswer();
      if (st.done) return;
      await pc.setLocalDescription(answer);
      await gathered(pc);
      if (st.done) return;
      tell(st, 'answer', { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
      arm(st, STALL_MS);
    })().catch((e) => fail(st, e?.message));
  }

  function receiveAnswer(st, message) {
    if (st.role !== 'owner' || !st.pc || st.pc.remoteDescription || !message.sdp?.sdp) return;
    st.pc.setRemoteDescription(message.sdp)
      .then(() => { if (!st.done) arm(st, STALL_MS); })
      .catch((e) => fail(st, e?.message));
  }

  function handle(message, from) {
    if (message?.type !== 'match-file') return false;
    if (typeof message.to !== 'string' || typeof message.req !== 'string') return true;
    if (message.to !== me()) return true;
    if (message.step === 'want') { receiveWant(message, from); return true; }
    const st = transfers.get(message.req);
    if (!st || st.peer !== from) return true;
    if (message.step === 'offer') receiveOffer(st, message);
    else if (message.step === 'answer') receiveAnswer(st, message);
    else if (message.step === 'error' || message.step === 'cancel') settle(st, null);
    return true;
  }

  function request(song, peer) {
    if (!peer || !me() || typeof RTCPeerConnection === 'undefined') return Promise.resolve(null);
    const req = newRequestId();
    return new Promise((resolve) => {
      const st = { role: 'asker', req, peer, song: readSong(song), resolve, timer: 0, pc: null, dc: null, done: false };
      if (!st.song) { resolve(null); return; }
      transfers.set(req, st);
      send({ type: 'match-file', step: 'want', to: peer, req, song: st.song });
      arm(st, SIGNAL_MS);
    });
  }

  function close() {
    for (const st of [...transfers.values()]) settle(st, null);
    transfers.clear();
  }

  return { request, handle, close };
}
