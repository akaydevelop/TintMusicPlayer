import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = (name) => readFileSync(new URL('../wwwroot/js/' + name + '.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export \{.*$/gm, '').replace(/^export /gm, '');
const noop = () => {};

// ---- tiny DOM stub for h, VirtualList and VirtualGrid --------------------------------------------

class FakeEl {
  constructor(tag, connected = false) {
    this.tagName = tag;
    this.children = [];
    this.texts = [];
    this.parentNode = null;
    this.isConnected = connected;
    this.style = { setProperty(k, v) { this[k] = v; } };
    this.dataset = {};
    this.classList = { add: noop, remove: noop, toggle: noop, contains: () => false };
    this._attrs = {};
    this._top = 0;
    this._htmlSets = 0;
    if (tag === 'template') this.content = new FakeEl('fragment', false);
    else this._contentHtml = null;
  }
  set innerHTML(v) {
    this._html = v;
    this._htmlSets++;
    if (this.tagName === 'template') this.content._templateHtml = v;
  }
  get innerHTML() { return this._html || ''; }
  setAttribute(k, v) { this._attrs[k] = v; }
  addEventListener(ev, fn) { (this._listeners ||= {})[ev] = fn; }
  emit(ev) { this._listeners?.[ev]?.(); }
  append(...kids) {
    for (const k of kids) {
      if (k instanceof FakeEl) {
        if (k.parentNode) k.parentNode.removeChild(k);
        k.parentNode = this;
        k.isConnected = this.isConnected;
        this.children.push(k);
      } else this.texts.push(k);
    }
  }
  replaceChildren(...kids) {
    for (const c of this.children) { c.parentNode = null; c.isConnected = false; }
    this.children = [];
    this.texts = [];
    this.append(...kids);
  }
  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
    node.parentNode = this;
    setConnected(node, this.isConnected);
    return node;
  }
  removeChild(node) {
    const i = this.children.indexOf(node);
    if (i >= 0) this.children.splice(i, 1);
    node.parentNode = null;
    node.isConnected = false;
    return node;
  }
  remove() { this.parentNode?.removeChild(this); }
  cloneNode() {
    const copy = new FakeEl(this.tagName, false);
    copy._html = this._html;
    copy._htmlSets = this._htmlSets;
    copy.children = this.children.map((c) => c.cloneNode());
    return copy;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const arr = this.parentNode.children;
    const i = arr.indexOf(this);
    return i >= 0 && i + 1 < arr.length ? arr[i + 1] : null;
  }
  getBoundingClientRect() { return { top: this._top, height: this.offsetHeight || 0 }; }
}

function setConnected(node, on) {
  node.isConnected = on;
  for (const child of node.children) setConnected(child, on);
}

function uiHarness({ computedCalls = { count: 0 } } = {}) {
  const rafs = [];
  const templates = [];
  const docListeners = {};
  const document = {
    addEventListener: (ev, fn) => { docListeners[ev] = fn; },
    createElement: (tag) => {
      const el = new FakeEl(tag);
      if (tag === 'template') templates.push(el);
      return el;
    },
    getElementById: () => null,
  };
  const window = { addEventListener: noop, innerHeight: 800 };
  const api = runInNewContext(source('ui') + '\n({ h, fill, VirtualList, VirtualGrid })', {
    document, window, setTimeout, clearTimeout,
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    cancelAnimationFrame: noop,
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => {
      computedCalls.count++;
      return { getPropertyValue: () => '150', columnGap: '20px', rowGap: '26px' };
    },
  });
  const flushRaf = () => { const cur = rafs.splice(0); cur.forEach((fn) => fn(1)); };
  return { ...api, rafs, templates, flushRaf };
}

test('h avoids flat/Object.entries overhead, handles nested kids and clones fixed icon templates', () => {
  const t = uiHarness();
  const click = noop;
  const a = t.h('button', { class: 'btn', onclick: click, icon: 'heart' }, ['x', [null, false, 'y']]);
  const b = t.h('button', { icon: 'heart' });
  assert.deepEqual(a.texts, ['x', 'y']);
  assert.equal(a.children.length, 1);
  assert.notEqual(a.children[0], b.children[0], 'each button receives its own cloned SVG');
  assert.equal(t.templates.length, 1, 'non-mask icon template parsed only once');

  const m1 = t.h('span', { icon: 'appleMono' });
  const m2 = t.h('span', { icon: 'appleMono' });
  assert.notEqual(m1.innerHTML, m2.innerHTML, 'mask icons keep unique mask ids');
  const box = t.h('div', {}, [a, [b]]);
  assert.equal(box.children.length, 2);
});

test('VirtualList reuses stationary rows on scroll instead of rebuilding every visible row', () => {
  const t = uiHarness();
  const scroller = new FakeEl('div', true);
  scroller.clientHeight = 600;
  scroller._top = 0;
  scroller.scrollTop = 0;
  let renderCount = 0;
  const list = new t.VirtualList({
    scroller, rowHeight: 52, count: 1000,
    render: (i) => { renderCount++; const el = new FakeEl('div'); el.index = i; return el; },
  });
  scroller.append(list.el);
  t.flushRaf();
  const initialCount = renderCount;
  assert.ok(initialCount >= 18 && initialCount <= 25);
  const keptNode = list.inner.children[list.inner.children.length - 1]; // last visible row, index 17

  // Jump 20 rows down: the window slides, overlap is 4 rows, so only the new tail renders.
  scroller.scrollTop = 20 * 52;
  list.el._top = -scroller.scrollTop;
  scroller.emit('scroll');
  t.flushRaf();

  assert.ok(renderCount < initialCount + 22, `only entering rows rendered (rendered ${renderCount - initialCount})`);
  const indices = list.inner.children.map((n) => n.index);
  assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
  assert.ok(list.inner.children.includes(keptNode), 'a row that stayed on screen kept its exact DOM node');
});

test('VirtualGrid caches style metrics on scroll and reuses stationary cards', () => {
  const computedCalls = { count: 0 };
  const t = uiHarness({ computedCalls });
  const scroller = new FakeEl('div', true);
  scroller.clientHeight = 600;
  scroller._top = 0;
  scroller.scrollTop = 0;
  let renderCount = 0;
  const grid = new t.VirtualGrid({
    scroller, count: 600,
    render: (i) => { renderCount++; const el = new FakeEl('div'); el.index = i; el.offsetHeight = 200; return el; },
  });
  grid.el.clientWidth = 640; // 3 columns
  grid.el.style.gridAutoRows = '';
  scroller.append(grid.el);
  t.flushRaf();
  assert.equal(computedCalls.count, 1);
  const firstCard = grid.inner.children[0];

  // Scroll down slightly (less than one full pitch shift of the range start).
  scroller.scrollTop = 30;
  grid.el._top = -scroller.scrollTop;
  scroller.emit('scroll');
  t.flushRaf();
  assert.equal(computedCalls.count, 1, 'getComputedStyle is not called on every scroll frame');
  assert.ok(grid.inner.children.includes(firstCard), 'first card kept while its row stays visible');

  // Larger scroll only renders entering cards.
  const before = renderCount;
  scroller.scrollTop = 2260;
  grid.el._top = -scroller.scrollTop;
  scroller.emit('scroll');
  t.flushRaf();
  assert.ok(renderCount - before < 30, `only entering cells created (${renderCount - before})`);
  assert.equal(computedCalls.count, 1);
});

// ---- likes lookup index ----------------------------------------------------------------------------

test('likes.isLiked is indexed and merged is cached until data or main service changes', () => {
  let amList = [], ytList = [], spList = [], localList = [];
  const listeners = { apple: [], youtube: [], spotify: [] };
  const prefs = { mainService: 'spotify' };
  const service = (key, getList) => ({
    isSignedIn: () => true,
    onChange: (fn) => listeners[key].push(fn),
    get: () => ({ items: getList(), state: 'done' }),
  });
  const apple = service('apple', () => amList);
  apple.favoriteSongs = apple.get;
  const youtube = service('youtube', () => ytList);
  youtube.librarySongs = youtube.get;
  const spotify = service('spotify', () => spList);
  spotify.librarySongs = spotify.get;
  const collection = {
    liked: () => (localList.length ? { tracks: localList } : null),
    onChange: noop, removeTrack: noop, toggleLike: noop, LIKED_HREF: '#/liked',
  };
  const api = runInNewContext(source('likes') + '\n({ isLiked, merged, toggleLike })', {
    collection, apple, youtube, spotify, prefs,
  });

  amList = Array.from({ length: 3000 }, (_, i) => ({ id: 'a:' + i, appleId: String(1000 + i), title: `Track ${i} (feat. Someone)`, artist: 'Band, Extra' }));
  amList.push({ id: 'a:collision', appleId: '999999999', title: 'Collision Song', artist: 'Someone Else' });
  spList = [{ id: 's:cross', spotifyId: 'crossid', title: 'Track 10', artist: 'Band' }];
  for (let i = 0; i < 3000; i++) ytList.push({ id: 'y:' + i, youtubeId: 'yt' + i, title: 'Other ' + i, artist: 'Artist ' + i });

  // Native id, cross-service normalized songKey and negative lookups.
  assert.equal(api.isLiked({ id: 'a:42', appleId: '1042', source: 'apple', title: 'anything', artist: '' }), true);
  assert.equal(api.isLiked({ id: 's:x', source: 'spotify', title: 'Track 10', artist: 'Band' }), true);
  assert.equal(api.isLiked({ id: 's:none', source: 'spotify', title: 'Missing', artist: 'Nobody' }), false);
  // An id in one field must not match a different kind of id on another track.
  assert.equal(api.isLiked({ id: '999999999', source: 'spotify', title: 'Different Song', artist: 'Different Artist' }), false);

  // Repeated merged() calls don't return the cached array itself.
  const m1 = api.merged();
  const fullLen = m1.tracks.length;
  assert.ok(fullLen >= 10);
  m1.tracks.length = 0;
  assert.equal(api.merged().tracks.length, fullLen, 'mutating a returned list does not poison the cache');
  // Change source list and notify -> index and merge refresh.
  amList = amList.slice(0, 10);
  listeners.apple.forEach((fn) => fn());
  assert.equal(api.isLiked({ id: 'a:42', source: 'apple', title: 'Track 42', artist: 'Band, Extra' }), false);
  assert.equal(api.isLiked({ id: 'a:5', appleId: '1005', source: 'apple' }), true);
});

// ---- library shelf, page cache, deck time and lyrics index -------------------------------------------

test('libraryShelf appends without quadratic copies and never mutates a previously published array', async () => {
  const code = source('library-shelf').replace(/import \* as pagecache from '.*';\r?\n?/, '');
  const api = runInNewContext(code + '\nlibraryShelf', {
    pagecache: { keep: noop, read: async () => null, forget: noop },
  });
  const published = [];
  let pagesRead = 0;
  const shelf = api('test', 'songs', {
    signedIn: () => true,
    changed: noop,
    fetchAll: async (add) => {
      for (let page = 0; page < 500; page++) {
        const items = Array.from({ length: 100 }, (_, i) => ({ id: page * 100 + i }));
        pagesRead++;
        if (!add(items)) return;
        published.push(shelf.read().items);
      }
    },
  });
  shelf.read(); // starts open()
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(shelf.read().state, 'done');
  assert.equal(shelf.read().items.length, 20000, 'stops at LIBRARY_MAX');
  assert.equal(pagesRead, 200, 'stopped asking for pages once the cap was reached');
  assert.ok(published.length >= 10);
  assert.equal(published[0].length, 100, 'first published page array was not mutated by later pages');
});

test('pagecache bounds its in-memory LRU and throttles repeated touch calls', async () => {
  const code = source('pagecache').replace(/import \{.*?\} from '.*';\r?\n?/, '');
  let gets = 0;
  const touches = [];
  const api = runInNewContext(code + '\n({ read, keep, used })', {
    get: async () => { gets++; return { items: ['net'] }; },
    post: async (url) => { if (url.includes('touch')) touches.push(url); return {}; },
  });
  await api.read('page-a');
  assert.equal(gets, 1);
  for (let i = 0; i < 20; i++) await api.read('page-a');
  assert.equal(gets, 1, 'served from memory');
  assert.equal(touches.length, 0, 'no redundant touch requests on every revisit');

  for (let i = 0; i < 60; i++) api.keep('page-' + i, { items: [i] });
  await api.read('page-0'); // oldest evicted from the 50-entry memory cache
  assert.equal(gets, 2);
  api.used('page-a');
  api.used('page-a');
  assert.equal(touches.length, 2, 'explicit play usage still marks the page used');
});

test('deck time updates text nodes only when the displayed second changes', () => {
  const src = readFileSync(new URL('../wwwroot/js/deck.js', import.meta.url), 'utf8');
  const snippet = src.slice(src.indexOf('function drawTime('), src.indexOf('function glideVolume('));
  let nowSets = 0, leftSets = 0;
  const tNow = {}, tLeft = {};
  Object.defineProperty(tNow, 'textContent', { set() { nowSets++; } });
  Object.defineProperty(tLeft, 'textContent', { set() { leftSets++; } });
  const els = {
    seek: { value: 0, style: { setProperty: noop } },
    't-now': tNow, 't-left': tLeft,
  };
  const api = runInNewContext(snippet + '\n({ drawTime })', {
    els, scrubbing: false, player: { state: { duration: 200 } },
    shownSeekVal: -1, shownFill: '', shownNowText: '', shownLeftText: '',
    fmtTime: (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'),
  });
  api.drawTime(10.2);
  assert.equal(nowSets, 1);
  assert.equal(leftSets, 1);
  api.drawTime(10.4);
  api.drawTime(10.8);
  assert.equal(nowSets, 1);
  assert.equal(leftSets, 1);
  api.drawTime(11.2);
  assert.equal(nowSets, 2);
  assert.equal(leftSets, 2);
});

test('main boot only pre-opens the hidden YouTube page when a page song is already sounding', () => {
  const src = readFileSync(new URL('../wwwroot/js/main.js', import.meta.url), 'utf8');
  assert.ok(!src.includes("prefs.prefs.mainService === 'youtube' || player.current()?.source === 'youtube'"), 'mainService alone must not open the page at boot');
  assert.ok(src.includes("player.current()?.source === 'youtube' && (player.state.playing || player.state.loading)"), 'sounding page track still pre-warms at boot');
});

test('lyricLineAt finds the active line by binary search including boundaries', () => {
  const src = readFileSync(new URL('../wwwroot/js/views.js', import.meta.url), 'utf8');
  const snippet = src.slice(src.indexOf('function lyricLineAt('), src.indexOf('function lyricsView('));
  const lyricLineAt = runInNewContext(snippet + '\nlyricLineAt', {});
  const lines = [{ time: 2, text: 'a' }, { time: 5, text: 'b' }, { time: 10, text: 'c' }];
  assert.equal(lyricLineAt(lines, 0), -1);
  assert.equal(lyricLineAt(lines, 2), 0);
  assert.equal(lyricLineAt(lines, 4.9), 0);
  assert.equal(lyricLineAt(lines, 5), 1);
  assert.equal(lyricLineAt(lines, 99), 2);
});
