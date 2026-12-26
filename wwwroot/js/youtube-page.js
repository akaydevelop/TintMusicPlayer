// This file does not run in Tint's own page. The host puts it into the hidden music.youtube.com
// page (see YouTubePage.cs), where it works the site's player for Tint: it does what Tint asks
// (load a song, play, pause, seek, volume) and reports what the player is doing.
//
// Songs are started the way a click on the site starts them, through the site's own app, because
// that is the path on which it honours the account's audio quality. Left to itself the site would
// then carry on into songs of its own choosing; this stops it there, since the queue is Tint's.

(() => {
  if (window.top !== window || location.host !== 'music.youtube.com' || window.__tint) return;
  window.__tint = true;

  const say = (message) => window.chrome.webview.postMessage(message);
  const player = () => document.getElementById('movie_player');
  const app = () => document.querySelector('ytmusic-app');

  // In a browser app window (the Linux build), the browser gives the media keys and the system's
  // player controls to whichever page is playing, and while a YouTube song plays that is this
  // one. The site's own Media Session would show its idea of the song and keep the keys for its
  // own queue; instead it shows what Tint says (do: 'session') and the keys go back to Tint.
  const session = window.tintBrowserHost && 'mediaSession' in navigator ? navigator.mediaSession : null;
  let describe = null;
  if (session) {
    const proto = Object.getPrototypeOf(session);
    const metadata = Object.getOwnPropertyDescriptor(proto, 'metadata');
    const playbackState = Object.getOwnPropertyDescriptor(proto, 'playbackState');
    const setHandler = session.setActionHandler.bind(session);
    Object.defineProperty(session, 'metadata', { get: () => metadata.get.call(session), set: () => {} });
    Object.defineProperty(session, 'playbackState', { get: () => playbackState.get.call(session), set: () => {} });
    session.setActionHandler = () => {};
    session.setPositionState = () => {};
    const pass = (name) => () => say({ is: 'command', name });
    setHandler('play', pass('play'));
    setHandler('pause', pass('pause'));
    setHandler('nexttrack', pass('next'));
    setHandler('previoustrack', pass('previous'));
    describe = (ask) => {
      const artwork = /^https:\/\//.test(ask.art || '') ? [{ src: ask.art, sizes: '320x320', type: 'image/jpeg' }] : [];
      metadata.set.call(session, ask.title ? new MediaMetadata({ title: ask.title, artist: ask.artist || '', album: ask.album || '', artwork }) : null);
      playbackState.set.call(session, !ask.title ? 'none' : ask.playing ? 'playing' : 'paused');
    };
  }

  let wanted = null;    // the song Tint asked for
  let seen = false;     // the player has got as far as loading it
  let finished = false; // and has played it to the end
  let told = '';
  let askedAt = 0;      // when the site was last asked to start it
  let asked = 0;        // and how many times
  let level = null;     // how loud Tint wants it, 0 to 100
  let initialPosition = null;
  let holding = false;  // Tint asked for a pause
  let watching = 0;
  let gain = 1;         // where a fade has the volume, 0 to 1, as a share of Tint's level
  let fading = 0;
  let fadeIn = 0;       // how long the song asked for fades in over, once it is playing
  let queued = null;    // starts the song asked for, once the last has faded out
  let adTold = false;   // an advert has been reported for the song asked for
  let fadingOutUntil = 0; // a stopped song is still fading out under the next one until then
  let gate = null;        // { token, at, ms }: silent until the newly asked video's own media is loaded
  let mediaToken = 0;    // bumps on loadstart/loadedmetadata of a media resource in the site's player
  let restartAt = 0;      // same-id repeat/play just sought and played; a lingering state 0 isn't a new end

  // Equal power, the same as Tint's own fades, so a crossfade from here matches one from there.
  const loudness = () => (level === null ? null : Math.round(level * Math.sin(gain * Math.PI / 2)));

  /** Moves the volume to `to` over `ms` (for the whole way), then calls `then`, unless another fade takes over. */
  function fade(to, ms, then) {
    const my = ++fading;
    const from = gain;
    const span = (Number(ms) || 0) * Math.abs(to - from);
    const began = Date.now();
    const step = () => {
      if (my !== fading) return;
      const t = span > 0 ? Math.min(1, (Date.now() - began) / span) : 1;
      gain = from + (to - from) * t;
      const p = player();
      const loud = loudness();
      if (p && loud !== null) p.setVolume(loud);
      if (t < 1) setTimeout(step, 10);
      else then?.();
    };
    step();
  }

  function monitor(on) {
    if (on && !watching) watching = setInterval(watch, 200);
    else if (!on && watching) { clearInterval(watching); watching = 0; }
  }

  // The site builds its player a moment after the page loads.
  const waiting = setInterval(() => {
    if (typeof player()?.getPlayerState !== 'function' || typeof app()?.handleNavigationEndpoint !== 'function') return;
    clearInterval(waiting);
    try { player().addEventListener('onError', (code) => { if (wanted) say({ is: 'error', id: wanted, code }); }); } catch { /* an older player: Tint's own timeout covers it */ }
    say({ is: 'ready' });
  }, 100);

  /** What the audio being played is, read from the list of formats YouTube offered for the song. */
  function format(p) {
    try {
      const itag = Number(p.getVideoStats().afmt);
      const offered = p.getPlayerResponse()?.streamingData?.adaptiveFormats?.find((f) => f.itag === itag);
      if (!offered) return null;
      return { codec: /opus/.test(offered.mimeType) ? 'Opus' : /mp4a/.test(offered.mimeType) ? 'AAC' : 'audio', kbps: Math.round((offered.averageBitrate || offered.bitrate) / 1000) };
    } catch {
      return null;
    }
  }

  function open(id) {
    asked++;
    askedAt = Date.now();
    app().handleNavigationEndpoint({ watchEndpoint: { videoId: id } });
  }

  function tellState(p, id, stateText, fmt) {
    const now = {
      is: 'state', id,
      state: stateText,
      time: Math.round(p.getCurrentTime() * 4) / 4,
      duration: Math.round(p.getDuration() || 0),
      format: fmt,
    };
    const text = JSON.stringify(now);
    if (text !== told) { told = text; say(now); }
  }

  function watch() {
    const p = player();
    if (!p) return;
    if (!wanted) {
      // Tint has the song playing another way (after an advert, say), so the site mustn't carry on
      // with it by itself once the advert is over: that would be the song twice.
      // The media element, not the player's state, which still says paused as it starts.
      const media = document.querySelector('video');
      if (media && !media.paused && Date.now() >= fadingOutUntil) p.pauseVideo();
      return;
    }
    // A Premium account never gets adverts, so one means YouTube has this page signed out.
    // It is kept silent, and Tint takes the song elsewhere and says why.
    if (p.classList?.contains('ad-showing')) {
      p.mute();
      if (!adTold) { adTold = true; say({ is: 'advert', id: wanted }); }
      return;
    }
    const id = p.getVideoData()?.video_id;
    const state = p.getPlayerState(); // 1 playing, 2 paused, 3 buffering, 0 ended, -1 and 5 not started
    if (state === 1) restartAt = 0;

    if (id !== wanted) {
      // Never let the site's own next pick (or the previous song while a new one loads) sound.
      if (id && (state === 1 || state === 3)) p.pauseVideo();
      if (!seen && asked < 4 && Date.now() - askedAt > 2500) {
        // Asked while it was busy (just after opening, say), the site can let a request drop. Ask again.
        open(wanted);
        return;
      }
      if (seen && id && !finished) { finished = true; gate = null; fade(0, 0); say({ is: 'ended', id: wanted }); }
      return;
    }
    seen = true;
    // The seek into a song about to start happens while it is still silent.
    if (initialPosition !== null && (state === 1 || state === 2 || state === 5)) {
      if (initialPosition > 0.5) p.seekTo(initialPosition, true);
      initialPosition = null;
    }

    // Silent transition gate: the API's video id can already say `wanted` while the <video> element
    // is still sounding a stale buffer or the site's own autoplay pick. Stay at volume 0 until the
    // new media has loaded (or a short safety timeout passes).
    if (gate) {
      const fresh = mediaToken > gate.token || Date.now() - gate.at > 900;
      const ready = holding ? (state === 2 && fresh) : (state === 1 && fresh);
      if (!ready) {
        if (holding && state === 1) p.pauseVideo();
        else if (!holding && (state === -1 || state === 5) && Date.now() - gate.at > 250) p.playVideo();
        if (gain !== 0) fade(0, 0);
        const zero = loudness();
        if (zero !== null && p.getVolume() !== zero) p.setVolume(zero);
        tellState(p, id, holding ? 'paused' : 'loading', null);
        return;
      }
      const fadeMs = holding ? 0 : (gate.ms || 120);
      gate = null;
      fade(holding ? 0 : 1, fadeMs);
    }

    // Once a song has ended, hold it silent and paused. The site never gets a chance to sound its
    // own next recommendation while Tint is choosing/loading the next song.
    if (finished) {
      if (gain !== 0) fade(0, 0);
      const zero = loudness();
      if (zero !== null && p.getVolume() !== zero) p.setVolume(zero);
      if (state === 1 || state === 3) p.pauseVideo();
      return;
    }
    if (state === 0) {
      // A same-song repeat seeks and presses play; the site can still report 0 for a beat. Don't
      // mistake that for another ended event (it would restart the repeat in a loop; the song
      // would just sit paused). Nudge play once and report loading until it actually starts.
      if (restartAt && Date.now() - restartAt < 1000) {
        if (!holding && Date.now() - restartAt > 150) p.playVideo();
        tellState(p, id, holding ? 'paused' : 'loading', null);
        return;
      }
      restartAt = 0;
      finished = true;
      gate = null;
      fade(0, 0);
      monitor(true); // keep guarding until the next load/stop rather than switching the guard off
      say({ is: 'ended', id });
      return;
    }

    if (holding && state === 1 && gain === 0) p.pauseVideo();
    // The site keeps a volume of its own and puts it back with each song. Tint's is the one that counts.
    const loud = loudness();
    if (loud !== null && p.getVolume() !== loud) p.setVolume(loud);
    if (state === 1 && fadeIn && !holding) { fade(1, fadeIn); fadeIn = 0; }
    // With nobody having clicked in this page, the site loads a song and then waits to be told to play it.
    if ((state === -1 || state === 5) && !holding) p.playVideo();

    tellState(p, id, holding || state === 2 ? 'paused' : state === 1 ? 'playing' : 'loading', state === 1 ? format(p) : null);
  }

  window.chrome.webview.addEventListener('message', (event) => {
    const ask = event.data;
    if (ask?.to === 'youtube' && ask.do === 'session') {
      describe?.(ask);
      return;
    }
    const p = player();
    if (!ask || ask.to !== 'youtube' || !p) return;

    // A song waiting on the last one's fade starts now if it is played, paused or moved; not if it was replaced.
    if (queued && ask.do !== 'volume') {
      const go = queued;
      queued = null;
      if (ask.do !== 'load' && ask.do !== 'stop') go();
    }

    if (ask.do === 'load' && /^[A-Za-z0-9_-]{11}$/.test(ask.id)) {
      const ms = Number(ask.fade) || 0;
      const go = () => {
        const again = p.getVideoData()?.video_id === ask.id;
        wanted = ask.id;
        fadeIn = 0;
        seen = again;
        finished = false;
        holding = ask.autoplay === false;
        initialPosition = Number(ask.at) || 0;
        adTold = false;
        monitor(true);
        asked = 0;
        told = '';
        // The song that is already loaded (repeat, or the same one picked again) only needs rewinding.
        if (again) {
          gate = null;
          restartAt = holding ? 0 : Date.now();
          p.seekTo(initialPosition, true);
          initialPosition = null;
          if (holding) { fade(0, 0); p.pauseVideo(); } else { p.playVideo(); fade(1, ms || 80); }
        } else {
          restartAt = 0;
          // Arm the silent gate BEFORE opening: whatever sounds during navigation cannot be heard.
          gate = { token: mediaToken, at: Date.now(), ms };
          fade(0, 0);
          if (p.getPlayerState() === 1 || p.getPlayerState() === 3) p.pauseVideo();
          open(ask.id);
        }
      };
      // Across a skip the last song fades out first, as this player sounds one at a time, and the new one fades in.
      if (ms && wanted && !holding && !finished && p.getPlayerState() === 1) {
        queued = go;
        fade(0, ms, () => { if (queued === go) { queued = null; go(); watch(); } });
      } else {
        go();
      }
    } else if (ask.do === 'play') {
      // Playing a finished song again starts it over.
      if (finished && p.getVideoData()?.video_id === wanted) {
        finished = false;
        restartAt = Date.now();
        p.seekTo(0, true);
      }
      gate = null;
      holding = false;
      monitor(true);
      p.playVideo();
      fade(1, ask.fade);
    } else if (ask.do === 'pause') {
      // Reported as paused at once; the player itself pauses when the fade is over.
      gate = null;
      restartAt = 0;
      holding = true;
      fadeIn = 0;
      fade(0, ask.fade, () => {
        if (!holding) return;
        player()?.pauseVideo();
        monitor(false);
      });
    } else if (ask.do === 'seek') {
      initialPosition = null;
      p.seekTo(Number(ask.at) || 0, true);
    } else if (ask.do === 'volume') {
      level = Math.round(Math.max(0, Math.min(1, Number(ask.level) || 0)) * 100);
      p.setVolume(loudness());
      if (level > 0) p.unMute(); else p.mute();
    } else if (ask.do === 'stop') {
      fadingOutUntil = Date.now() + (Number(ask.fade) || 0);
      // Another engine has the next song; this one fades out under it, or stops at once.
      wanted = null;
      gate = null;
      restartAt = 0;
      fadeIn = 0;
      monitor(false);
      fade(0, ask.fade, () => { if (!wanted) player()?.pauseVideo(); });
    }
    watch();
  });

  function onMediaResource() {
    mediaToken++;
  }
  // The moment anything starts or stops, not a fifth of a second later.
  document.addEventListener('playing', watch, true);
  document.addEventListener('pause', watch, true);
  document.addEventListener('ended', watch, true);
  document.addEventListener('loadstart', onMediaResource, true);
  document.addEventListener('loadedmetadata', onMediaResource, true);
})();
