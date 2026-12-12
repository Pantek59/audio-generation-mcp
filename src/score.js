/**
 * score.js — compact JSON score format for `render_score`.
 *
 * Design goals (from the brief): a language model must be able to write a
 * score without emitting every repeated note; section boundaries must land
 * exactly on the requested times; validation errors must name the faulty
 * field so the model can correct itself; the same score + SoundFont + software
 * must always render identically.
 *
 * Format:
 *   {
 *     "loop": false,                        // optional; reverb tail wraps
 *     "tracks": [                           // melodic + optional drum track
 *       {"name":"keys","preset":12,"volume":95,"pan":64,"reverb":45},
 *       {"name":"drums","drum":true,"volume":72}
 *     ],
 *     "sections": [
 *       {"seconds":7.3,"beats":14,          // tempo = 60 * beats / seconds
 *        "tracks":{"keys":{"pattern":"chords"},
 *                  "drums":{"events":[{"b":0,"notes":[36],"dur":1,"vel":62}]}}}
 *     ],
 *     "patterns": {
 *       "chords":{"len":4,"repeat":4,"events":[{"b":0,"notes":[64,67,71],"dur":4,"vel":52}]}
 *     },
 *     "accents": [
 *       {"t":7.3,"notes":[84,88,91],"dur":0.9,"vel":88,"track":"keys"}
 *     ]
 *   }
 *
 * Event fields: b = start in beats (relative to pattern cycle start),
 * notes = 1..8 MIDI pitches (>=2 = chord), dur = length in beats (accents:
 * seconds), vel = velocity 1..127. Track entries in a section are either a
 * named pattern reference ({"pattern":"x"}) or an inline pattern
 * ({"events":[...]}, one cycle spanning the whole section).
 *
 * The compiler emits one SMF track (format 0, 1920 ticks per beat) with one
 * set_tempo per section (µs/beat = seconds*1e6/beats), so a tick t inside
 * section i maps to wall time start_i + t/ppq * beatSeconds_i — boundaries
 * land exactly on the section.seconds grid; placements round with < 0.3 ms
 * error. Note-off events sort before note-on at the same tick (ORDER) so
 * retriggers behave. With loop=true the score is compiled twice (second pass
 * at +totalBeats ticks / +totalSeconds wall time) and the renderer trims
 * [total, 2*total) so the first pass's reverb tails wrap into the audible
 * copy — the reference explainer_score.py technique.
 */
export const PPQ = 1920;
const DRUM_CHANNEL = 9;
const MAX_SECTIONS = 64;
const MAX_PATTERNS = 64;
const MAX_EVENTS = 20000;
const MAX_ACCENTS = 64;
const MAX_TRACKS = 20;

export class ScoreError extends Error {
  constructor(errors) {
    super(errors.map((e) => `${e.field}: ${e.message}`).join("; "));
    this.name = "ScoreError";
    this.errors = errors;
  }
}

function isNum(x) {
  return typeof x === "number" && Number.isFinite(x);
}

function isInt(x) {
  return isNum(x) && Number.isInteger(x);
}

export function validateScore(score) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });

  if (!score || typeof score !== "object" || Array.isArray(score)) {
    return { ok: false, errors: [{ field: "score", message: "must be a JSON object" }] };
  }
  if (score.loop !== undefined && typeof score.loop !== "boolean") {
    err("loop", "must be true or false");
  }

  // ── tracks ──────────────────────────────────────────────────────────
  const tracks = score.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return { ok: false, errors: [{ field: "tracks", message: "must be a non-empty array" }] };
  }
  if (tracks.length > MAX_TRACKS) err("tracks", `max ${MAX_TRACKS} tracks`);
  const names = new Set();
  let drumSeen = false;
  let melodicCount = 0;
  for (const [i, t] of tracks.entries()) {
    const f = `tracks[${i}]`;
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      err(f, "must be an object");
      continue;
    }
    if (typeof t.name !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(t.name)) {
      err(`${f}.name`, 'must match [A-Za-z0-9_-]{1,32}');
      continue;
    }
    const lower = t.name.toLowerCase();
    if (names.has(lower)) {
      err(`${f}.name`, `duplicate track name "${t.name}"`);
    }
    names.add(lower);
    if (t.drum !== undefined && typeof t.drum !== "boolean") {
      err(`${f}.drum`, "must be true or false");
    }
    if (t.drum === true) {
      if (drumSeen) err(`${f}.drum`, "only one drum track is allowed (MIDI channel 10)");
      drumSeen = true;
    } else {
      melodicCount += 1;
      if (!isInt(t.preset) || t.preset < 0 || t.preset > 127) {
        err(`${f}.preset`, "General MIDI program number, integer 0..127");
      }
    }
    for (const [key, [lo, hi]] of Object.entries({ volume: [0, 127], pan: [0, 127], reverb: [0, 127] })) {
      if (t[key] !== undefined && (!isInt(t[key]) || t[key] < lo || t[key] > hi)) {
        err(`${f}.${key}`, `integer ${lo}..${hi}`);
      }
    }
  }
  if (melodicCount > 14) {
    err("tracks", "max 14 melodic tracks plus one drum track (16 MIDI channels)");
  }

  // ── sections ────────────────────────────────────────────────────────
  const sections = score.sections;
  if (!Array.isArray(sections) || sections.length === 0) {
    return { ok: false, errors: [{ field: "sections", message: "must be a non-empty array" }] };
  }
  if (sections.length > MAX_SECTIONS) err("sections", `max ${MAX_SECTIONS} sections`);
  let totalSeconds = 0;
  let eventCount = 0;
  const bounds = [];
  for (const [i, s] of sections.entries()) {
    const f = `sections[${i}]`;
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      err(f, "must be an object");
      continue;
    }
    if (!isNum(s.seconds) || s.seconds <= 0 || s.seconds > 600) {
      err(`${f}.seconds`, "positive number, max 600");
      continue;
    }
    if (!isInt(s.beats) || s.beats < 1 || s.beats > 512) {
      err(`${f}.beats`, "integer 1..512 (tempo = 60 * beats / seconds)");
      continue;
    }
    bounds.push({ index: i, start: totalSeconds, seconds: s.seconds, beats: s.beats });
    totalSeconds += s.seconds;
    if (totalSeconds > 3600) err(`${f}.seconds`, "total score exceeds 3600 seconds");
    const tf = s.tracks;
    if (!tf || typeof tf !== "object" || Array.isArray(tf)) {
      err(`${f}.tracks`, "must be an object of track-name -> pattern reference");
      continue;
    }
    for (const [name, entry] of Object.entries(tf)) {
      const tf2 = `${f}.tracks.${name}`;
      if (!names.has(name.toLowerCase())) {
        err(tf2, `unknown track "${name}" (defined: ${[...names].join(", ")})`);
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        err(tf2, "must be a pattern reference object");
        continue;
      }
      if (entry.pattern !== undefined) {
        if (typeof entry.pattern !== "string") {
          err(`${tf2}.pattern`, "must be a pattern name string");
        } else if (
          !score.patterns ||
          typeof score.patterns !== "object" ||
          !Object.keys(score.patterns).some((k) => k.toLowerCase() === entry.pattern.toLowerCase())
        ) {
          err(`${tf2}.pattern`, `unknown pattern "${entry.pattern}" (check "patterns")`);
        }
      } else {
        eventCount += validatePatternEvents(entry, tf2, s.beats, err);
      }
    }
  }

  // ── patterns ────────────────────────────────────────────────────────
  const pats = score.patterns;
  if (pats !== undefined) {
    if (!pats || typeof pats !== "object" || Array.isArray(pats)) {
      err("patterns", "must be an object");
    } else {
      const pkeys = Object.keys(pats);
      if (pkeys.length > MAX_PATTERNS) err("patterns", `max ${MAX_PATTERNS} patterns`);
      for (const name of pkeys) {
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
          err(`patterns[${JSON.stringify(name)}]`, 'pattern name must match [A-Za-z0-9_-]{1,32}');
          continue;
        }
        const p = pats[name];
        const f = `patterns.${name}`;
        if (!p || typeof p !== "object" || Array.isArray(p)) {
          err(f, "must be an object");
          continue;
        }
        if (!isNum(p.len) || p.len <= 0 || p.len > 512) {
          err(`${f}.len`, "positive number of beats per cycle, max 512");
          continue;
        }
        if (p.repeat !== undefined && (!isInt(p.repeat) || p.repeat < 1 || p.repeat > 512)) {
          err(`${f}.repeat`, "integer repeat count 1..512");
        }
        eventCount += validatePatternEvents(p, f, p.len, err);
      }
    }
  }

  if (eventCount > MAX_EVENTS) err("score", `more than ${MAX_EVENTS} note events`);

  // ── accents (absolute seconds) ──────────────────────────────────────
  const accents = score.accents;
  if (accents !== undefined && accents !== null) {
    if (!Array.isArray(accents)) {
      err("accents", "must be an array");
    } else {
      if (accents.length > MAX_ACCENTS) err("accents", `max ${MAX_ACCENTS} accents`);
      for (const [i, a] of accents.entries()) {
        const f = `accents[${i}]`;
        if (!a || typeof a !== "object" || Array.isArray(a)) {
          err(f, "must be an object");
          continue;
        }
        if (!isNum(a.t)) {
          err(`${f}.t`, "absolute time in seconds (number)");
        } else if (a.t < 0 || a.t >= totalSeconds) {
          err(`${f}.t`, `must be within [0, ${Math.round(totalSeconds * 100) / 100})`);
        }
        if (a.track !== undefined) {
          if (typeof a.track !== "string" || !names.has(a.track.toLowerCase())) {
            err(`${f}.track`, `unknown track "${a.track}" (defined: ${[...names].join(", ")})`);
          }
        }
        validateNotes(a.notes, `${f}.notes`, err);
        if (a.dur !== undefined && (!isNum(a.dur) || a.dur < 0.01 || a.dur > 30)) {
          err(`${f}.dur`, "duration in seconds, 0.01..30");
        }
        if (a.vel !== undefined && (!isInt(a.vel) || a.vel < 1 || a.vel > 127)) {
          err(`${f}.vel`, "velocity 1..127");
        }
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors, totalSeconds };
  return { ok: true, errors: [], totalSeconds, totalBeats: bounds.reduce((n, b) => n + b.beats, 0) };
}

function validateNotes(notes, field, err) {
  if (!Array.isArray(notes) || notes.length < 1 || notes.length > 8) {
    err(field, "array of 1..8 MIDI pitches");
    return;
  }
  for (const [i, n] of notes.entries()) {
    if (!isInt(n) || n < 0 || n > 127) {
      err(`${field}[${i}]`, "MIDI pitch 0..127");
      break;
    }
  }
}

/** Validate one pattern object's events; returns the event count. */
function validatePatternEvents(pattern, field, len, err) {
  const events = pattern.events;
  if (!Array.isArray(events)) {
    err(`${field}.events`, "must be an array");
    return 0;
  }
  let count = 0;
  for (const [i, e] of events.entries()) {
    const f = `${field}.events[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      err(f, "must be an object");
      continue;
    }
    count += 1;
    if (!isNum(e.b) || e.b < 0) {
      err(`${f}.b`, "start position in beats, >= 0");
    } else if (e.b >= len) {
      err(`${f}.b`, `must be within [0, ${len}) (cycle length)`);
    }
    validateNotes(e.notes, `${f}.notes`, err);
    if (!isNum(e.dur) || e.dur <= 0 || e.dur > 128) {
      err(`${f}.dur`, "duration in beats, > 0 and <= 128");
    }
    if (e.vel !== undefined && (!isInt(e.vel) || e.vel < 1 || e.vel > 127)) {
      err(`${f}.vel`, "velocity 1..127");
    }
  }
  return count;
}

// ── SMF writing ──────────────────────────────────────────────────────────

function varLen(value) {
  const out = [value & 0x7f];
  value = Math.floor(value / 128);
  while (value > 0) {
    out.unshift((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  return out;
}

const ORDER = { tempo: 0, control: 1, off: 2, on: 3 };

/**
 * Compile a score object to a single-track Standard MIDI File buffer.
 * Throws ScoreError when validation fails.
 */
export function compileScore(score, { tailSeconds = 4 } = {}) {
  const v = validateScore(score);
  if (!v.ok) throw new ScoreError(v.errors);

  const sections = score.sections;
  const bounds = [];
  let totalSeconds = 0;
  let totalBeats = 0;
  for (const s of sections) {
    bounds.push({
      start: totalSeconds,
      startTicks: totalBeats * PPQ,
      seconds: s.seconds,
      beats: s.beats,
      beatSeconds: s.seconds / s.beats,
    });
    totalSeconds += s.seconds;
    totalBeats += s.beats;
  }

  // Channel assignment: melodic tracks get 0..8 then 10..15 (ch 10 reserved
  // for drums), the drum track always gets channel 10 (index 9).
  const channels = new Map();
  let melodicIndex = 0;
  for (const t of score.tracks) {
    const lower = t.name.toLowerCase();
    if (t.drum === true) {
      channels.set(lower, DRUM_CHANNEL);
    } else {
      if (melodicIndex === DRUM_CHANNEL) melodicIndex += 1;
      channels.set(lower, melodicIndex);
      melodicIndex += 1;
    }
  }

  const passes = score.loop === true ? 2 : 1;
  const events = [];
  const push = (tick, order, bytes) => events.push({ tick, order, bytes });

  for (let pass = 0; pass < passes; pass += 1) {
    const passTickOffset = pass * totalBeats * PPQ;

    // Program change + mixer state at the start of every pass.
    for (const t of score.tracks) {
      const ch = channels.get(t.name.toLowerCase());
      const nib = ch << 4;
      push(passTickOffset, ORDER.control, [nib | 0xc0, t.drum === true ? 0 : (t.preset & 0x7f)]);
      push(passTickOffset, ORDER.control, [nib | 0xb0, 7, t.volume ?? 90]);
      push(passTickOffset, ORDER.control, [nib | 0xb0, 10, t.pan ?? 64]);
      push(passTickOffset, ORDER.control, [nib | 0xb0, 91, t.reverb ?? 40]);
    }

    // Section tempos: each section's beats take exactly its seconds.
    for (const b of bounds) {
      push(passTickOffset + b.startTicks, ORDER.tempo,
        metaTempo(Math.round((1e6 * b.seconds) / b.beats)));
    }

    for (const [si, s] of sections.entries()) {
      const bound = bounds[si];
      const startTick = passTickOffset + bound.startTicks;
      for (const [name, entry] of Object.entries(s.tracks || {})) {
        const ch = channels.get(name.toLowerCase());
        if (ch === undefined) continue;
        const nib = ch << 4;
        if (typeof entry.pattern === "string") {
          const p = Object.entries(score.patterns).find(
            ([k]) => k.toLowerCase() === entry.pattern.toLowerCase()
          )[1];
          emitPattern(push, p, nib, startTick, bound);
        } else if (Array.isArray(entry.events)) {
          emitPattern(push, { len: bound.beats, repeat: 1, events: entry.events }, nib, startTick, bound);
        }
      }
    }

    // Accents: absolute seconds -> the containing section's beat grid.
    for (const a of score.accents || []) {
      const lower = (a.track || score.tracks[0].name).toLowerCase();
      const ch = channels.get(lower);
      if (ch === undefined) continue;
      const nib = ch << 4;
      const bound = lookupSection(bounds, a.t);
      const rel = a.t - bound.start;
      const tick = passTickOffset + bound.startTicks + Math.round((rel / bound.beatSeconds) * PPQ);
      const durTicks = Math.max(1, Math.round((a.dur ?? 1) / bound.beatSeconds * PPQ));
      for (const pitch of a.notes) {
        push(tick, ORDER.on, [nib | 0x90, pitch & 0x7f, a.vel ?? 90]);
        push(tick + durTicks, ORDER.off, [nib | 0x80, pitch & 0x7f, 0]);
      }
    }
  }

  events.sort((x, y) => (x.tick - y.tick) || (x.order - y.order));
  // Reverb tail: extend the file past the last event by emitting a final
  // tempo event, so FluidSynth keeps rendering while tails decay (loop mode
  // trims them back to [total, 2*total); plain mode trims to total).
  const lastTempo = Math.round((1e6 * bounds[bounds.length - 1].seconds) / bounds[bounds.length - 1].beats);
  const tailTicks = Math.max(1, Math.ceil(tailSeconds * PPQ));
  events.push({ tick: passes * totalBeats * PPQ + tailTicks, order: ORDER.tempo, bytes: metaTempo(lastTempo) });
  let lastTick = 0;
  const trackBytes = [];
  for (const e of events) {
    for (const d of varLen(e.tick - lastTick)) trackBytes.push(d);
    lastTick = e.tick;
    for (const byte of e.bytes) trackBytes.push(byte);
  }
  for (const byte of varLen(0)) trackBytes.push(byte); // delta 0 for EOT
  trackBytes.push(0xff, 0x2f, 0x00);

  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
    0x00, 0x00, 0x00, 0x01,
    (PPQ >> 8) & 0xff, PPQ & 0xff,
  ]);
  const trackHeader = Buffer.from([
    0x4d, 0x54, 0x72, 0x6b,
    (trackBytes.length >> 24) & 0xff,
    (trackBytes.length >> 16) & 0xff,
    (trackBytes.length >> 8) & 0xff,
    trackBytes.length & 0xff,
  ]);
  return Buffer.concat([header, trackHeader, Buffer.from(trackBytes)]);
}

// push(nib, kind, ...) helper used above via closure — small wrapper object:
function metaTempo(usPerQuarter) {
  return [0xff, 0x51, 0x03, (usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff];
}

function emitPattern(push, pattern, nib, sectionStartTick, bound) {
  const len = pattern.len ?? bound.beats;
  const repeat = Math.max(1, pattern.repeat ?? 1);
  const events = Array.isArray(pattern.events) ? pattern.events : [];
  for (let c = 0; c < repeat; c += 1) {
    const cycleOffset = Math.round(c * len * PPQ);
    for (const e of events) {
      const tick = sectionStartTick + cycleOffset + Math.round(e.b * PPQ);
      const durTicks = Math.max(1, Math.round(e.dur * PPQ));
      for (const pitch of e.notes) {
        push(tick, ORDER.on, [nib | 0x90, pitch & 0x7f, e.vel ?? 80]);
        push(tick + durTicks, ORDER.off, [nib | 0x80, pitch & 0x7f, 0]);
      }
    }
  }
}

function lookupSection(bounds, t) {
  for (const b of bounds) {
    if (t < b.start + b.seconds) return b;
  }
  return bounds[bounds.length - 1];
}

/**
 * Minimal SMF reader for tests and the timing check: parse a single-track
 * (format 0) MIDI written by compileScore. Returns { ppq, events } where
 * tempo events carry microsPerQuarter and note events { tick, type, channel,
 * pitch, vel }.
 */
export function parseMidi(buffer) {
  if (buffer.length < 14 || buffer.toString("latin1", 0, 4) !== "MThd") {
    throw new Error("not a MIDI file");
  }
  const format = buffer.readUInt16BE(8);
  const ntrks = buffer.readUInt16BE(10);
  const ppq = buffer.readUInt16BE(12);
  if (format !== 0 || ntrks !== 1) throw new Error("expected format 0 single-track MIDI");
  let pos = 14;
  if (buffer.toString("latin1", pos, pos + 4) !== "MTrk") throw new Error("missing MTrk");
  const len = buffer.readUInt32BE(pos + 4);
  pos += 8;
  const end = pos + len;
  const events = [];
  let tick = 0;
  while (pos < end) {
    let delta = 0;
    for (;;) {
      const b = buffer[pos++];
      delta = (delta << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    tick += delta;
    const status = buffer[pos];
    if (status === 0xff) {
      pos += 1;
      const meta = buffer[pos++];
      let mlen = 0;
      for (;;) {
        const b = buffer[pos++];
        mlen = (mlen << 7) | (b & 0x7f);
        if ((b & 0x80) === 0) break;
      }
      const data = buffer.subarray(pos, pos + mlen);
      pos += mlen;
      if (meta === 0x51 && mlen === 3) {
        events.push({ tick, type: "tempo", microsPerQuarter: (data[0] << 16) | (data[1] << 8) | data[2] });
      }
      continue;
    }
    if (status < 0x80) throw new Error("running status not expected");
    const hi = status & 0xf0;
    const channel = status & 0x0f;
    if (hi === 0x90 || hi === 0x80) {
      const pitch = buffer[pos + 1];
      const vel = buffer[pos + 2];
      events.push({ tick, type: hi === 0x90 && vel > 0 ? "on" : "off", channel, pitch, vel });
      pos += 3;
    } else if (hi === 0xb0 || hi === 0xa0 || hi === 0xe0) {
      pos += 3;
    } else if (hi === 0xc0 || hi === 0xd0) {
      pos += 2;
    } else {
      throw new Error(`unexpected status 0x${status.toString(16)}`);
    }
  }
  return { ppq, events };
}
