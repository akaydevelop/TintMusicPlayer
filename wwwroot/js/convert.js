import { h, fill, copyText, plural, select, cover, fmtTime, closeMenu } from './ui.js';
import { matchPlaylist, transfer, markDuplicates } from './transfer.js';
import * as spotify from './spotify.js';
import * as youtube from './youtube.js';
import * as apple from './apple.js';
import * as collection from './collection.js';

const services = { spotify, youtube, apple };
const names = { spotify: 'Spotify', youtube: 'YouTube Music', apple: 'Apple Music' };
const song = t => [t.title, t.artist].filter(Boolean).join(' — ');
const button = (text, onclick, primary = false) => h('button', { class: primary ? 'btn primary' : 'btn', onclick }, text);

export function convertPlaylist(title, tracks, source) {
  let writing = false;
  const selections = new Map();
  const close = () => dialog.close();
  const body = h('div', { class: 'convert-body' });
  const actions = h('div', { class: 'convert-actions' });
  const status = h('p', { role: 'status' });
  const dialog = h('dialog', { class: 'convert', 'aria-label': 'Convert playlist',
    onkeydown: e => e.stopPropagation(), oncancel: e => {
      if (writing || backFromSearch) e.preventDefault();
      backFromSearch?.();
    },
    onclose: () => { closeMenu(); dialog.remove(); } },
    h('h2', {}, 'Convert playlist'), status, body, actions);
  document.body.append(dialog);
  const name = h('input', { value: title.slice(0, 80), maxLength: 80, 'aria-label': 'New playlist name' });
  const destinations = Object.keys(services).filter(k => k !== source);
  const available = destinations.find(k => services[k].isSignedIn());
  let destination = available, backFromSearch = null;
  const target = select('Destination', destinations.map(k => {
    const disabled = !services[k].isSignedIn();
    return [k, names[k] + (disabled ? ' · Sign in first' : ''), disabled];
  }), available, k => { destination = k; });
  function choose() {
    status.textContent = available ? plural(tracks.length, 'song') + '. Your original playlist stays unchanged.' : 'Connect another music service in Settings first.';
    fill(body, available && h('div', { class: 'convert-field' }, 'Destination', target), h('label', {}, 'New playlist name', name));
    fill(actions, button('Cancel', close), available && button('Find matches', preview, true));
  }
  async function preview() {
    const clean = name.value.trim();
    if (!clean) { name.focus(); return; }
    const dest = destination, service = services[dest];
    if (!service?.isSignedIn()) return;
    const meter = h('progress', { max: tracks.length, value: 0 });
    const update = n => { meter.value = n; status.textContent = 'Searching ' + names[dest] + ' · ' + n + ' of ' + tracks.length; };
    update(0);
    fill(body, meter);
    fill(actions, button('Cancel', close));
    const rows = await matchPlaylist(tracks, dest, track => service.findSong(track, { strict: true }), update, () => !dialog.open);
    if (!rows) return;
    const manual = selections.get(dest) || new Map();
    selections.set(dest, manual);
    for (const [index, match] of manual) Object.assign(rows[index], { match, reason: '', manual: true });
    let matches, scroll = 0;
    function review(index) {
      backFromSearch = null;
      markDuplicates(rows, dest);
      const skipped = rows.filter(r => r.reason);
      matches = rows.filter(r => !r.reason).map(r => r.match);
      const list = h('ol', {}, rows.map((r, i) => h('li', {},
        h('div', { class: 'convert-row' },
          h('div', {}, song(r.original), h('small', { class: r.reason ? 'skip' : '' },
            r.reason || (r.manual ? 'Selected · ' : '') + song(r.match))),
          h('button', { class: 'text-btn', 'aria-label': 'Find a match for ' + song(r.original),
            onclick: () => { scroll = list.scrollTop; search(i); } }, r.reason ? 'Find song' : 'Change')))));
      status.textContent = names[dest] + ' · ' + matches.length + ' matched · ' + skipped.length + ' skipped';
      fill(body, h('strong', {}, clean), list, skipped.length > 0 && button('Copy skipped songs', () =>
        copyText(skipped.map(r => song(r.original) + ' (' + r.reason + ')').join('\n'), 'Skipped songs copied')));
      fill(actions, button('Back', choose), button('Close', close),
        matches.length > 0 && button('Save in Tint only', () => save(true)),
        matches.length > 0 && button('Create on ' + names[dest], () => save(false), true));
      list.scrollTop = scroll;
      list.children[index]?.querySelector('button')?.focus({ preventScroll: true });
    }

    function search(index) {
      const row = rows[index];
      const back = () => review(index);
      backFromSearch = back;
      let revision = 0;
      const input = h('input', { value: [row.original.title, row.original.artist].filter(Boolean).join(' '),
        'aria-label': 'Search ' + names[dest], placeholder: 'Song or artist' });
      const results = h('div', { class: 'convert-results', 'aria-live': 'polite' });
      async function run() {
        const id = ++revision;
        const term = input.value.trim();
        if (!term) return fill(results, 'Enter a song or artist.');
        fill(results, 'Searching…');
        try {
          const { songs } = await service.search(term);
          if (id !== revision || !results.isConnected) return;
          const options = songs.filter(t => t[dest + 'Id'] && t.playable !== false);
          if (!options.length) return fill(results, 'No songs found. Try another title or artist.');
          fill(results, options.map(t => h('button', { class: 'convert-result', onclick: () => {
            manual.set(index, t);
            Object.assign(row, { match: t, reason: '', manual: true });
            back();
          } }, cover(t.art, 48), h('span', {}, t.title, h('small', {}, [t.artist, t.album].filter(Boolean).join(' · '))),
          h('small', {}, t.duration ? fmtTime(t.duration) : ''))));
        } catch {
          if (id === revision && results.isConnected) fill(results, 'Search failed. Try again.');
        }
      }
      status.textContent = 'Find on ' + names[dest] + ' · ' + song(row.original);
      fill(body, h('form', { class: 'convert-row', onsubmit: e => { e.preventDefault(); run(); } },
        input, h('button', { class: 'btn primary', type: 'submit' }, 'Search')), results);
      fill(actions, button('Back', back));
      input.focus();
      input.select();
      run();
    }
    review();
    async function save(local) {
      if (writing) return;
      writing = true;
      fill(actions);
      fill(body);
      status.textContent = 'Creating playlist…';
      try {
        const result = local ? { card: collection.createPlaylist(clean, matches) }
          : await transfer(service, clean, matches, n => { status.textContent = 'Added ' + n + ' of ' + matches.length; });
        const { card, missing, error, sent } = result;
        if (!card) throw new Error('Could not create the playlist.');
        status.textContent = error ? 'Playlist created. ' + sent + ' songs submitted. Check the playlist before retrying. ' + error
          : missing?.length ? 'Playlist created. These songs could not be verified yet.'
          : 'Created “' + clean + '” with ' + plural(matches.length, 'song') + ' in ' + (local ? 'Tint' : names[dest]) + '.';
        if (missing?.length) fill(body, h('ol', {}, missing.map(t => h('li', {}, song(t)))));
        fill(actions, button('Close', close), button('Open playlist', () => { close(); location.hash = card.href; }, true));
      } catch (e) {
        status.textContent = e.message + ' Check your library before retrying.';
        fill(actions, button('Close', close));
      } finally { writing = false; }
    }
  }
  choose();
  dialog.showModal();
}
