import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../wwwroot/js/deck-resize.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '');

function setup({ saved = null, deckDefault = 320, appLeft = 0 } = {}) {
  const store = new Map();
  if (saved != null) store.set('tint.deck.width', String(saved));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };

  const rootStyle = {};
  const rootClasses = new Set();
  const root = {
    style: {
      setProperty: (k, v) => { rootStyle[k] = v; },
      removeProperty: (k) => { delete rootStyle[k]; },
    },
    classList: {
      add: (c) => rootClasses.add(c),
      remove: (c) => rootClasses.delete(c),
      contains: (c) => rootClasses.has(c),
    },
  };

  let left = appLeft;
  let fallbackWidth = deckDefault;
  const app = {
    getBoundingClientRect: () => ({ left }),
  };
  const deck = {
    getBoundingClientRect: () => ({
      width: rootStyle['--deck-w'] ? parseFloat(rootStyle['--deck-w']) : fallbackWidth,
    }),
  };

  const listeners = new Map();
  const attrs = {};
  const captured = new Set();
  const handle = {
    attrs,
    listeners,
    setAttribute: (k, v) => { attrs[k] = String(v); },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => listeners.get(ev)?.delete(fn),
    emit: (ev, data = {}) => {
      for (const fn of [...(listeners.get(ev) || [])]) fn(data);
    },
    setPointerCapture: (id) => { captured.add(id); },
    releasePointerCapture: (id) => { captured.delete(id); },
  };

  const observers = [];
  class ResizeObserver {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe(el) { this.el = el; }
  }

  const document = {
    documentElement: root,
    getElementById: (id) => ({ app, deck, 'deck-resizer': handle }[id] || null),
  };

  const api = runInNewContext(src + '\n({ DECK_MIN, DECK_MAX, clampDeckWidth, loadDeckWidth, applyDeckWidth, initDeckResize })', {
    document, localStorage, ResizeObserver, Math, Number, String,
  });
  api.initDeckResize();
  return {
    ...api, root, rootStyle, rootClasses, handle, attrs, captured, store, localStorage,
    observers,
    setDeckDefault: (w) => { fallbackWidth = w; observers.forEach((o) => o.cb()); },
    getRootStyle: (k) => rootStyle[k],
  };
}

test('clampDeckWidth keeps the deck between 240 and 480px', () => {
  const t = setup();
  assert.equal(t.clampDeckWidth(100), 240);
  assert.equal(t.clampDeckWidth(240), 240);
  assert.equal(t.clampDeckWidth(321.4), 321);
  assert.equal(t.clampDeckWidth(321.6), 322);
  assert.equal(t.clampDeckWidth(481), 480);
  assert.equal(t.clampDeckWidth('nope'), 240);
});

test('init applies a saved width and ignores invalid stored values', () => {
  const t = setup({ saved: 345, deckDefault: 320 });
  assert.equal(t.rootStyle['--deck-w'], '345px');
  assert.equal(t.attrs['aria-valuenow'], '345');

  const huge = setup({ saved: 9999, deckDefault: 320 });
  assert.equal(huge.rootStyle['--deck-w'], '480px');
  assert.equal(huge.attrs['aria-valuenow'], '480');

  const bad = setup({ saved: 'abc', deckDefault: 320 });
  assert.equal(bad.rootStyle['--deck-w'], undefined);
  assert.equal(bad.attrs['aria-valuenow'], '320');
});

test('dragging resizes live, clamps, and persists once released', () => {
  const t = setup({ deckDefault: 320, appLeft: 20 });
  t.handle.emit('pointerdown', { button: 0, pointerId: 7, isPrimary: true });
  assert.equal(t.rootClasses.has('is-resizing-deck'), true);
  assert.equal(t.captured.has(7), true);
  assert.equal(t.rootStyle['--deck-w'], undefined, 'clicking alone does not freeze the default width');

  t.handle.emit('pointermove', { pointerId: 7, clientX: 20 + 411 });
  assert.equal(t.rootStyle['--deck-w'], '411px');
  assert.equal(t.attrs['aria-valuenow'], '411');
  assert.equal(t.store.has('tint.deck.width'), false, 'saved when the drag ends');

  t.handle.emit('pointermove', { pointerId: 8, clientX: 20 + 300 });
  assert.equal(t.rootStyle['--deck-w'], '411px', 'other pointers are ignored');

  t.handle.emit('pointermove', { pointerId: 7, clientX: 20 + 9999 });
  assert.equal(t.rootStyle['--deck-w'], '480px');
  t.handle.emit('pointermove', { pointerId: 7, clientX: 20 - 9999 });
  assert.equal(t.rootStyle['--deck-w'], '240px');

  t.handle.emit('pointerup', { pointerId: 7 });
  assert.equal(t.rootClasses.has('is-resizing-deck'), false);
  assert.equal(t.captured.has(7), false);
  assert.equal(t.store.get('tint.deck.width'), '240');
  assert.equal(t.handle.listeners.get('pointermove')?.size, 0);
});

test('right-click, non-primary pointers and clicks without movement leave the width alone', () => {
  const t = setup({ deckDefault: 300 });
  t.handle.emit('pointerdown', { button: 2, pointerId: 1, isPrimary: true });
  assert.equal(t.rootClasses.has('is-resizing-deck'), false);

  t.handle.emit('pointerdown', { button: 0, pointerId: 1, isPrimary: false });
  assert.equal(t.rootClasses.has('is-resizing-deck'), false);

  t.handle.emit('pointerdown', { button: 0, pointerId: 2, isPrimary: true });
  t.handle.emit('pointerup', { pointerId: 2 });
  assert.equal(t.rootClasses.has('is-resizing-deck'), false);
  assert.equal(t.store.has('tint.deck.width'), false);
  assert.equal(t.rootStyle['--deck-w'], undefined);
  assert.equal(t.attrs['aria-valuenow'], '300');
});

test('double-click and Enter reset to the responsive default', () => {
  const t = setup({ saved: 400, deckDefault: 300 });
  assert.equal(t.rootStyle['--deck-w'], '400px');

  t.handle.emit('dblclick', {});
  assert.equal(t.rootStyle['--deck-w'], undefined);
  assert.equal(t.store.has('tint.deck.width'), false);
  assert.equal(t.attrs['aria-valuenow'], '300');

  t.handle.emit('keydown', { key: 'ArrowRight', preventDefault() {} });
  assert.equal(t.rootStyle['--deck-w'], '316px');
  t.handle.emit('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(t.rootStyle['--deck-w'], undefined);
  assert.equal(t.store.has('tint.deck.width'), false);
  assert.equal(t.attrs['aria-valuenow'], '300');
});

test('keyboard arrows, Home and End adjust and persist the width', () => {
  const t = setup({ saved: 300, deckDefault: 300 });
  let prevented = 0;
  const key = (k) => t.handle.emit('keydown', { key: k, preventDefault() { prevented++; } });

  key('ArrowLeft');
  assert.equal(t.rootStyle['--deck-w'], '284px');
  assert.equal(t.store.get('tint.deck.width'), '284');

  for (let i = 0; i < 10; i++) key('ArrowLeft');
  assert.equal(t.rootStyle['--deck-w'], '240px');
  assert.equal(t.store.get('tint.deck.width'), '240');

  key('Home');
  assert.equal(t.rootStyle['--deck-w'], '240px');
  key('End');
  assert.equal(t.rootStyle['--deck-w'], '480px');
  assert.equal(t.store.get('tint.deck.width'), '480');
  assert.equal(prevented, 13);

  key('a');
  assert.equal(prevented, 13);
  assert.equal(t.rootStyle['--deck-w'], '480px');
});

test('ResizeObserver keeps aria-valuenow in sync with the default width', () => {
  const t = setup({ deckDefault: 320 });
  assert.equal(t.attrs['aria-valuenow'], '320');
  t.setDeckDefault(356);
  assert.equal(t.attrs['aria-valuenow'], '356');
});
