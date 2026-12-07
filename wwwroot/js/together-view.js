// The Music Together page: start or join a session, see who is listening, and how this PC is
// playing the song (the same one, a file here, or the same recording on another service).

import * as together from './together.js';
import * as player from './player.js';
import { codeIn, showCode, linkFor } from './relay.js';
import { h, fill, cover, copyText, toast } from './ui.js';

const SERVICE_ICONS = { apple: 'appleMono', youtube: 'youtubeMono', spotify: 'spotifyMono', pc: 'pc' };

const button = (text, onclick, kind = '') => h('button', { class: 'btn ' + kind, type: 'button', onclick }, text);

const row = (title, desc, control, { stack = false } = {}) => h('div', { class: 'set-row' + (stack ? ' is-stack' : '') },
  h('div', { class: 'set-lbl' }, h('b', {}, title), desc && (typeof desc === 'string' ? h('span', {}, desc) : desc)),
  control && h('div', { class: 'set-ctl' }, control));

const section = (title, glyph, ...content) => h('section', { class: 'set-sec' },
  h('h2', { class: 'set-sec-head' }, glyph && h('span', { class: 'set-sec-icon', icon: glyph }), h('span', {}, title)),
  h('div', { class: 'set-card' }, ...content));

function serviceMarks(list) {
  return h('span', { class: 'tg-services' }, (list || []).map((s) => h('span', {
    class: 'tg-service', icon: SERVICE_ICONS[s], role: 'img', 'aria-label': together.SERVICE_NAMES[s], title: together.SERVICE_NAMES[s],
  })));
}

function relayLine() {
  const n = together.session.relays;
  return h('span', { class: 'tg-relays' + (n ? ' is-on' : '') }, n ? `Connected through ${n} relay${n === 1 ? '' : 's'}` : 'Connecting…');
}

export function togetherView({ params } = {}) {
  const el = h('section', { class: 'page together' });
  let typed = params?.[0] ? showCode(codeIn(params[0]) || '') : '';
  let busy = false;

  const nameField = () => h('label', { class: 'field tg-field' },
    h('span', { class: 'field-label' }, 'Your name'),
    h('input', {
      type: 'text', maxLength: 40, value: together.myName(), placeholder: 'How the others see you',
      autocomplete: 'off', spellcheck: false,
      onchange: (e) => together.setMyName(e.target.value.trim()),
    }));

  async function start() {
    if (busy) return;
    busy = true;
    try { await together.host(); } catch (e) { toast(e?.message || "Music Together couldn't start."); }
    busy = false;
    draw();
  }

  async function joinTyped() {
    const code = codeIn(typed);
    if (!code) { toast('That doesn\'t look like a Music Together code. It is five groups of five letters and numbers.', { ms: 5000 }); return; }
    if (busy) return;
    busy = true;
    try { await together.join(code); } catch (e) { toast(e?.message || "Couldn't join."); }
    busy = false;
    draw();
  }

  function idle() {
    const codeBox = h('input', {
      type: 'text', value: typed, placeholder: 'xxxxx-xxxxx-xxxxx-xxxxx-xxxxx', autocomplete: 'off', spellcheck: false,
      'aria-label': 'Invite code',
      oninput: (e) => { typed = e.target.value; },
      onkeydown: (e) => { if (e.key === 'Enter') joinTyped(); },
    });
    if (typed) queueMicrotask(() => codeBox.focus());
    return [
      section('You', 'user', h('div', { class: 'set-row is-stack' }, nameField())),
      section('Listen together', 'users',
        row('Start a session', 'You choose the music. Friends join with a code and can add songs to your queue.',
          button('Start', start, 'primary')),
        row('Join a session', 'Paste the code or the whole message a friend sent you.',
          h('div', { class: 'tg-join' }, h('label', { class: 'field tg-field' }, codeBox), button('Join', joinTyped, typed ? 'primary' : '')),
          { stack: true })),
      section('How it works', 'note',
        row('Everyone plays it their own way', 'Each person hears the song through what they have: the same song on the same service, a file on their PC, or the same recording on another service (found by its ISRC, or by title, artist and length). When none of those has it, that person sits the song out.'),
        row('Private', 'Messages go through public Nostr relays, locked with a key only the code holds. The relays can\'t read them, and nothing is kept.')),
    ];
  }

  function people(list) {
    if (!list.length) return h('p', { class: 'quiet tg-empty' }, 'No one has joined yet. Send them the invite.');
    return h('ul', { class: 'tg-people' }, list.map((p) => h('li', {},
      h('span', { class: 'tg-avatar', 'aria-hidden': 'true' }, (p.name || '?').trim().charAt(0).toUpperCase()),
      h('span', { class: 'tg-name' }, p.name, p.host && h('span', { class: 'tg-badge' }, 'Host')),
      serviceMarks(p.services))));
  }

  function hosting() {
    const { code } = together.session;
    // One line, so it survives being pasted into a single-line box (which drops line breaks).
    const invite = `Listen with me on Tint! Open ${linkFor(code)} or paste the code ${showCode(code)} into Tint's search box.`;
    return [
      section('You are hosting', 'users',
        h('div', { class: 'set-row is-stack' },
          h('div', { class: 'set-row-head' },
            h('div', { class: 'set-lbl' }, h('b', {}, 'Invite code'), relayLine()),
            h('div', { class: 'set-inline-actions' },
              button('Copy invite', () => copyText(invite, 'Invite copied. Send it to whoever you want to listen with.'), 'primary'),
              button('Copy code', () => copyText(showCode(code), 'Code copied')))),
          h('p', { class: 'tg-code', 'aria-label': 'Invite code' }, showCode(code))),
        row('End session', 'Everyone stops following. Your music carries on.', button('End', () => together.leave()))),
      section(`Listening (${together.session.people.length})`, 'user', h('div', { class: 'set-row is-stack' }, people(together.session.people))),
    ];
  }

  function following() {
    const s = together.session;
    const now = s.now;
    // The host's cover can't always travel (a file on their PC); the copy playing here has its own.
    const playingHere = s.via && s.via.via !== 'none' ? player.current() : null;
    const failed = playingHere && player.state.error;
    return [
      section(`Listening with ${s.hostName}`, 'users',
        now ? h('div', { class: 'set-row tg-now' },
          cover(playingHere?.art || now.art, 56),
          h('div', { class: 'set-lbl' },
            h('b', {}, now.title),
            h('span', {}, now.artist),
            h('span', { class: 'tg-via' + (s.via?.via === 'none' || failed ? ' is-missing' : '') }, together.viaText()),
            // Found, but the service wouldn't play it (an account without Premium, say): say why.
            failed && h('span', { class: 'tg-via is-missing' }, player.state.error)))
          : row('Nothing playing yet', `When ${s.hostName} plays something, it plays here too.`),
        s.detached && row('Paused here', 'Press play to catch up with the others.'),
        s.hostQuiet && row(`Waiting for ${s.hostName}`, 'Their Tint hasn\'t been heard from for a little while. It may be reconnecting.'),
        row('Add songs', `Play, Play next and Add to queue anywhere in Tint send songs to ${s.hostName}'s queue.`),
        row('Leave', relayLine(), button('Leave', () => together.leave()))),
      section('In this session', 'user', h('div', { class: 'set-row is-stack' }, people(s.people))),
    ];
  }

  function joining() {
    return [section('Joining…', 'users',
      row('Looking for the host', 'This takes a few seconds.', button('Cancel', () => together.leave({ quiet: true }))))];
  }

  function draw() {
    const role = together.session.role;
    // Typing in a field mustn't be interrupted by a redraw.
    if (!role && el.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && el.childElementCount) return;
    fill(el,
      h('header', { class: 'page-head' },
        h('div', { class: 'page-head-text' },
          h('h1', {}, 'Music Together'),
          h('p', { class: 'quiet' }, 'Listen at the same moment as friends on other PCs, each through the services they have.'))),
      h('div', { class: 'set-main' },
        role === 'host' ? hosting() : role === 'guest' ? following() : role === 'joining' ? joining() : idle()));
  }

  const off = together.onChange(draw);
  // A song that fails to play here is told on the page as well.
  let shownError = null;
  const offPlayer = player.on((kind) => {
    if (kind !== 'state' || together.session.role !== 'guest' || player.state.error === shownError) return;
    shownError = player.state.error;
    draw();
  });
  draw();
  return { el, destroy: () => { off(); offPlayer(); } };
}
