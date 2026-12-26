import * as likes from './likes.js';
import * as collection from './collection.js';
// The Music Together page: start or join a session, see who is listening, and how this PC is
// playing the song (the same one, a file here, or the same recording on another service).

import * as together from './together.js';
import * as player from './player.js';
import { codeIn, showCode, linkFor } from './relay.js';
import { h, fill, cover, copyText, toast, face } from './ui.js';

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
    try { await together.host(); } catch (e) { toast(e?.message || "Music Together couldn't start.", { icon: 'alert' }); }
    busy = false;
    draw();
  }

  async function joinTyped() {
    const code = codeIn(typed);
    if (!code) { toast('That doesn\'t look like a Music Together code. It is five groups of five letters and numbers.', { ms: 5000, icon: 'alert' }); return; }
    if (busy) return;
    busy = true;
    try { await together.join(code); } catch (e) { toast(e?.message || "Couldn't join.", { icon: 'alert' }); }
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
        row('Start a Jam', 'Friends join with a code. Everyone adds songs, and they take turns in Up next.',
          button('Start', start, 'primary')),
        row('Join a Jam', 'Paste the code or the whole message a friend sent you.',
          h('div', { class: 'tg-join' }, h('label', { class: 'field tg-field' }, codeBox), button('Join', joinTyped, typed ? 'primary' : '')),
          { stack: true })),
      section('How it works', 'note',
        row('Everyone plays it their own way', 'Each person hears the song through what they have: the same song on the same service, a file on their PC, or the same recording on another service (found by its ISRC, or by title, artist and length). When none of those has it, that person sits the song out.'),
        row('Private', 'Messages go through public Nostr relays, locked with a key only the code holds. The relays can\'t read them, and nothing is kept.')),
    ];
  }

  // What was shown last time, so only what changed moves: whole cards when the role changes, a
  // person growing in or shrinking out of the list, a new song's cover and title.
  let shownRole;
  let shownPeople = new Map(); // id → person
  let shownSong = null;
  let leaving = []; // people who just left, drawn once more while they shrink away
  let leaveTimer = 0;
  let joinsMove = false; // false on the first draw of a role, when the whole card arrives anyway
  let freshSong = null;  // a new song, until the next frame: a second draw straight after keeps its entrance

  function people(list, { canMakeHost = false } = {}) {
    const all = [...list, ...leaving.filter((p) => !list.some((q) => q.id === p.id))];
    if (!all.length) return h('p', { class: 'quiet tg-empty' }, 'No one has joined yet. Send them the invite.');
    return h('ul', { class: 'tg-people' }, all.map((p) => h('li', {
      class: leaving.includes(p) ? 'tg-leave' : joinsMove && !shownPeople.has(p.id) ? 'tg-join' : null,
    },
      face(p, 'tg-avatar'),
      h('span', { class: 'tg-name' }, p.name, p.host && h('span', { class: 'tg-badge' }, 'Host')),
      serviceMarks(p.services),
      canMakeHost && !p.host && !leaving.includes(p) && button('Make host', () => together.transferHost(p.id)))));
  }

  // Whose turn it is in Up next (or that songs play in order), and how to change it.
  function turns() {
    const { jam, role } = together.session;
    const order = together.turnOrder();
    const how = role === 'host' ? 'Change it with the Music Together button at the top.' : null;
    if (!jam.turns) return section('In order', 'listStart', row('Songs play in the order they were added', how));
    return section('Taking turns', 'listStart', h('div', { class: 'set-row is-stack' },
      order.length
        ? h('div', { class: 'tg-turns' }, order.map((p, i) => h('span', { class: 'tg-turn' + (i === 0 ? ' is-up' : '') },
          face(p), h('span', {}, p.me ? 'You' : p.name), i === 0 && h('span', { class: 'tg-turn-next' }, 'next'))))
        : h('p', { class: 'quiet tg-empty' }, 'Up next is empty. Anyone can add songs.'),
      how && h('p', { class: 'quiet tg-empty' }, how)));
  }

  function matchSection() {
    const { people: matchPeople, canAddMore, maxPerPerson, shared, busy } = together.matchStatus();
    async function share() {
      try {
        await together.sharePicks(shared ? [] : likes.merged().tracks);
        toast('Picks sent to the Jam.', { icon: 'check' });
      } catch (e) { toast(e.message, { icon: 'alert' }); }
    }
    async function addMore() {
      try {
        const count = await together.sharePicks(likes.merged().tracks, { more: true });
        if (count) toast(`Added ${count} more liked songs to the Match.`, { icon: 'listPlus' });
      } catch (e) { toast(e.message, { icon: 'alert' }); }
    }
    async function save() {
      const mix = await together.makeMatch();
      if (!mix) return;
      if (!mix.tracks.length) return toast('No matching songs available on your services.', { icon: 'alert' });
      const list = collection.createPlaylist(mix.title, mix.tracks, { from: { kind: 'match' } });
      toast(`Saved ${mix.tracks.length} of ${mix.total} songs in Tint.`, { icon: 'check' });
      location.hash = list.href;
    }
    const label = matchPeople.length
      ? matchPeople.map((p) => `${p.name} (${p.count})`).join(' + ')
      : 'Waiting for picks';
    return section('Tint Match', 'users',
      row('Mix your liked songs',
        `Start with 10 random liked songs, then add 10 more anytime (up to ${maxPerPerson} each). Anyone in the Jam can save them.`,
        h('div', { class: 'set-inline-actions' },
          shared && canAddMore && button('+ Add 10 more', addMore),
          button(shared ? 'Resend picks' : 'Share picks', share))),
      row(label,
        busy ? 'Finding songs on your services…' : shared && matchPeople.length >= 2
          ? 'Shared artists come first, then songs alternate. Save a playlist on this PC.'
          : 'You and at least one other listener need to share picks. Both need Tint Match.',
        shared && matchPeople.length >= 2 && !busy && button('Save Match', save, 'primary')));
  }

  function hosting() {
    const { code } = together.session;
    const nextName = together.nextHostName();
    // One line, so it survives being pasted into a single-line box (which drops line breaks).
    const invite = `Listen with me on Tint! Open ${linkFor(code)} or paste the code ${showCode(code)} into Tint's search box.`;
    return [
      section('You are hosting a Jam', 'users',
        h('div', { class: 'set-row is-stack' },
          h('div', { class: 'set-row-head' },
            h('div', { class: 'set-lbl' }, h('b', {}, 'Invite code'), relayLine()),
            h('div', { class: 'set-inline-actions' },
              button('Copy invite', () => copyText(invite, 'Invite copied. Send it to whoever you want to listen with.'), 'primary'),
              button('Copy code', () => copyText(showCode(code), 'Code copied')))),
          h('p', { class: 'tg-code', 'aria-label': 'Invite code' }, showCode(code))),
        nextName
          ? row('Leave Jam', `Passes hosting to ${nextName} so the music keeps going for everyone.`,
            h('div', { class: 'set-inline-actions' },
              button('Leave Jam', () => together.leave()),
              button('End for everyone', () => together.leave({ endAll: true }), 'tg-danger')))
          : row('End Jam', 'Everyone stops following. Your music carries on.',
            button('End', () => together.leave({ endAll: true })))),
      section(`Listening (${together.session.people.length})`, 'user',
        h('div', { class: 'set-row is-stack' }, people(together.session.people, { canMakeHost: true }))),
      turns(),
      matchSection(),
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
        row('Add songs', `Play, Play next and Add to queue anywhere in Tint send songs to ${s.hostName}'s queue.`
          + (s.jam.open ? ' Play, pause and skip work for everyone.' : '')),
        row('Leave', relayLine(), button('Leave', () => together.leave()))),
      section('In this Jam', 'user', h('div', { class: 'set-row is-stack' }, people(s.people))),
      turns(),
      matchSection(),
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
    const list = together.session.people || [];
    const roleChanged = role !== shownRole;
    if (roleChanged) { shownPeople = new Map(); leaving = []; }
    else {
      const gone = [...shownPeople.values()].filter((p) => !list.some((q) => q.id === p.id));
      if (gone.length) {
        leaving = [...leaving, ...gone];
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(() => { leaving = []; draw(); }, 360);
      }
    }
    const song = together.session.now ? `${together.session.now.title}\n${together.session.now.artist}` : null;
    const songChanged = !roleChanged && song && (song !== shownSong || song === freshSong);
    if (songChanged && song !== freshSong) {
      freshSong = song;
      requestAnimationFrame(() => { freshSong = null; });
    }
    joinsMove = !roleChanged;
    fill(el,
      h('header', { class: 'page-head' },
        h('div', { class: 'page-head-text' },
          h('h1', {}, 'Music Together'),
          h('p', { class: 'quiet' }, 'Listen at the same moment as friends on other PCs, each through the services they have.'))),
      h('div', { class: 'set-main' },
        role === 'host' ? hosting() : role === 'guest' ? following() : role === 'joining' ? joining() : idle()));
    if (roleChanged) {
      el.querySelectorAll('.set-sec').forEach((sec, i) => { sec.classList.add('tg-arrive'); sec.style.animationDelay = `${i * 50}ms`; });
    }
    if (songChanged) el.querySelector('.tg-now')?.classList.add('tg-next');
    shownRole = role;
    shownSong = song;
    shownPeople = new Map(list.map((p) => [p.id, p]));
  }

  const off = together.onChange(draw);
  // A song that fails to play here is told on the page as well.
  let shownError = null;
  const offPlayer = player.on((kind) => {
    if ((kind === 'queue' || kind === 'track') && together.session.role === 'host') { draw(); return; }
    if (kind !== 'state' || together.session.role !== 'guest' || player.state.error === shownError) return;
    shownError = player.state.error;
    draw();
  });
  draw();
  return { el, destroy: () => { off(); offPlayer(); clearTimeout(leaveTimer); } };
}
