// Music Together's line to the other copies of Tint in a session. There is no server of Tint's:
// messages go through public Nostr relays (a few at once, so one going down doesn't matter), as
// "ephemeral" events the relays pass on to whoever is listening and don't keep.
//
// The invite code is the whole secret. From it come the tag the room's events are filed under and
// the key their contents are sealed with (AES-GCM), so a relay sees only that someone posted an
// unreadable blob under a meaningless tag, and nobody without the code can read or forge a message.
// Each copy signs its events with a throwaway Nostr key made for the session (relays require a
// signature); that key is also how the others tell its messages apart.

import { schnorr, utils } from '../vendor/noble-secp256k1.js';

// Checked 2026-12-10: each passes Tint's messages on in 150-300 ms. (offchain.pub was dropped: it
// now takes messages only from people in its "web of trust".)
const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.snort.social', 'wss://nostr.mom', 'wss://relay.nostr.net', 'wss://relay.damus.io'];
const KIND = 21863; // any kind from 20000 to 29999 is ephemeral: passed on, never stored
const RETRY_MS = [2000, 5000, 10000, 30000];
const LOOK_BACK_S = 15 * 60; // how far back a subscription asks for: more than PC clocks are apart

// ---- the invite code ----------------------------------------------------------------------------

// Base32 (RFC 4648 letters, lower case): no letters that look alike in a chat, and case doesn't matter.
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const CODE_LENGTH = 25; // 125 bits, five groups of five

/** A new, random invite code. */
export function newCode() {
  const bytes = utils.randomBytes(16);
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return out.slice(0, CODE_LENGTH);
}

const GROUPED = `[${ALPHABET}]{5}(?:-?[${ALPHABET}]{5}){4}`;
// With its dashes a code is plain to see even run into the next word, as a pasted message's line
// break can leave it ("…2sr3yOr paste"); a sixth group would make it something else.
const DASHED = `[${ALPHABET}]{5}(?:-[${ALPHABET}]{5}){4}(?!-[${ALPHABET}])`;
const IN_LINK = new RegExp(`together[:/]+(${DASHED}|[${ALPHABET}]{25}(?![${ALPHABET}]))`);
const ALONE = new RegExp(`^(${GROUPED})$`);
const IN_TEXT = new RegExp(`(?:^|[^${ALPHABET}-])(${DASHED})`);

/**
 * The invite code in `text`, or null: a code on its own (grouped or not), a tint://together/ link,
 * or a grouped code inside a message. Ungrouped letters inside other text don't count, so a long
 * word typed in the search box is never taken for a code.
 */
export function codeIn(text) {
  const plain = String(text || '').trim().toLowerCase();
  const match = plain.match(IN_LINK) || plain.match(ALONE) || plain.match(IN_TEXT);
  return match ? match[1].replace(/-/g, '') : null;
}

/** The code in five groups of five, easier to read out or compare by eye. */
export const showCode = (code) => code.match(/.{5}/g).join('-');

/** A link that opens the code in Tint, for the invite message. */
export const linkFor = (code) => `tint://together/${showCode(code)}`;

// ---- sealing ------------------------------------------------------------------------------------

const encoder = new TextEncoder();
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (...parts) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(parts.join(''))));
const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function keysFor(code) {
  const topic = toHex(await sha256('tint-together/topic/', code)).slice(0, 40);
  const raw = await sha256('tint-together/seal/', code);
  const seal = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { topic, seal };
}

async function sealed(seal, message) {
  const iv = utils.randomBytes(12);
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, seal, encoder.encode(JSON.stringify(message))));
  const out = new Uint8Array(iv.length + box.length);
  out.set(iv);
  out.set(box, iv.length);
  return toBase64(out);
}

/** The message in `content`, or null when it wasn't sealed with this room's key. */
async function opened(seal, content) {
  try {
    const bytes = fromBase64(content);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, seal, bytes.subarray(12));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

// ---- the room -----------------------------------------------------------------------------------

/**
 * Joins the room an invite code names. `onMessage(message, from)` hears every message from the
 * others (never this copy's own); `onStatus(connected)` hears how many relays are reachable.
 * Returns { me, send(message), close() }; `me` is this copy's id in the room.
 */
export async function openRoom(code, { onMessage, onStatus = () => {}, relays = RELAYS }) {
  const { topic, seal } = await keysFor(code);
  const secret = utils.randomPrivateKey();
  const me = toHex(schnorr.getPublicKey(secret));
  const seen = new Set(); // event ids already handled: every relay delivers its own copy
  const sockets = new Map(); // url -> WebSocket while open
  const waiting = []; // events made while no relay was reachable, sent once one is
  let closed = false;

  const report = () => onStatus(sockets.size);

  function connect(url, attempt = 0) {
    if (closed) return;
    let socket;
    try { socket = new WebSocket(url); } catch { return retry(url, attempt); }
    const sub = 'tint' + Math.random().toString(36).slice(2, 10);
    socket.onopen = () => {
      attempt = 0;
      sockets.set(url, socket);
      // Messages are stamped by the sender's clock, and the PCs' clocks can be minutes apart. Asking
      // only for the last few seconds by this PC's clock dropped everything from a PC running behind
      // (a guest saw nothing at all). So the window is wide; the room ignores what it has already had
      // (by event id, across reconnects) and anything older than what it has heard since.
      socket.send(JSON.stringify(['REQ', sub, { kinds: [KIND], '#t': [topic], since: Math.floor(Date.now() / 1000) - LOOK_BACK_S }]));
      for (const event of waiting) socket.send(JSON.stringify(['EVENT', event]));
      if (sockets.size === 1) waiting.length = 0;
      report();
    };
    socket.onmessage = async ({ data }) => {
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      if (frame[0] !== 'EVENT' || frame[1] !== sub) return;
      const event = frame[2];
      if (!event?.id || seen.has(event.id) || event.pubkey === me || event.kind !== KIND) return;
      seen.add(event.id);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      const message = await opened(seal, event.content);
      if (message && !closed) onMessage(message, event.pubkey);
    };
    socket.onclose = () => {
      if (sockets.get(url) === socket) sockets.delete(url);
      report();
      retry(url, attempt + 1);
    };
    socket.onerror = () => { /* onclose follows and retries */ };
  }

  function retry(url, attempt) {
    if (closed) return;
    setTimeout(() => connect(url, attempt), RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
  }

  async function send(message) {
    if (closed) return;
    const event = {
      pubkey: me,
      created_at: Math.floor(Date.now() / 1000),
      kind: KIND,
      tags: [['t', topic]],
      content: await sealed(seal, message),
    };
    event.id = toHex(await sha256(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content])));
    event.sig = toHex(await schnorr.sign(event.id, secret));
    if (!sockets.size) {
      waiting.push(event);
      if (waiting.length > 20) waiting.shift();
      return;
    }
    const frame = JSON.stringify(['EVENT', event]);
    for (const socket of sockets.values()) {
      try { socket.send(frame); } catch { /* that relay is going away; onclose deals with it */ }
    }
  }

  function close() {
    closed = true;
    for (const socket of sockets.values()) {
      try { socket.close(); } catch { /* already closing */ }
    }
    sockets.clear();
  }

  relays.forEach((url) => connect(url));
  return { me, send, close };
}
