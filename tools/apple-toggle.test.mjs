import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../wwwroot/js/apple.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export /gm, '');

function fixture({ enabled = true, authorized = true } = {}) {
  const prefs = { apple: { enabled, useWeb: true } };
  let tokenCalls = 0, pauses = 0, configures = 0, changes = 0;
  const music = {
    isAuthorized: authorized,
    restrictedEnabled: false,
    storefrontId: 'us',
    addEventListener() {},
    pause: async () => { pauses++; },
    authorize: async () => { music.isAuthorized = true; },
    unauthorize: async () => { music.isAuthorized = false; },
    api: { music: async () => ({ data: { data: [] } }) },
  };
  const api = runInNewContext(
    code + '\n({ isEnabled, instance, getStatus, getProblem, isAuthorized, isSignedIn, explicitAllowed, init, signIn, signOut, call, englishTitle, findEnglishTitles, onChange })',
    {
      prefs,
      window: { MusicKit: { PlaybackBitrate: { HIGH: 256 }, configure: async () => { configures++; return music; } } },
      document: { addEventListener() {}, createElement: () => ({}), head: { append() {} } },
      localStorage: { removeItem() {}, getItem: () => null, setItem() {} },
      get: async (url) => { if (url.startsWith('/api/apple-token')) { tokenCalls++; return { token: 'tok', source: 'web' }; } return {}; },
      bestMatch: () => null,
      sameName: () => false,
      libraryShelf: () => ({ read: () => ({ items: [] }), clear() {}, load() {} }),
      setTimeout, clearTimeout,
      console,
    },
  );
  api.onChange(() => changes++);
  return { prefs, music, api, stats: () => ({ tokenCalls, pauses, configures, changes }) };
}

test('booting with Apple Music turned off skips token fetch and MusicKit setup', async () => {
  const { api, stats } = fixture({ enabled: false });
  await api.init();
  assert.equal(api.isEnabled(), false);
  assert.equal(api.instance(), null);
  assert.equal(api.isSignedIn(), false);
  assert.equal(api.getStatus(), 'off');
  assert.equal(stats().tokenCalls, 0);
  assert.equal(stats().configures, 0);
  await assert.rejects(api.call('/v1/storefronts/us'), /turned off in Settings/);
  await assert.rejects(api.signIn(), /turned off in Settings/);
});

test('toggling Apple Music off pauses playback, preserves sign-in, and toggling back on reuses MusicKit', async () => {
  const { prefs, api, stats } = fixture({ enabled: true, authorized: true });
  await api.init();
  assert.equal(api.getStatus(), 'ready');
  assert.equal(api.isSignedIn(), true);
  assert.equal(api.explicitAllowed(), true);
  assert.equal(stats().tokenCalls, 1);
  assert.equal(stats().configures, 1);

  prefs.apple.enabled = false;
  await api.init({ reuse: true });
  assert.equal(api.instance(), null);
  assert.equal(api.isSignedIn(), false);
  assert.equal(api.isAuthorized(), true);
  assert.equal(api.getStatus(), 'off');
  assert.equal(api.explicitAllowed(), false);
  assert.equal(stats().pauses, 1);
  assert.equal(await api.englishTitle({ source: 'apple', appleId: '123', title: '夜に駆ける' }), null);
  assert.equal(await api.findEnglishTitles([{ source: 'apple', appleId: '123', title: '夜に駆ける' }]), false);

  prefs.apple.enabled = true;
  await api.init({ reuse: true });
  assert.equal(api.getStatus(), 'ready');
  assert.equal(api.isSignedIn(), true);
  assert.ok(api.instance());
  assert.equal(stats().tokenCalls, 1);
  assert.equal(stats().configures, 1);
});

test('signOut still works while Apple Music is turned off', async () => {
  const { prefs, api } = fixture({ enabled: true, authorized: true });
  await api.init();
  prefs.apple.enabled = false;
  await api.init({ reuse: true });
  assert.equal(api.isAuthorized(), true);
  await api.signOut();
  assert.equal(api.isAuthorized(), false);
  assert.equal(api.isSignedIn(), false);
});

test('default prefs treat missing apple.enabled as enabled', () => {
  const { prefs, api } = fixture();
  delete prefs.apple.enabled;
  assert.equal(api.isEnabled(), true);
});
