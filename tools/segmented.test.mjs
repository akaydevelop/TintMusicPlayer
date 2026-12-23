import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../wwwroot/js/views.js', import.meta.url), 'utf8');
const start = src.indexOf('const segMemory = new Map();');
const end = src.indexOf('function emptyState(', start);
const snippet = src.slice(start, end);

function makeEl(tag, attrs = {}, ...kids) {
  const classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
  const listeners = new Map();
  const children = kids.flat().filter(Boolean);
  const el = {
    tag, attrs: { ...attrs }, children, isConnected: false, offsetLeft: 0, offsetWidth: 0,
    style: { width: '', translate: '' },
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    emit: (ev) => listeners.get(ev)?.(),
    getBoundingClientRect: () => {
      const m = /(-?\d+(?:\.\d+)?)px/.exec(el.style.translate || '');
      const left = m ? Number(m[1]) : el.offsetLeft;
      const width = el.style.width ? parseFloat(el.style.width) : el.offsetWidth;
      return { left, width };
    },
    querySelector: (sel) => {
      if (sel === "button[aria-pressed='true']") {
        return children.find((c) => c.tag === 'button' && c.attrs['aria-pressed'] === 'true') || null;
      }
      return null;
    },
  };
  return el;
}

function harness({ reduced = false } = {}) {
  const rafs = [];
  const micros = [];
  const observers = [];
  const api = runInNewContext(snippet + '\n({ segmented, segMemory })', {
    h: makeEl,
    matchMedia: () => ({ matches: reduced }),
    queueMicrotask: (fn) => micros.push(fn),
    requestAnimationFrame: (fn) => rafs.push(fn),
    setTimeout, clearTimeout,
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
    Date,
    Math,
  });
  const layout = (wrap, activeIdx, positions = [3, 39, 75, 111], width = 34) => {
    wrap.isConnected = true;
    wrap.offsetWidth = 148;
    const btns = wrap.children.filter((c) => c.tag === 'button');
    btns.forEach((b, i) => { b.offsetLeft = positions[i]; b.offsetWidth = width; });
    assert.ok(btns[activeIdx]);
  };
  const flushMicros = () => { while (micros.length) micros.shift()(); };
  const flushRaf = () => { const cur = rafs.splice(0); cur.forEach((fn) => fn()); };
  return { ...api, layout, flushMicros, flushRaf, observers };
}

const OPTS = [['all', 'All', 'grid'], ['local', 'PC', 'pc'], ['youtube', 'YT', 'youtubeMono'], ['spotify', 'SP', 'spotifyMono']];

test('ResizeObserver echo does not cancel the pill slide animation', () => {
  const t = harness();
  const first = t.segmented('Show playlists from', OPTS, 'youtube', () => {}, { iconsOnly: true });
  t.layout(first, 2);
  t.flushMicros();
  t.flushRaf();
  const pill1 = first.children[0];
  assert.equal(pill1.style.translate, '75px 0');
  assert.equal(pill1.classList.contains('is-on'), true);

  // Click Spotify (index 3)
  const spBtn = first.children.filter((c) => c.tag === 'button')[3];
  spBtn.attrs.onclick();

  // Redraw creates a fresh segmented control positioned on Spotify
  const second = t.segmented('Show playlists from', OPTS, 'spotify', () => {}, { iconsOnly: true });
  const pill2 = second.children[0];
  // Immediately starts at previous YouTube position (no frame-0 flash on Spotify)
  assert.equal(pill2.style.translate, '75px 0');
  assert.equal(pill2.classList.contains('is-on'), true);
  assert.equal(pill2.classList.contains('no-slide'), true);

  t.layout(second, 3);
  t.flushMicros();

  // ResizeObserver fires before the next paint frame — must NOT snap to 111px with no-slide!
  t.observers[1].cb();
  assert.equal(pill2.style.translate, '75px 0');
  assert.equal(pill2.classList.contains('no-slide'), true);

  // Next animation frame removes no-slide and starts the glide to 111px
  t.flushRaf();
  assert.equal(pill2.classList.contains('no-slide'), false);
  assert.equal(pill2.style.translate, '111px 0');
  assert.equal(second.children.filter((c) => c.tag === 'button')[3].classList.contains('is-picked'), true);

  // Another ResizeObserver echo mid-slide still does NOT snap it
  t.observers[1].cb();
  assert.equal(pill2.classList.contains('no-slide'), false);
});

test('unrelated redraw does not animate or flash is-picked', () => {
  const t = harness();
  const wrap = t.segmented('Show playlists from', OPTS, 'youtube', () => {}, { iconsOnly: true });
  t.layout(wrap, 2);
  t.flushMicros();
  t.flushRaf();
  const pill = wrap.children[0];
  assert.equal(pill.style.translate, '75px 0');
  assert.equal(wrap.children.filter((c) => c.tag === 'button')[2].classList.contains('is-picked'), false);
});

test('prefers-reduced-motion skips sliding and icon pop', () => {
  const t = harness({ reduced: true });
  const first = t.segmented('Show playlists from', OPTS, 'youtube', () => {}, { iconsOnly: true });
  t.layout(first, 2);
  t.flushMicros();
  t.flushRaf();
  first.children.filter((c) => c.tag === 'button')[3].attrs.onclick();

  const second = t.segmented('Show playlists from', OPTS, 'spotify', () => {}, { iconsOnly: true });
  t.layout(second, 3);
  t.flushMicros();
  const pill2 = second.children[0];
  assert.equal(pill2.style.translate, '111px 0');
  assert.equal(second.children.filter((c) => c.tag === 'button')[3].classList.contains('is-picked'), false);
});

test('mid-slide re-click starts the next glide from the rendered pill position', () => {
  const t = harness();
  const first = t.segmented('Show playlists from', OPTS, 'all', () => {}, { iconsOnly: true });
  t.layout(first, 0);
  t.flushMicros();
  t.flushRaf();
  first.children.filter((c) => c.tag === 'button')[3].attrs.onclick();

  const second = t.segmented('Show playlists from', OPTS, 'spotify', () => {}, { iconsOnly: true });
  t.layout(second, 3);
  t.flushMicros();
  t.flushRaf();
  const pill2 = second.children[0];
  // Simulate pill halfway between 3px and 111px when user clicks PC (index 1)
  pill2.style.translate = '52px 0';
  second.children.filter((c) => c.tag === 'button')[1].attrs.onclick();

  const third = t.segmented('Show playlists from', OPTS, 'local', () => {}, { iconsOnly: true });
  const pill3 = third.children[0];
  assert.equal(pill3.style.translate, '52px 0');
  t.layout(third, 1);
  t.flushMicros();
  t.flushRaf();
  assert.equal(pill3.style.translate, '39px 0');
  assert.equal(pill3.classList.contains('no-slide'), false);
});
