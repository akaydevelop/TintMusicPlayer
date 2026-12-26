import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../wwwroot/js/match-file.js', import.meta.url), 'utf8');
const { createMatchFiles } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

class FakeChannel {
  constructor(label) {
    this.label = label;
    this.readyState = 'connecting';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.binaryType = 'blob';
    this.peer = null;
    this.listeners = new Map();
  }
  addEventListener(type, fn, opts) {
    const list = this.listeners.get(type) || [];
    this.listeners.set(type, list);
    list.push({ fn, once: opts === true || !!opts?.once });
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((l) => l.fn !== fn));
  }
  emit(type, event = {}) {
    this['on' + type]?.(event);
    const list = [...(this.listeners.get(type) || [])];
    for (const l of list) {
      if (l.once) this.removeEventListener(type, l.fn);
      l.fn(event);
    }
  }
  send(data) {
    if (this.readyState !== 'open') throw new Error('not open');
    const copy = typeof data === 'string' ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    setTimeout(() => {
      if (this.peer?.readyState === 'open') this.peer.onmessage?.({ data: copy });
    }, 0);
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.emit('close');
  }
}

const peers = new Map();
let pcSeq = 0;
class FakePC {
  constructor() {
    this.id = 'pc' + ++pcSeq;
    this.iceGatheringState = 'new';
    this.connectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.channels = [];
    this.linked = false;
    peers.set(this.id, this);
  }
  createDataChannel(label) {
    const channel = new FakeChannel(label);
    this.channels.push(channel);
    return channel;
  }
  async createOffer() { return { type: 'offer', sdp: JSON.stringify({ id: this.id }) }; }
  async createAnswer() { return { type: 'answer', sdp: JSON.stringify({ id: this.id }) }; }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    this.iceGatheringState = 'complete';
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    const { id } = JSON.parse(desc.sdp);
    if (desc.type === 'answer') this.link(peers.get(id));
  }
  link(remote) {
    if (this.linked || !remote) return;
    this.linked = remote.linked = true;
    this.connectionState = remote.connectionState = 'connected';
    for (const channel of this.channels) {
      const other = new FakeChannel(channel.label);
      channel.peer = other;
      other.peer = channel;
      channel.readyState = other.readyState = 'open';
      setTimeout(() => {
        remote.ondatachannel?.({ channel: other });
        channel.emit('open');
        other.emit('open');
      }, 0);
    }
  }
  addEventListener() {}
  removeEventListener() {}
  close() { this.connectionState = 'closed'; }
}

test('a local song flows from the owner PC to the Match listener through relay signaling and WebRTC', { timeout: 4000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalPC = globalThis.RTCPeerConnection;
  const fileBytes = new Uint8Array(40_000);
  for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 31 + 7) & 255;
  const localTrack = { fileId: 'abc123', title: 'Local Song', artist: 'Owner', album: 'Album', duration: 180, ext: 'flac' };
  let saved = null;
  globalThis.RTCPeerConnection = FakePC;
  globalThis.fetch = async (url, options) => {
    const link = String(url);
    if (link.startsWith('media/')) {
      if (!link.includes(localTrack.fileId)) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name) => name.toLowerCase() === 'content-type' ? 'audio/flac'
            : name.toLowerCase() === 'content-length' ? String(fileBytes.length) : null,
        },
        body: {
          getReader() {
            let done = false;
            return {
              async read() {
                if (done) return { value: undefined, done: true };
                done = true;
                return { value: fileBytes, done: false };
              },
            };
          },
        },
      };
    }
    if (link.startsWith('api/match/song?')) {
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['X-Tint'], '1');
      const body = new Uint8Array(await options.body.arrayBuffer());
      saved = { bytes: body, name: decodeURIComponent(link.split('name=')[1]) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fileId: 'received42', title: 'Local Song', artist: 'Owner', album: 'Album',
          duration: 180, art: null, playable: true, ext: 'flac',
        }),
      };
    }
    throw new Error(`unexpected fetch: ${link}`);
  };

  let a, b;
  const relay = (from, to, message) => setTimeout(() => to.handle(JSON.parse(JSON.stringify(message)), from), 0);
  a = createMatchFiles({
    send: (message) => relay('A', b, message),
    me: () => 'A',
    findLocal: (song) => (song.title === 'Local Song' ? localTrack : null),
  });
  b = createMatchFiles({
    send: (message) => relay('B', a, message),
    me: () => 'B',
    findLocal: () => null,
  });
  try {
    const song = { title: 'Local Song', artist: 'Owner', album: 'Album', duration: 180, from: 'local' };
    const result = await b.request(song, 'A');
    assert.deepEqual(result, {
      fileId: 'received42', title: 'Local Song', artist: 'Owner', album: 'Album',
      duration: 180, art: null, playable: true, ext: 'flac',
    });
    assert.equal(saved.name, 'Owner - Local Song.flac');
    assert.equal(saved.bytes.length, fileBytes.length);
    assert.deepEqual(saved.bytes, fileBytes);

    // A song the owner did not share (or has no file for) is refused, never sent.
    saved = null;
    const missing = await b.request({ title: 'Not Shared', artist: 'Nobody', album: '', duration: 10, from: 'local' }, 'A');
    assert.equal(missing, null);
    assert.equal(saved, null);
  } finally {
    a.close();
    b.close();
    globalThis.fetch = originalFetch;
    globalThis.RTCPeerConnection = originalPC;
  }
});
