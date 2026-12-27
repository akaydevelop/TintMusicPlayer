// Settings kept by the host (music folders, Apple Music details, appearance).

import { get, post } from './api.js';

export const prefs = {
  folders: [],
  keepDark: false,
  coverBackdrop: false,
  handleLinks: false,
  handleAppLinks: false,
  apple: { enabled: true, teamId: '', keyId: '', hasKey: false, hasToken: false, useWeb: false },
  discord: { enabled: false, appId: '' },
  youtube: false,
  youtubePlayer: 'page', // page | ytdlp
  spotify: { enabled: false, clientId: '', signedIn: false },
  security: { store: '', warning: null },
  pauseFadeMs: 150,  // how long playing and pausing fade in and out
  shortSkip: true,
  crossfadeMs: 800,  // how long a skipped song fades into the next
  cacheKeepDays: 30, // page copies unused this long are forgotten (0 = never)
  mainService: '',   // apple | youtube | spotify | pc: where songs from elsewhere are looked for first
  welcomed: true,    // false until the first-run welcome is answered
};

const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

function take(next) {
  Object.assign(prefs, next);
  listeners.forEach((fn) => fn());
}

export async function load() {
  take(await get('/api/settings'));
}

export async function save(changes) {
  take(await post('/api/settings', changes));
}
