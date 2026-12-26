import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../wwwroot/js/ui.js', import.meta.url), 'utf8');
const start = src.indexOf('// ---- toast');
const end = src.indexOf('// ---- sharing', start);
const snippet = src.slice(start, end).replace(/^export /gm, '');

const LINE_H = 45;
const TWO_LINES = 63;

function harness({ lineAt = 30 } = {}) {
  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const stack = {
    children: [],
    style: {},
    offsetWidth: 100,
    append(...kids) {
      for (const kid of kids) {
        const at = this.children.indexOf(kid);
        if (at >= 0) this.children.splice(at, 1);
        this.children.push(kid);
      }
    },
    getBoundingClientRect() {
      const h = this.style.height;
      if (h && h !== 'auto') return { height: parseFloat(h) };
      if (!this.children.length) return { height: 0 };
      const tallest = Math.max(...this.children.map((el) => (el.text.length > lineAt ? TWO_LINES : LINE_H)));
      return { height: 20 + tallest };
    },
  };
  function h(tag, props, ...kids) {
    const classes = new Set((props?.class || '').split(/\s+/).filter(Boolean));
    const el = {
      tag,
      className: props?.class || '',
      props: props || {},
      children: kids,
      dataset: {},
      style: {},
      offsetWidth: 50,
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
      },
      remove() {
        const at = stack.children.indexOf(el);
        if (at >= 0) stack.children.splice(at, 1);
      },
    };
    if (classes.has('toast-text')) el.text = kids[0];
    if (classes.has('toast')) {
      el.text = kids.find((k) => k.className === 'toast-text')?.text;
      el.icon = kids.find((k) => k.className === 'toast-icon')?.props.icon;
    }
    return el;
  }
  const listeners = {};
  const window = { addEventListener: (name, fn) => { listeners[name] = fn; } };
  const document = { fonts: { ready: { then: () => ({ catch: () => {} }) } } };
  const api = runInNewContext(snippet + '\n({ toast })', {
    $: (id) => (id === 'toast-stack' ? stack : null),
    h, window, document, WeakMap,
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
  });
  const advance = (ms) => {
    const until = now + ms;
    for (;;) {
      let next = null;
      for (const [id, timer] of timers) {
        if (timer.at <= until && (!next || timer.at < next.timer.at)) next = { id, timer };
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.timer.at;
      next.timer.fn();
    }
    now = until;
  };
  return { ...api, stack, advance, listeners };
}

const texts = (stack) => stack.children.map((el) => el.text);
const leaving = (el) => el.classList.contains('is-leaving');

test('toasts use the given icon and default to info', () => {
  const t = harness();
  t.toast('Saved', { icon: 'check' });
  t.toast('Hmm');
  assert.equal(t.stack.children[0].icon, 'check');
  assert.equal(t.stack.children[1].icon, 'info');
});

test('repeating the same toast keeps it in place and restarts its timer', () => {
  const t = harness();
  t.toast('Copied', { ms: 1000, icon: 'check' });
  t.toast('Other', { ms: 5000, icon: 'info' });
  t.advance(800);
  t.toast('Copied', { ms: 1000, icon: 'check' });
  assert.equal(t.stack.children.length, 2, 'the duplicate does not add a second toast');
  assert.deepEqual(texts(t.stack), ['Copied', 'Other'], 'the duplicate does not jump to the front');
  assert.equal(t.stack.children[1].dataset.stack, '0');
  t.advance(800);
  assert.equal(leaving(t.stack.children[0]), false, 'the timer restarted on the repeat');
  t.advance(200);
  assert.equal(leaving(t.stack.children[0]), true, 'it leaves one second after the repeat');
  t.advance(250);
  assert.deepEqual(texts(t.stack), ['Other']);
});

test('a repeated toast gives a small icon beat instead of replaying the fade', () => {
  const t = harness();
  t.toast('Copied', { ms: 1000 });
  const el = t.stack.children[0];
  assert.equal(el.classList.contains('is-bumped'), false);
  t.toast('Copied', { ms: 1000 });
  assert.equal(el.classList.contains('is-bumped'), true);
  assert.equal(t.stack.children.length, 1);
  t.advance(250);
});

test('at most three toasts stay, newest front, oldest fades out', () => {
  const t = harness();
  for (const text of ['A', 'B', 'C']) t.toast(text, { ms: 5000 });
  assert.deepEqual(t.stack.children.map((el) => el.dataset.stack), ['2', '1', '0']);
  t.toast('D', { ms: 5000 });
  assert.deepEqual(texts(t.stack), ['A', 'B', 'C', 'D'], 'the oldest is still fading during its 250ms exit');
  assert.equal(leaving(t.stack.children[0]), true);
  assert.equal(t.stack.children[1].dataset.stack, '2');
  assert.equal(t.stack.children[2].dataset.stack, '1');
  assert.equal(t.stack.children[3].dataset.stack, '0');
  t.advance(250);
  assert.deepEqual(texts(t.stack), ['B', 'C', 'D'], 'three active toasts remain');
  assert.deepEqual(t.stack.children.map((el) => el.dataset.stack), ['2', '1', '0']);
});

test('the stack height follows its tallest card and resets when empty', () => {
  const t = harness();
  assert.equal(t.stack.style.height, undefined);
  t.toast('Short', { ms: 5000 });
  assert.equal(t.stack.style.height, '65px');
  assert.equal(t.stack.style.transition, '');
  t.toast('A much longer message that wraps onto a second line', { ms: 1000 });
  assert.equal(t.stack.style.height, '83px', 'a 2-line toast grows the stack');
  t.advance(1000);
  assert.equal(leaving(t.stack.children[1]), true, 'the 2-line toast starts leaving');
  assert.equal(t.stack.style.height, '83px', 'the leaving card still holds the stack open');
  t.advance(250);
  assert.deepEqual(texts(t.stack), ['Short']);
  assert.equal(t.stack.style.height, '65px', 'the stack shrinks once the 2-line toast is removed');
  t.advance(3750);
  assert.equal(leaving(t.stack.children[0]), true);
  t.advance(250);
  assert.equal(t.stack.children.length, 0);
  assert.equal(t.stack.style.height, '0px');
});

test('a missing toast host is ignored', () => {
  const api = runInNewContext(snippet + '\n({ toast })', {
    $: () => null, h: () => { throw new Error('should not create a toast'); }, WeakMap,
    window: { addEventListener: () => {} }, document: {}, setTimeout, clearTimeout,
  });
  assert.doesNotThrow(() => api.toast('Nowhere'));
});
