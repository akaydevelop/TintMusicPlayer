// Small DOM helpers shared by every view. Text always goes in as text nodes, never as markup,
// because titles and artist names come from files and from Apple's servers.

function collectKids(source, into) {
  for (let i = 0; i < source.length; i++) {
    const kid = source[i];
    if (kid == null || kid === false) continue;
    if (Array.isArray(kid)) collectKids(kid, into);
    else into.push(kid);
  }
}

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const key in props) {
      const value = props[key];
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'icon') { appendIcon(el, value); el.dataset.icon = value; }
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'style') Object.assign(el.style, value);
      else if (key.charCodeAt(0) === 111 && key.charCodeAt(1) === 110 && key.length > 2) el.addEventListener(key.slice(2), value);
      else if (key in el && key !== 'list') el[key] = value;
      else el.setAttribute(key, value === true ? '' : value);
    }
  }
  const list = [];
  collectKids(kids, list);
  if (list.length) el.append(...list);
  return el;
}

/** Replaces an element's children. Accepts nested lists and skips empty slots, like `h` does. */
export function fill(el, ...kids) {
  const list = [];
  collectKids(kids, list);
  el.replaceChildren(...list);
  return el;
}

export const $ = (id) => document.getElementById(id);

// Real third-party brand marks (fetched via icons.mjs into wwwroot/icons/, never hand-drawn).
const BRAND_ICONS = {
  apple: 'icons/applemusic.svg',
  youtube: 'icons/youtubemusic.svg',
  youtubeVideo: 'icons/youtube.svg',
  spotify: 'icons/spotify.svg',
  discord: 'icons/discord.svg',
};

// Unified interface glyphs from Lucide (@iconify-json/lucide@1.2.100, ISC).
// Primary transport controls and active-saved markers use solid fills; utility glyphs share one 1.85px line weight.
// Sub-shapes carry p-* classes so CSS can animate each part according to what the icon represents.
const APPLE_BOX = 'M23.994 6.124a9.23 9.23 0 00-.24-2.19c-.317-1.31-1.062-2.31-2.18-3.043a5.022 5.022 0 00-1.877-.726 10.496 10.496 0 00-1.564-.15c-.04-.003-.083-.01-.124-.013H5.986c-.152.01-.303.017-.455.026-.747.043-1.49.123-2.193.4-1.336.53-2.3 1.452-2.865 2.78-.192.448-.292.925-.363 1.408-.056.392-.088.785-.1 1.18 0 .032-.007.062-.01.093v12.223c.01.14.017.283.027.424.05.815.154 1.624.497 2.373.65 1.42 1.738 2.353 3.234 2.801.42.127.856.187 1.293.228.555.053 1.11.06 1.667.06h11.03a12.5 12.5 0 001.57-.1c.822-.106 1.596-.35 2.295-.81a5.046 5.046 0 001.88-2.207c.186-.42.293-.87.37-1.324.113-.675.138-1.358.137-2.04-.002-3.8 0-7.595-.003-11.393z';
const APPLE_NOTE = 'M17.571 10.114v5.712c0 .417-.058.827-.244 1.206-.29.59-.76.962-1.388 1.14-.35.1-.706.157-1.07.173-.95.045-1.773-.6-1.943-1.536a1.88 1.88 0 011.038-2.022c.323-.16.67-.25 1.018-.324.378-.082.758-.153 1.134-.24.274-.063.457-.23.51-.516a.904.904 0 00.02-.193c0-1.815 0-3.63-.002-5.443a.725.725 0 00-.026-.185c-.04-.15-.15-.243-.304-.234-.16.01-.318.035-.475.066-.76.15-1.52.303-2.28.456l-2.325.47-1.374.278c-.016.003-.032.01-.048.013-.277.077-.377.203-.39.49-.002.042 0 .086 0 .13-.002 2.602 0 5.204-.003 7.805 0 .42-.047.836-.215 1.227-.278.64-.77 1.04-1.434 1.233-.35.1-.71.16-1.075.172-.96.036-1.755-.6-1.92-1.544-.14-.812.23-1.685 1.154-2.075.357-.15.73-.232 1.108-.31.287-.06.575-.116.86-.177.383-.083.583-.323.6-.714v-.15c0-2.96 0-5.922.002-8.882 0-.123.013-.25.042-.37.07-.285.273-.448.546-.518.255-.066.515-.112.774-.165.733-.15 1.466-.296 2.2-.444l2.27-.46c.67-.134 1.34-.27 2.01-.403.22-.043.442-.088.663-.106.31-.025.523.17.554.482.008.073.012.148.012.223.002 1.91.002 3.822 0 5.732z';

let maskSeq = 0;

const ICONS = {
  play: '<path class="p-tri" d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" fill="currentColor" stroke="none"/>',
  pause: '<rect class="p-l" width="5" height="18" x="5" y="3" rx="1" fill="currentColor" stroke="none"/><rect class="p-r" width="5" height="18" x="14" y="3" rx="1" fill="currentColor" stroke="none"/>',
  next: '<path class="p-tri" d="M6.029 4.285A2 2 0 0 0 3 6v12a2 2 0 0 0 3.029 1.715l9.997-5.998a2 2 0 0 0 .003-3.432z" fill="currentColor" stroke="none"/><path class="p-bar" d="M20 4.5v15" stroke-width="2.2"/>',
  prev: '<path class="p-tri" d="M17.971 4.285A2 2 0 0 1 21 6v12a2 2 0 0 1-3.029 1.715l-9.997-5.998a2 2 0 0 1-.003-3.432z" fill="currentColor" stroke="none"/><path class="p-bar" d="M4 4.5v15" stroke-width="2.2"/>',
  shuffle: '<g class="p-a"><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/></g><g class="p-b"><path d="m18 14 4 4-4 4"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/></g>',
  repeat: '<g class="p-ring"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></g>',
  repeatOne: '<g class="p-ring"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></g><path class="p-one" d="M11 10h1v4"/>',
  volume: '<path class="p-body" d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path class="p-w1" d="M16 9a5 5 0 0 1 0 6"/><path class="p-w2" d="M19.364 18.364a9 9 0 0 0 0-12.728"/>',
  volumeLow: '<path class="p-body" d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path class="p-w1" d="M16 9a5 5 0 0 1 0 6"/>',
  mute: '<path class="p-body" d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path class="p-x" d="M22 9l-6 6m0-6 6 6"/>',
  search: '<g class="p-lens"><path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/></g>',
  settings: '<path d="M10 5H3m9 14H3M21 12h-9M21 19h-5M21 5h-7"/><path class="p-k1" d="M14 3v4"/><path class="p-k2" d="M8 10v4m0-2H3"/><path class="p-k3" d="M16 17v4"/>',
  home: '<path class="p-body" d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path class="p-door" d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/>',
  back: '<path class="p-all" d="m15 18-6-6 6-6"/>',
  more: '<circle class="p-d1" cx="5" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle class="p-d2" cx="12" cy="12" r="1.25" fill="currentColor" stroke="none"/><circle class="p-d3" cx="19" cy="12" r="1.25" fill="currentColor" stroke="none"/>',
  close: '<path class="p-x" d="M18 6 6 18M6 6l12 12"/>',
  mini: '<path d="M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h4"/><rect class="p-pip" width="10" height="7" x="12" y="13" rx="2"/>',
  expand: '<path class="p-a" d="M15 3h6v6m0-6-7 7"/><path class="p-b" d="M3 21l7-7m-1 7H3v-6"/>',
  share: '<path class="p-arrow" d="M12 2v13m4-9-4-4-4 4"/><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/>',
  lyrics: '<path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/><path class="p-l1" d="M7 7h8"/><path class="p-l2" d="M7 11h10"/><path class="p-l3" d="M7 15h6"/>',
  folder: '<path class="p-all" d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  note: '<g class="p-all"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></g>',
  pc: '<g class="p-screen"><rect width="20" height="14" x="2" y="3" rx="2"/><line class="p-scan" x1="7" y1="7" x2="11" y2="7" opacity="0" stroke-width="1.8"/></g><path d="M8 21h8m-4-4v4"/>',
  refresh: '<g class="p-spin"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5m5 4a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></g>',
  pin: '<g class="p-all"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></g>',
  bookmark: '<path class="p-all" d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z"/>',
  saved: '<path class="p-all" d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z" fill="currentColor"/>',
  check: '<path class="p-all" d="M20 6 9 17l-5-5"/>',
  plus: '<path class="p-plus" d="M5 12h14m-7-7v14"/>',
  pen: '<path class="p-all" d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4"/>',
  tag: '<g class="p-all"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".75" fill="currentColor"/></g>',
  copy: '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/><rect class="p-front" width="14" height="14" x="8" y="8" rx="2" ry="2"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.2 1.2"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.2-1.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  alert: '<path d="M10.3 3.7 2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.7a2 2 0 0 0-3.4 0z"/><path d="M12 9v4.5M12 17h.01"/>',
  download: '<path class="p-arrow" d="M12 15V3m-5 7 5 5 5-5"/><path class="p-tray" d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
  heart: '<path class="p-ring" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" opacity="0" stroke="currentColor" stroke-width="1.5"/><path class="p-h" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  heartFilled: '<path class="p-ring" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" opacity="0" stroke="currentColor" stroke-width="1.5"/><path class="p-h" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" fill="currentColor"/>',
  listPlus: '<path d="M11 12H3m13-6H3m13 12H3"/><path class="p-plus" d="M18 9v6m3-3h-6"/>',
  listStart: '<path d="M16 12H3m13 6H3M10 6H3m18 12V8a2 2 0 0 0-2-2h-5"/><path class="p-arrow" d="m16 8-2-2 2-2"/>',
  listEnd: '<path d="M16 12H3m13-6H3m7 12H3M21 6v10a2 2 0 0 1-2 2h-5"/><path class="p-arrow" d="m16 16-2 2 2 2"/>',
  trash: '<g class="p-lid"><path d="M3 6h18"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></g><path class="p-bin" d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/>',
  user: '<g class="p-all"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></g>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><g class="p-back"><path d="M16 3.128a4 4 0 0 1 0 7.744"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/></g>',
  disc: '<g class="p-disc"><circle cx="12" cy="12" r="10"/><path d="M12 6a6 6 0 0 1 6 6" opacity="0.45"/><circle cx="12" cy="12" r="2"/></g>',
  eye: '<g class="p-all"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></g>',
  listMusic: '<path d="M12 12H3m13-6H3m9 12H3"/><path class="p-note" d="M21 15V6m-2.5 12a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"/>',
  chevronDown: '<path class="p-all" d="m6 9 6 6 6-6"/>',
  grid: '<rect class="p-1" width="7" height="7" x="3" y="3" rx="1.5"/><rect class="p-2" width="7" height="7" x="14" y="3" rx="1.5"/><rect class="p-3" width="7" height="7" x="14" y="14" rx="1.5"/><rect class="p-4" width="7" height="7" x="3" y="14" rx="1.5"/>',
  terminal: '<path d="M12 19h8"/><path class="p-arrow" d="M4 17l6-6-6-6"/>',
  palette: '<circle class="p-d1" cx="13.5" cy="6.5" r=".7" fill="currentColor"/><circle class="p-d2" cx="17.5" cy="10.5" r=".7" fill="currentColor"/><circle class="p-d3" cx="8.5" cy="7.5" r=".7" fill="currentColor"/><circle class="p-d4" cx="6.5" cy="12.5" r=".7" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
  database: '<ellipse class="p-d1" cx="12" cy="5" rx="9" ry="3"/><path class="p-d2" d="M3 12a9 3 0 0 0 18 0"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/>',
  // Solid twins of the glyphs that can be "on" (where you are, or switched on): see iconPair.
  homeOn: '<path class="p-body" fill="currentColor" stroke="none" d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2h-4v-7a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v7H5a2 2 0 0 1-2-2z"/>',
  usersOn: '<circle cx="9" cy="7" r="4.2" fill="currentColor" stroke="none"/><path fill="currentColor" stroke="none" d="M1.8 21v-1.6A4.6 4.6 0 0 1 6.4 14.8h5.2a4.6 4.6 0 0 1 4.6 4.6V21z"/><g class="p-back"><path d="M15.6 3a4.2 4.2 0 0 1 0 8.2M19 15.2a4.2 4.2 0 0 1 3.2 4.1V21" stroke-width="2.2"/></g>',
  settingsOn: '<path d="M3 5h18M3 12h18M3 19h18" stroke-width="2"/><circle class="p-k1" cx="14" cy="5" r="2.6" fill="currentColor" stroke="none"/><circle class="p-k2" cx="8" cy="12" r="2.6" fill="currentColor" stroke="none"/><circle class="p-k3" cx="16" cy="19" r="2.6" fill="currentColor" stroke="none"/>',
  lyricsOn: '<defs><mask id="{{M}}"><g stroke="none"><path fill="#fff" d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/><rect class="p-l1" x="7" y="6.1" width="8" height="1.8" fill="#000"/><rect class="p-l2" x="7" y="10.1" width="10" height="1.8" fill="#000"/><rect class="p-l3" x="7" y="14.1" width="6" height="1.8" fill="#000"/></g></mask></defs><rect width="24" height="24" fill="currentColor" stroke="none" mask="url(#{{M}})"/>',
  shuffleOn: '<g class="p-a"><path d="m18 2 4 4-4 4" stroke-width="2.5"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22" stroke-width="2.5"/></g><g class="p-b"><path d="m18 14 4 4-4 4" stroke-width="2.5"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45" stroke-width="2.5"/></g>',
  repeatOn: '<g class="p-ring"><path d="m17 2 4 4-4 4" stroke-width="2.5"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4" stroke-width="2.5"/><path d="M21 13v1a4 4 0 0 1-4 4H3" stroke-width="2.5"/></g>',
  repeatOneOn: '<g class="p-ring"><path d="m17 2 4 4-4 4" stroke-width="2.5"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4" stroke-width="2.5"/><path d="M21 13v1a4 4 0 0 1-4 4H3" stroke-width="2.5"/></g><path class="p-one" d="M11 10h1v4" stroke-width="2.5"/>',
  // Official Simple Icons monochrome silhouettes masked so inner artwork animates while resting shape stays identical.
  appleMono: `<defs><mask id="{{M}}"><g stroke="none"><path fill="#fff" d="${APPLE_BOX}"/><path class="p-note" fill="#000" d="${APPLE_NOTE}"/></g></mask></defs><rect width="24" height="24" fill="currentColor" stroke="none" mask="url(#{{M}})"/>`,
  youtubeMono: '<defs><mask id="{{M}}"><circle cx="12" cy="12" r="12" fill="#fff" stroke="none"/><circle class="p-ring" cx="12" cy="12" r="6.666" fill="none" stroke="#000" stroke-width="0.876"/><path class="p-tri" fill="#000" stroke="none" d="M9.684 15.54V8.46L15.816 12l-6.132 3.54z"/></mask></defs><circle cx="12" cy="12" r="12" fill="currentColor" stroke="none" mask="url(#{{M}})"/>',
  spotifyMono: '<defs><mask id="{{M}}"><g transform="scale(0.09375)" stroke="none"><path fill="#fff" d="M127.999236,0 C57.3087105,0 0,57.3085507 0,128.000764 C0,198.696035 57.3087105,256 127.999236,256 C198.697403,256 256,198.696035 256,128.000764 C256,57.3131363 198.697403,0.00611405337 127.997707,0.00611405337 L127.999236,0 Z"/><path class="p-w1" fill="#000" d="M186.69886,184.613841 C184.406145,188.373984 179.48445,189.566225 175.724397,187.258169 C145.671485,168.900724 107.838626,164.743168 63.2835265,174.923067 C58.990035,175.901315 54.7102999,173.211132 53.7320747,168.916009 C52.7492641,164.620887 55.428684,160.34105 59.7328748,159.362801 C108.491286,148.222996 150.314998,153.019471 184.054595,173.639116 C187.814648,175.947171 189.00686,180.853699 186.69886,184.613841 L186.69886,184.613841 Z"/><path class="p-w2" fill="#000" d="M202.365748,149.76068 C199.476927,154.456273 193.33245,155.938931 188.640026,153.050041 C154.234012,131.90153 101.787386,125.776777 61.0916907,138.130222 C55.8138602,139.724462 50.2395052,136.749975 48.6376614,131.481189 C47.0480455,126.203233 50.0239899,120.639444 55.2926496,119.034505 C101.778216,104.929384 159.568396,111.761839 199.079523,136.042273 C203.771946,138.931163 205.254569,145.075787 202.365748,149.762209 L202.365748,149.76068 Z"/><path class="p-w3" fill="#000" d="M203.710807,113.467659 C162.457218,88.964062 94.394144,86.7110334 55.0068244,98.6655362 C48.6819873,100.58382 41.9933726,97.0132133 40.0766627,90.6882251 C38.1599527,84.3601798 41.7274177,77.675991 48.0568402,75.7531212 C93.2707135,62.0270714 168.433562,64.6790421 215.929451,92.8755277 C221.63067,96.2520136 223.495412,103.599577 220.117478,109.281061 C216.754829,114.970188 209.38757,116.845674 203.716921,113.467659 L203.710807,113.467659 Z"/></g></mask></defs><circle cx="12" cy="12" r="12" fill="currentColor" stroke="none" mask="url(#{{M}})"/>',
  discordMono: '<path fill="currentColor" stroke="none" d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994.021-.041.001-.09-.041-.106a13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/>',
};

/**
 * A glyph that turns solid when its button is on: the outline and its solid twin, stacked, and
 * crossfaded by the button's state (aria-current, aria-pressed, is-here or is-live; see app.css).
 */
export function iconPair(name) {
  return `<span class="ic-pair">${icon(name).replace('<svg ', '<svg class="ic-off" ')}${icon(name + 'On').replace('<svg ', '<svg class="ic-on" ')}</span>`;
}

const TEMPLATE_ICONS = new Set(Object.keys(ICONS).filter((name) => !ICONS[name].includes('{{M}}')));
Object.keys(BRAND_ICONS).forEach((name) => TEMPLATE_ICONS.add(name));
const iconTemplates = new Map();

function appendIcon(el, name) {
  // Fixed icons (no per-instance mask id) are parsed once and cloned; clones avoid the HTML parser.
  if (!TEMPLATE_ICONS.has(name)) { el.innerHTML = icon(name); return; }
  let tpl = iconTemplates.get(name);
  if (!tpl) {
    tpl = document.createElement('template');
    tpl.innerHTML = icon(name);
    iconTemplates.set(name, tpl);
  }
  el.append(tpl.content.cloneNode(true));
}

export function icon(name) {
  if (BRAND_ICONS[name]) {
    return `<img class="brand-icon" src="${BRAND_ICONS[name]}" alt="" draggable="false" aria-hidden="true">`;
  }
  let body = ICONS[name] || '';
  if (body.includes('{{M}}')) body = body.replaceAll('{{M}}', `tm-${++maskSeq}`);
  return `<svg data-ic="${name}" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds % 60), m = Math.floor(seconds / 60) % 60, hrs = Math.floor(seconds / 3600);
  const ss = String(s).padStart(2, '0');
  return hrs ? `${hrs}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** "42 minutes", "1 hour 5 minutes" — for album and playlist summaries. */
export function fmtLength(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hrs = Math.floor(minutes / 60), mins = minutes % 60;
  const part = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (!hrs) return part(mins, 'minute');
  return mins ? `${part(hrs, 'hour')} ${part(mins, 'minute')}` : part(hrs, 'hour');
}

/** A person in a Jam: their initial on a colour of their own (the same on every PC, from their id). */
export function face(person, cls = '') {
  const hue = [...String(person.id)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 17);
  const el = h('span', { class: 'face ' + cls, title: person.me ? `${person.name} (you)` : person.name },
    (person.name || '?').trim().charAt(0).toUpperCase() || '?');
  el.style.setProperty('--face-hue', hue);
  return el;
}

/** A few faces overlapping, the newest growing in. `known`: ids drawn last time (or null on a first draw). */
export function faces(people, known = null, max = 4) {
  return h('span', { class: 'faces' }, people.slice(0, max).map((p) => face(p, known && !known.has(p.id) ? 'is-new' : '')));
}

export const plural = (n, word, many = word + 's') => `${n.toLocaleString()} ${n === 1 ? word : many}`;

export function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/** Plays a CSS entrance animation from the start on an element that is already on the page. */
export function replay(el, name) {
  el.classList.remove(name);
  void el.offsetWidth; // makes the browser notice the class went away before it comes back
  el.classList.add(name);
}

// ---- artwork ------------------------------------------------------------------------------------

const DPR = Math.min(2, window.devicePixelRatio || 1);

/** The URL of an artwork at roughly `size` CSS pixels. Local art comes in three cached sizes. */
export function artSrc(art, size) {
  if (!art) return null;
  const px = Math.round(size * DPR);
  if (art.key) return `art/${art.key}?s=${px <= 128 ? 96 : px <= 400 ? 320 : 640}`;
  if (art.url) {
    const snapped = px <= 80 ? 80 : px <= 160 ? 160 : px <= 320 ? 320 : px <= 480 ? 480 : 720;
    return art.url.replace('{w}', snapped).replace('{h}', snapped).replace('{f}', 'jpg').replace('{c}', 'bb');
  }
  return null;
}

// A music video's "cover" is its thumbnail, sent small in lists; the video keeps a 1280-pixel one too.
const VIDEO_THUMB = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\//;
const bigThumb = (url) => { const id = url?.match(VIDEO_THUMB)?.[1]; return id ? `https://i.ytimg.com/vi/${id}/maxresdefault.jpg` : null; };

/** The small version to fall back on when a big one (artAt, artFull) isn't there. */
export function artFallback(art) {
  return art?.url && VIDEO_THUMB.test(art.url) ? art.url : null;
}

/** A cover at about `px` pixels without the size steps lists use: for showing one cover large. */
export function artAt(art, px) {
  if (!art) return null;
  if (art.key) return `art/${art.key}?s=640`;
  if (px > 400 && bigThumb(art.url)) return bigThumb(art.url);
  if (art.url) {
    const size = Math.round(px * DPR);
    return art.url.replace('{w}', size).replace('{h}', size).replace('{f}', 'jpg').replace('{c}', 'bb');
  }
  return null;
}

/** The largest version of a cover its service offers, for saving. */
export function artFull(art) {
  if (!art) return null;
  if (art.key) return `art/${art.key}?s=640`;
  if (bigThumb(art.url)) return bigThumb(art.url);
  // Apple keeps covers at up to 3000 pixels; YouTube's are smaller to begin with.
  const size = art.url?.includes('mzstatic.com') ? 3000 : 1200;
  return art.url?.replace('{w}', size).replace('{h}', size).replace('{f}', 'jpg').replace('{c}', 'bb') || null;
}

/** A square cover image, or a quiet placeholder when there is no artwork. */
const shownArt = new Set();

function markArtShown(src) {
  if (shownArt.has(src)) return true;
  if (shownArt.size >= 4096) shownArt.delete(shownArt.values().next().value);
  shownArt.add(src);
  return false;
}

export function cover(art, size, { lazy = true } = {}) {
  const box = h('span', { class: 'cover' });
  const src = artSrc(art, size);
  if (src) {
    const img = h('img', { alt: '', decoding: 'async', draggable: false });
    if (lazy) img.loading = 'lazy';
    // A picture fades in the first time it arrives, rather than snapping into an empty square. One
    // already shown appears at once: lists rebuild their rows as they scroll, and it would blink.
    if (markArtShown(src)) img.classList.add('is-loaded');
    else img.addEventListener('load', () => { markArtShown(src); img.classList.add('is-loaded'); }, { once: true });
    img.addEventListener('error', () => { img.remove(); box.classList.add('is-blank'); box.innerHTML = icon('note'); }, { once: true });
    img.src = src;
    box.append(img);
  } else {
    box.classList.add('is-blank');
    box.innerHTML = icon('note');
  }
  return box;
}

// ---- toast --------------------------------------------------------------------------------------

const MAX_TOASTS = 3;
const TOAST_OUT_MS = 250;
const toastLists = new WeakMap(); // stack -> active toasts, oldest first
const toastStacks = new Set();
let toastRefitBound = false;

/** Animates the stack's height with its tallest card (1 line <-> 2 lines) instead of snapping. */
function fitStack(stack, animate = true) {
  const prev = stack.getBoundingClientRect().height;
  stack.style.transition = 'none';
  stack.style.height = 'auto';
  const next = stack.getBoundingClientRect().height;
  stack.style.height = `${prev || next}px`;
  if (animate && prev && Math.abs(next - prev) > 0.5) {
    void stack.offsetWidth;
    stack.style.transition = '';
    stack.style.height = `${next}px`;
  } else {
    stack.style.height = `${next}px`;
    stack.style.transition = '';
  }
}

function refitToasts() {
  for (const stack of toastStacks) fitStack(stack, false);
}

function restackToasts(list) {
  list.forEach((entry, i) => {
    entry.el.dataset.stack = String(list.length - 1 - i);
  });
}

function leaveToast(stack, list, entry) {
  if (entry.leaving) return;
  entry.leaving = true;
  clearTimeout(entry.timer);
  const at = list.indexOf(entry);
  if (at >= 0) list.splice(at, 1);
  restackToasts(list);
  entry.el.classList.add('is-leaving');
  setTimeout(() => {
    entry.el.remove();
    fitStack(stack, true);
  }, TOAST_OUT_MS);
}

/**
 * Shows a short message for a while in a stack of at most three, the newest in front. The same
 * message already on screen stays for `ms` again instead of stacking up. `icon` names the glyph
 * that says what the toast is about (see ICONS).
 */
export function toast(message, { ms = 3200, icon = 'info' } = {}) {
  const stack = $('toast-stack');
  if (!stack) return;
  toastStacks.add(stack);
  if (!toastRefitBound) {
    toastRefitBound = true;
    window.addEventListener('resize', refitToasts);
    document.fonts?.ready?.then(refitToasts).catch(() => {});
  }
  let list = toastLists.get(stack);
  if (!list) toastLists.set(stack, list = []);
  const same = list.find((t) => t.text === message);
  if (same) {
    clearTimeout(same.timer);
    same.timer = setTimeout(() => leaveToast(stack, list, same), ms);
    // Same message stays where it is; a little icon beat is the feedback (no fade replay).
    same.el.classList.remove('is-bumped');
    void same.el.offsetWidth;
    same.el.classList.add('is-bumped');
    return;
  }
  while (list.length >= MAX_TOASTS) leaveToast(stack, list, list[0]);
  const el = h('div', { class: 'toast' },
    h('span', { class: 'toast-icon', 'aria-hidden': 'true', icon }),
    h('span', { class: 'toast-text' }, message));
  stack.append(el);
  const entry = { el, text: message, timer: 0, leaving: false };
  list.push(entry);
  restackToasts(list);
  fitStack(stack, true);
  entry.timer = setTimeout(() => leaveToast(stack, list, entry), ms);
}

// ---- sharing ------------------------------------------------------------------------------------

/** Puts text on the clipboard and says so with `done`. Returns whether it worked. */
export async function copyText(text, done = 'Copied', icon = 'check') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // The clipboard API can be refused; the old way still copies from a click.
    const box = h('textarea', { value: text, readOnly: true, style: { position: 'fixed', opacity: '0' } });
    document.body.append(box);
    box.select();
    const copied = document.execCommand('copy');
    box.remove();
    if (!copied) { toast("That couldn't be copied.", { icon: 'alert' }); return false; }
  }
  if (done) toast(done, { icon });
  return true;
}

/** Puts a song's link on the clipboard, to paste into a chat or anywhere else. */
export const shareLink = (link) => copyText(link, 'Link copied. Paste it wherever you want to share the song.', 'link');

// ---- menu ---------------------------------------------------------------------------------------

let openMenu = null;
let openMenuClose = null;

export function closeMenu() {
  const onClose = openMenuClose;
  openMenuClose = null;
  const menu = openMenu;
  openMenu = null;
  // It shrinks back toward where it came from as it fades, then goes.
  if (menu) {
    menu.classList.add('is-closing');
    menu.inert = true;
    // A panel shown again straight away (showPopover reuses its element) stays.
    const gone = () => { if (openMenu !== menu) menu.remove(); };
    menu.addEventListener('animationend', gone, { once: true });
    setTimeout(gone, 300);
  }
  onClose?.();
}

/** Shows a small menu at a point. `items` is a list of { label, icon?, run, danger?, active? } or { sep: true }. */
export function showMenu(x, y, items) {
  closeMenu();
  const clean = [];
  for (const item of items) {
    if (!item) continue;
    if (item.sep) {
      if (clean.length && !clean.at(-1).sep) clean.push(item);
      continue;
    }
    clean.push(item);
  }
  if (clean.at(-1)?.sep) clean.pop();
  const hasIcons = clean.some((i) => !i.sep && i.icon);
  const menu = h('div', { class: 'menu' + (hasIcons ? ' has-icons' : ''), role: 'menu' },
    clean.map((item) => (item.sep
      ? h('hr', { class: 'menu-sep', role: 'separator' })
      : h('button', {
        role: 'menuitem',
        class: (item.danger ? 'is-danger ' : '') + (item.active ? 'is-active' : ''),
        onclick: () => { closeMenu(); item.run(); },
      },
        hasIcons && h('span', { class: 'menu-icon', icon: item.icon || null }),
        h('span', { class: 'menu-label' }, item.label)))));
  menu.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const btns = [...menu.querySelectorAll('button:not(:disabled)')];
    if (!btns.length) return;
    e.preventDefault();
    const at = btns.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1
      : (at + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
    btns[next].focus();
  });
  document.body.append(menu);
  // Measured by layout size: the menu is still growing into place, so it is drawn smaller than it is.
  const left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  // Grows out of (and shrinks back into) the point it was opened from.
  menu.style.transformOrigin = `${x - left}px ${y - top}px`;
  openMenu = menu;
  menu.querySelector('button')?.focus();
}

/** Shows any panel the way a menu is shown: at a point, and gone on a click elsewhere or Escape. */
export function showPopover(x, y, panel, { onClose = null, anchor = null, align = 'left', host = document.body } = {}) {
  closeMenu();
  panel.classList.add('menu');
  panel.classList.remove('is-closing');
  panel.inert = false;
  host.append(panel);
  const w = panel.offsetWidth, height = panel.offsetHeight;
  let left = align === 'right' && anchor ? anchor.right - w : x;
  let originX = align === 'right' ? '100%' : '0%';
  if (anchor && align === 'left' && left + w > window.innerWidth - 8) {
    left = anchor.right - w;
    originX = '100%';
  }
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = y;
  let originY = '0%';
  if (anchor && y + height > window.innerHeight - 8) {
    top = Math.max(8, anchor.top - height - 6);
    originY = '100%';
  } else {
    top = Math.max(8, Math.min(y, window.innerHeight - height - 8));
  }
  panel.style.transformOrigin = `${originX} ${originY}`;
  panel.style.left = left + 'px';
  panel.style.top = top + 'px';
  openMenu = panel;
  openMenuClose = onClose;
  return panel;
}

document.addEventListener('pointerdown', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);

// ---- virtual list -------------------------------------------------------------------------------

/**
 * Renders only the rows near the viewport, so a library of ten thousand songs costs the same as
 * one of fifty. Rows share a fixed height.
 */
/**
 * Keeps the DOM nodes already on screen for the indices that stay visible, creating only the rows
 * entering the window and removing only those leaving it. Callers pass `force` after changing data,
 * where indices may point at different items.
 */
function patchVisible(container, previous, from, to, render, force) {
  if (force) {
    for (const node of previous.values()) container.removeChild(node);
    previous.clear();
  } else {
    for (const [index, node] of previous) {
      if (index < from || index >= to) { container.removeChild(node); previous.delete(index); }
    }
  }
  let created = 0;
  let next = null;
  for (let i = to - 1; i >= from; i--) {
    let node = previous.get(i);
    if (!node) { node = render(i); previous.set(i, node); created++; }
    if (node.parentNode !== container || node.nextSibling !== next) container.insertBefore(node, next);
    next = node;
  }
  return created;
}

export class VirtualList {
  constructor({ scroller, rowHeight, count, render, className = '' }) {
    this.scroller = scroller;
    this.rowHeight = rowHeight;
    this.count = count;
    this.render = render;
    this.el = h('div', { class: 'vlist ' + className, role: 'list' });
    this.inner = h('div', { class: 'vlist-inner' });
    this.el.append(this.inner);
    this.el.style.height = count * rowHeight + 'px';
    this.nodes = new Map();
    this.from = -1;
    this.to = -1;
    this.frame = 0;
    this.onScroll = () => {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => { this.frame = 0; this.update(); });
    };
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    window.addEventListener('resize', this.onScroll);
    // Drawn next frame, or a few frames on if the page takes that long to put the list in place.
    let tries = 0;
    const first = () => {
      if (this.el.isConnected || ++tries > 30) this.update();
      else requestAnimationFrame(first);
    };
    requestAnimationFrame(first);
  }

  setCount(count) {
    this.count = count;
    this.el.style.height = count * this.rowHeight + 'px';
    this.update(true);
  }

  update(force = false) {
    // A page that went away without saying so (a list inside a redrawn section) lets go of the scroller.
    if (!this.el.isConnected) { if (this.drawn) this.destroy(); return; }
    this.drawn = true;
    const top = this.el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
    const viewport = this.scroller.clientHeight;
    const overscan = 6;
    const from = Math.max(0, Math.floor(-top / this.rowHeight) - overscan);
    const to = Math.min(this.count, Math.ceil((viewport - top) / this.rowHeight) + overscan);
    if (!force && from === this.from && to === this.to) return;
    this.from = from;
    this.to = to;
    this.inner.style.transform = `translateY(${from * this.rowHeight}px)`;
    patchVisible(this.inner, this.nodes, from, to, this.render, force);
  }

  refresh() { this.update(true); }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.scroller.removeEventListener('scroll', this.onScroll);
    window.removeEventListener('resize', this.onScroll);
  }
}

/**
 * A grid of covers where only the rows near the screen exist, like VirtualList. The columns are the
 * stylesheet's own (.grid fills the width with --card cells); rows are as tall as the tallest card
 * measured for the current column layout.
 */
export class VirtualGrid {
  constructor({ scroller, count, render }) {
    this.scroller = scroller;
    this.count = count;
    this.render = render;
    this.el = h('div', { class: 'vgrid' });
    this.inner = h('div', { class: 'grid vgrid-inner' });
    this.el.append(this.inner);
    this.cols = 1;
    this.rowHeight = 0;
    this.width = -1;
    this.pitch = 0;
    this.rowGap = 0;
    this.nodes = new Map();
    this.from = -1;
    this.to = -1;
    this.frame = 0;
    this.onScroll = () => {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => { this.frame = 0; this.update(); });
    };
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    // Drawn while its page was still hidden, the cards measure nothing: measure again once they show.
    this.sizes = new ResizeObserver(() => {
      if (this.el.clientWidth !== this.width || (!this.rowHeight && this.inner.offsetHeight)) this.update(true);
    });
    this.sizes.observe(this.el);
    this.sizes.observe(this.inner);
    requestAnimationFrame(() => this.update());
  }

  update(force = false) {
    if (!this.el.isConnected) { if (this.drawn) this.destroy(); return; }
    this.drawn = true;
    const width = this.el.clientWidth;
    let measure = force;
    if (force || width !== this.width || !this.pitch) {
      const style = getComputedStyle(this.inner);
      const card = parseFloat(style.getPropertyValue('--card')) || 150;
      const colGap = parseFloat(style.columnGap) || 20;
      this.rowGap = parseFloat(style.rowGap) || 26;
      this.estimate = card + 60;
      this.width = width;
      const cols = Math.max(1, Math.floor((width + colGap) / (card + colGap)));
      if (cols !== this.cols) {
        this.cols = cols;
        this.rowHeight = 0;
        force = measure = true;
      }
      this.pitch = (this.rowHeight || this.estimate) + this.rowGap;
    }
    let rowGap = this.rowGap;
    let rows = Math.ceil(this.count / this.cols);
    let top = this.el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
    let pitch = this.pitch;
    let from = Math.max(0, Math.floor(-top / pitch) - 1);
    let to = Math.min(rows, Math.ceil((this.scroller.clientHeight - top) / pitch) + 1);
    let created = 0;
    if (force || from !== this.from || to !== this.to) {
      this.from = from;
      this.to = to;
      this.inner.style.transform = `translateY(${from * pitch}px)`;
      created = patchVisible(this.inner, this.nodes, from * this.cols, Math.min(this.count, to * this.cols), this.render, force);
    }
    if (measure || created || !this.rowHeight) {
      if (this.rowHeight) this.inner.style.gridAutoRows = '';
      let tallest = 0;
      for (let i = 0; i < this.inner.children.length; i++) tallest = Math.max(tallest, this.inner.children[i].offsetHeight);
      if (tallest > this.rowHeight) this.rowHeight = tallest;
      this.inner.style.gridAutoRows = this.rowHeight ? `${this.rowHeight}px` : '';
      pitch = this.pitch = (this.rowHeight || this.estimate) + rowGap;
      this.el.style.height = `${Math.max(0, rows * pitch - rowGap)}px`;
      // Taller rows can change the visible window (or column count changed the offsets).
      from = Math.max(0, Math.floor(-top / pitch) - 1);
      to = Math.min(rows, Math.ceil((this.scroller.clientHeight - top) / pitch) + 1);
      if (from !== this.from || to !== this.to) {
        this.from = from;
        this.to = to;
        patchVisible(this.inner, this.nodes, from * this.cols, Math.min(this.count, to * this.cols), this.render, false);
      }
      this.inner.style.transform = `translateY(${this.from * pitch}px)`;
    } else if (this.el.style.height !== `${Math.max(0, rows * pitch - rowGap)}px`) {
      this.el.style.height = `${Math.max(0, rows * pitch - rowGap)}px`;
    }
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.sizes.disconnect();
  }
}

export function select(label, options, value, onPick) {
  const current = options.find(([id]) => id === value) || options[0] || ['', ''];
  let open = false;
  const btn = h('button', {
    type: 'button',
    class: 'select-btn',
    'aria-label': `${label}: ${current[1]}`,
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
  },
    h('span', { class: 'select-label' }, current[1]),
    h('span', { class: 'select-chev', icon: 'chevronDown' }));

  function toggle() {
    if (open) { closeMenu(); return; }
    open = true;
    btn.classList.add('is-open');
    btn.setAttribute('aria-expanded', 'true');
    const r = btn.getBoundingClientRect();
    const list = h('div', { class: 'select-menu', role: 'listbox', 'aria-label': label },
      options.map(([id, text, disabled]) => {
        const active = id === value;
        return h('button', {
          type: 'button',
          role: 'option', disabled: !!disabled,
          class: 'select-opt' + (active ? ' is-active' : ''),
          'aria-selected': String(active),
          onclick: () => {
            closeMenu();
            if (id !== value) {
              value = id;
              btn.querySelector('.select-label').textContent = text;
              btn.setAttribute('aria-label', label + ': ' + text);
              onPick(id);
            }
            btn.focus({ preventScroll: true });
          },
        },
          h('span', { class: 'select-opt-mark', icon: active ? 'check' : null }),
          h('span', { class: 'select-opt-text' }, text));
      }));
    list.style.minWidth = Math.max(168, Math.round(r.width)) + 'px';
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') e.preventDefault();
        closeMenu();
        btn.focus({ preventScroll: true });
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const opts = [...list.querySelectorAll('.select-opt:not(:disabled)')];
      if (!opts.length) return;
      e.preventDefault();
      const at = opts.indexOf(document.activeElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1
        : (at + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
      opts[next].focus();
    });
    const alignRight = r.left + Math.max(168, r.width) > window.innerWidth - 16;
    showPopover(r.left, r.bottom + 6, list, {
      host: btn.closest('dialog') || document.body,
      anchor: r,
      align: alignRight ? 'right' : 'left',
      onClose: () => {
        open = false;
        btn.classList.remove('is-open');
        btn.setAttribute('aria-expanded', 'false');
      },
    });
    (list.querySelector('.select-opt.is-active') || list.querySelector('.select-opt'))?.focus();
  }

  btn.addEventListener('click', toggle);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!open) toggle(); }
  });
  return h('div', { class: 'select' }, btn);
}
