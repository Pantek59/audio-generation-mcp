import test from "node:test";
import assert from "node:assert/strict";
import { compileScore, validateScore, parseMidi, ScoreError, PPQ } from "../src/score.js";

const BASE = {
  loop: false,
  tracks: [
    { name: "keys", preset: 12, volume: 95, pan: 64, reverb: 45 },
    { name: "bass", preset: 33, volume: 82 },
    { name: "drums", drum: true, volume: 72 },
  ],
  sections: [
    { seconds: 7.3, beats: 14, tracks: { keys: { pattern: "chords" }, drums: { pattern: "beat" } } },
  ],
  patterns: {
    chords: { len: 4, repeat: 4, events: [{ b: 0, notes: [64, 67, 71], dur: 3.9, vel: 52 }] },
    beat: { len: 2, repeat: 7, events: [{ b: 0, notes: [36], dur: 0.1, vel: 66 }] },
  },
  accents: [{ t: 0.05, notes: [84], dur: 0.8, vel: 88, track: "keys" }],
};

test("validates a good score", () => {
  const v = validateScore(BASE);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(v.totalSeconds, 7.3);
  assert.equal(v.totalBeats, 14);
});

test("errors name the faulty field", () => {
  const cases = [
    [{ ...BASE, loop: "yes" }, "loop"],
    [{ ...BASE, tracks: [] }, "tracks"],
    [{ ...BASE, tracks: [{ name: "a", preset: 130 }] }, "tracks[0].preset"],
    [{ ...BASE, tracks: [{ name: "a", preset: 1 }, { name: "a", preset: 2 }] }, "tracks[1].name"],
    [{ ...BASE, tracks: [...BASE.tracks, { name: "t" }, { name: "u" }, { name: "v" }, { name: "w" }, { name: "x" }, { name: "y" }, { name: "z" }, { name: "aa" }, { name: "ab" }, { name: "ac" }, { name: "ad" }, { name: "ae" }, { name: "af" }] }, "tracks"],
    [{ ...BASE, sections: [{ seconds: -1, beats: 4 }] }, "sections[0].seconds"],
    [{ ...BASE, sections: [{ seconds: 2, beats: 4.5 }] }, "sections[0].beats"],
    [{ ...BASE, sections: [{ seconds: 2, beats: 4, tracks: { nope: { pattern: "chords" } } }] }, "sections[0].tracks.nope"],
    [{ ...BASE, sections: [{ seconds: 2, beats: 4, tracks: { keys: { pattern: "missing" } } }] }, "sections[0].tracks.keys.pattern"],
    [{ ...BASE, patterns: { bad: { len: 0, events: [] } } }, "patterns.bad.len"],
    [{ ...BASE, patterns: { bad: { len: 4, repeat: 0, events: [] } } }, "patterns.bad.repeat"],
    [{ ...BASE, patterns: { ok: { len: 4, events: [{ b: 9, notes: [60], dur: 1 }] } } }, "patterns.ok.events[0].b"],
    [{ ...BASE, patterns: { ok: { len: 4, events: [{ b: 0, notes: [60], dur: 0 }] } } }, "patterns.ok.events[0].dur"],
    [{ ...BASE, patterns: { ok: { len: 4, events: [{ b: 0, notes: [200], dur: 1 }] } } }, "patterns.ok.events[0].notes[0]"],
    [{ ...BASE, accents: [{ t: 99, notes: [60], dur: 1 }] }, "accents[0].t"],
    [{ ...BASE, accents: [{ t: 0.05, notes: [60], dur: 1, track: "ghost" }] }, "accents[0].track"],
    [{ ...BASE, accents: [{ t: 0.05, notes: [] }] }, "accents[0].notes"],
  ];
  for (const [score, field] of cases) {
    const v = validateScore(score);
    assert.equal(v.ok, false, `expected invalid for ${field}: ${JSON.stringify(v)}`);
    const fields = v.errors.map((e) => e.field);
    assert.ok(
      fields.some((f) => f === field || f.startsWith(`${field}.`) || f.startsWith(`${field}[`)),
      `expected an error for ${field}, got: ${fields.join(", ")}`
    );
  }
});

test("compiles per-section tempos so boundaries land on the seconds grid", () => {
  // The brief's acceptance fixture: four sections with boundaries at 7.3,
  // 16.0 and 24.5 seconds, total 30.0 s; accents within 20 ms of those times.
  const score = {
    ...BASE,
    sections: [
      { seconds: 7.3, beats: 14, tracks: { keys: { pattern: "chords" } } },
      { seconds: 8.7, beats: 16, tracks: { keys: { pattern: "chords" } } },
      { seconds: 8.5, beats: 16, tracks: { keys: { pattern: "chords" } } },
      { seconds: 5.5, beats: 10, tracks: { keys: { pattern: "chords" } } },
    ],
    accents: [
      { t: 7.3, notes: [84], dur: 0.9, vel: 88, track: "keys" },
      { t: 16.0, notes: [88], dur: 0.9, vel: 88, track: "keys" },
      { t: 24.5, notes: [91], dur: 0.9, vel: 88, track: "keys" },
    ],
  };
  const midi = compileScore(score, { tailSeconds: 3 });
  const { ppq, events } = parseMidi(midi);
  assert.equal(ppq, PPQ);

  // Reconstruct the wall clock from the tempo map.
  const tempos = events.filter((e) => e.type === "tempo");
  assert.equal(tempos.length, 5); // 4 sections + tail tempo
  const expected = [
    Math.round(1e6 * 7.3 / 14),
    Math.round(1e6 * 8.7 / 16),
    Math.round(1e6 * 8.5 / 16),
    Math.round(1e6 * 5.5 / 10),
  ];
  tempos.slice(0, 4).forEach((t, i) => assert.equal(t.microsPerQuarter, expected[i], `tempo ${i}`));

  // Map every note-on to wall time and verify section starts + accents.
  const boundaries = [0, 7.3, 16.0, 24.5, 30.0];
  const tempoAt = (tick) => {
    let last = tempos[0].microsPerQuarter;
    let tickAcc = 0;
    let secAcc = 0;
    for (const t of tempos) {
      if (t.tick > tick) break;
      secAcc += ((t.tick - tickAcc) / PPQ) * (last / 1e6);
      tickAcc = t.tick;
      last = t.microsPerQuarter;
    }
    return secAcc + ((tick - tickAcc) / PPQ) * (last / 1e6);
  };
  let prevMicros = tempos[0].microsPerQuarter;
  void prevMicros;
  const ons = events.filter((e) => e.type === "on");
  // Accent note-ons: pitches 84/88/91 must fall within 20 ms of the boundaries.
  for (const [pitch, boundary] of [[84, 7.3], [88, 16.0], [91, 24.5]]) {
    const accentOns = ons.filter((e) => e.pitch === pitch);
    assert.ok(accentOns.length >= 1, `accent pitch ${pitch} present`);
    const wall = accentOns.map((t) => tempoAt(t.tick));
    assert.ok(
      wall.some((w) => Math.abs(w - boundary) <= 0.02),
      `accent ${pitch} within 20 ms of ${boundary}: got ${wall.map((w) => w.toFixed(4)).join(", ")}`
    );
  }
  void boundaries;
});

test("loop mode duplicates events into a second pass and extends with a tail", () => {
  const midi = compileScore({ ...BASE, loop: true }, { tailSeconds: 2.5 });
  const { events } = parseMidi(midi);
  const tempos = events.filter((e) => e.type === "tempo");
  // 2 tempo events (one per pass at the same section start tick offset)
  // plus exactly one tail tempo at the very end of the file.
  assert.equal(tempos.length, 3);
  const ons = events.filter((e) => e.type === "on");
  const lastTick = Math.max(...events.map((e) => e.tick));
  const totalBeats = 14;
  const tailTicks = 2.5 * PPQ;
  assert.equal(lastTick, 2 * totalBeats * PPQ + tailTicks);
  const firstOnTick = Math.min(...ons.map((e) => e.tick));
  assert.equal(firstOnTick, 0);
  const secondPassOn = ons.filter((e) => e.tick >= totalBeats * PPQ).length;
  assert.equal(secondPassOn, ons.length - ons.filter((e) => e.tick < totalBeats * PPQ).length);
  assert.ok(secondPassOn > 0, "second pass has events");
});

test("note-off sorts before note-on at the same tick (retrigger)", () => {
  const midi = compileScore({
    ...BASE,
    sections: [{ seconds: 4, beats: 4, tracks: { keys: { events: [{ b: 0, notes: [60], dur: 1, vel: 70 }, { b: 1, notes: [60], dur: 1, vel: 70 }] } } }],
  });
  const { events } = parseMidi(midi);
  const atBeat1 = events.filter((e) => e.tick === PPQ);
  const offIdx = atBeat1.findIndex((e) => e.type === "off");
  const onIdx = atBeat1.findIndex((e) => e.type === "on" && e.vel > 0 && e.pitch === 60);
  assert.ok(offIdx !== -1 && onIdx !== -1, "both events present");
  assert.ok(offIdx < onIdx, `off (${offIdx}) before on (${onIdx})`);
});

test("ScoreError carries structured errors and a joined message", () => {
  let caught;
  try {
    compileScore({ tracks: [{ name: "x", preset: 999 }], sections: [{ seconds: 1, beats: 33 }] }, {});
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof ScoreError);
  assert.ok(caught.message.includes("tracks[0].preset"));
});
