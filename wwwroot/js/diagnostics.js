// Session only. Never store song metadata, URLs or account identifiers.
let enabled = false, current, drift, previous;
const sdkEvents = [];
const samples = [];
export const active = () => enabled;
export function toggle() {
  enabled = !enabled;
  samples.length = sdkEvents.length = 0;
  current = drift = previous = null;
}
export function begin(source, autoplay, trigger = 'manual', fadeMs = 0, instant = false) {
  current = enabled && autoplay ? {
    source, trigger, fadeMs, instant, first: !previous, switchFrom: previous && previous !== source ? previous : null,
    at: performance.now(), stalls: 0,
  } : null;
}

// Bind callbacks to one attempt. The SDK may signal playback before the HTTP request completes.
export function sdkEvent(kind) {
  if (!enabled) return;
  sdkEvents.push({ kind, elapsedMs: current ? Math.round(performance.now() - current.at) : null });
  if (sdkEvents.length > 100) sdkEvents.shift();
}

export function spotifyTiming() {
  const sample = current;
  if (!sample) return null;
  const timing = sample.spotify = { sdkLoadMs: 0, authMs: 0, connectMs: 0, requestMs: 0, requests: 0 };
  timing.probes = [];
  return {
    probe(state, action) {
      timing.probes.push({ afterMs: Math.round(performance.now() - sample.at), state, action });
    },
    async measure(key, work) {
      const start = performance.now();
      try { return await work(); }
      finally {
        timing[key] += performance.now() - start;
        if (key === 'requestMs') {
          timing.requests++;
          sample.responseAt = performance.now();
        }
      }
    },
  };
}
export function stage(engine, cache) {
  if (!current || current.ms != null) return;
  Object.assign(current, { engine, cache, setup: performance.now() - current.at });
}
export function mediaReady() {
  if (current?.setup != null && current.ms == null && current.data == null)
    current.data = performance.now() - current.at;
}
export function waiting() { if (current?.ms != null) current.stalls++; }
export function offset(seconds) { if (enabled) drift = Math.abs(seconds * 1000); }
export function playing() {
  if (!current || current.ms != null) return;
  current.ms = performance.now() - current.at;
  previous = current.source;
  samples.push(current);
  if (samples.length > 100) samples.shift();
}
export function summary() {
  if (!enabled) return 'Measure playback locally for this session. Turning this off clears the readings.';
  const startup = performance.getEntriesByName('tint-view')[0]?.startTime;
  const lines = [startup ? 'First view ' + Math.round(startup) + ' ms' : 'Starting'];
  if (drift != null) lines.push('Jam difference ' + Math.round(drift) + ' ms');
  const last = samples.at(-1);
  if (!last) return lines.join(' · ') + ' · Play a song to measure startup.';
  const { medianMs, p95Ms } = statistics();
  lines.push((last.engine || last.source) + ' ' + Math.round(last.ms) + ' ms');
  if (last.setup != null) lines.push('setup ' + Math.round(last.setup) + ' ms', 'until playing ' + Math.round(last.ms-last.setup) + ' ms');
  if (last.data != null) lines.push('first data after setup ' + Math.round(last.data-last.setup) + ' ms');
  lines.push(last.trigger, last.first ? 'first measured start' : last.switchFrom ? 'from ' + last.switchFrom : 'same service');
  if (last.instant) lines.push('short skip fade');
  else if (last.fadeMs) lines.push('fade ' + last.fadeMs + ' ms');
  if (last.spotify) {
    const s = last.spotify;
    if (s.probes.length) lines.push('startup checks ' + s.probes.length);
    lines.push('SDK load ' + Math.round(s.sdkLoadMs) + ' ms', 'auth ' + Math.round(s.authMs) + ' ms',
      'connect ' + Math.round(s.connectMs) + ' ms', 'play request ' + Math.round(s.requestMs) + ' ms');
    if (last.responseAt != null) lines.push('SDK after response ' + Math.max(0, Math.round(last.at + last.ms - last.responseAt)) + ' ms');
  }
  if (last.cache) lines.push(last.cache);
  const urls = samples.filter(s => s.engine === 'yt-dlp' && s.cache);
  if (urls.length) lines.push('URLs reused ' + urls.filter(s => s.cache === 'URL reused').length + '/' + urls.length);
  lines.push('stalls ' + last.stalls, samples.length + ' starts', 'median ' + medianMs + ' ms', 'p95 ' + p95Ms + ' ms');
  return lines.join(' · ');
}


function statistics() {
  if (!samples.length) return { starts: 0, medianMs: null, p95Ms: null };
  const times = samples.map(s => s.ms).sort((a,b) => a-b);
  const pct = p => Math.round(times[Math.ceil(p * times.length)-1]);
  return { starts: times.length, medianMs: pct(.5), p95Ms: pct(.95) };
}

export function report() {
  if (!enabled || (!samples.length && !sdkEvents.length)) return null;
  const ms = n => n == null ? null : Math.round(n);
  return {
    spotifyEvents: sdkEvents.map(event => ({ ...event })),
    format: 'tint-diagnostics-v3', exportedAt: new Date().toISOString(),
    firstViewMs: ms(performance.getEntriesByName('tint-view')[0]?.startTime),
    lastJamDifferenceMs: ms(drift),
    ...statistics(),
    samples: samples.map(s => ({
      source: s.source, engine: s.engine || s.source, cache: s.cache || null,
      trigger: s.trigger, firstInMeasurement: s.first, switchedFrom: s.switchFrom, fadeMs: s.fadeMs, shortSkip: s.instant,
      spotify: s.spotify ? {
        ...Object.fromEntries(Object.entries(s.spotify).filter(([k]) => k !== 'probes').map(([k,v]) => [k, ms(v)])),
        probes: s.spotify.probes.map(p => ({ ...p })),
        sdkAfterResponseMs: s.responseAt == null ? null : ms(Math.max(0, s.at + s.ms - s.responseAt)),
        playingBeforeResponse: s.responseAt == null ? null : s.at + s.ms < s.responseAt,
      } : null,
      startMs: ms(s.ms), setupMs: ms(s.setup),
      untilPlayingMs: s.setup == null ? null : ms(s.ms - s.setup),
      firstDataAfterSetupMs: s.data == null ? null : ms(s.data - s.setup),
      stalls: s.stalls,
    })),
  };
}
