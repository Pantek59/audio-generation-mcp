import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AudioJobQueue } from "../src/jobs.js";
import { loadConfig } from "../src/config.js";
import { createRenderScoreRunner } from "../src/runners.js";
import { listSoundFontFiles } from "../src/sf2.js";

const run = promisify(execFile);

// The brief's acceptance fixture — accents must land within 20 ms on the
// section boundaries (7.3 s, 16.0 s, 24.5 s) of a 30.0 s render. This test
// needs FluidSynth + a SoundFont (both present in the Docker image; skipped
// in environments without them — the MIDI-level timing test covers the
// same fixture everywhere).
const FOUR_SECTIONS = {
  loop: false,
  tracks: [
    { name: "keys", preset: 12, volume: 95, pan: 64, reverb: 45 },
    { name: "bass", preset: 33, volume: 82, pan: 64 },
    { name: "pad", preset: 89, volume: 58 },
    { name: "marimba", preset: 12, volume: 90, pan: 82 },
    { name: "drums", drum: true, volume: 72 },
  ],
  sections: [
    {
      seconds: 7.3, beats: 14,
      tracks: {
        keys: { pattern: "chords" },
        bass: { pattern: "bass" },
        pad: { events: [{ b: 0, notes: [64, 67, 71], dur: 14, vel: 40 }] },
        marimba: { pattern: "marimba" },
        drums: { pattern: "beat" },
      },
    },
    { seconds: 8.7, beats: 16, tracks: { keys: { pattern: "chords" }, bass: { pattern: "bass" }, marimba: { pattern: "marimba" }, drums: { pattern: "beat" } } },
    { seconds: 8.5, beats: 16, tracks: { keys: { pattern: "chords" }, bass: { pattern: "bass" }, marimba: { pattern: "marimba" }, drums: { pattern: "beat" } } },
    { seconds: 5.5, beats: 10, tracks: { keys: { pattern: "chords" }, bass: { pattern: "bass" }, marimba: { pattern: "marimba" }, drums: { pattern: "beat" } } },
  ],
  patterns: {
    chords: { len: 4, repeat: 4, events: [{ b: 0, notes: [64, 67, 71], dur: 3.9, vel: 52 }] },
    bass: { len: 2, repeat: 8, events: [
      { b: 0, notes: [48], dur: 1.9, vel: 78 },
      { b: 1, notes: [43], dur: 0.9, vel: 62 },
    ] },
    marimba: { len: 2, repeat: 8, events: [
      { b: 0, notes: [76], dur: 0.35, vel: 64 },
      { b: 0.5, notes: [79], dur: 0.35, vel: 58 },
      { b: 1.5, notes: [72], dur: 0.35, vel: 54 },
    ] },
    beat: { len: 2, repeat: 8, events: [
      { b: 0, notes: [36, 42], dur: 0.1, vel: 66 },
      { b: 0.5, notes: [38], dur: 0.1, vel: 52 },
      { b: 1, notes: [70], dur: 0.1, vel: 50 },
      { b: 1.5, notes: [38], dur: 0.1, vel: 48 },
    ] },
  },
  accents: [
    { t: 0.05, notes: [84], dur: 0.9, vel: 88, track: "keys" },
    { t: 7.3, notes: [88], dur: 0.9, vel: 88, track: "keys" },
    { t: 16.0, notes: [91], dur: 0.9, vel: 88, track: "keys" },
    { t: 24.5, notes: [86], dur: 0.9, vel: 88, track: "keys" },
  ],
};

async function fluidsynthAvailable() {
  try {
    await run(process.env.AUDIO_FLUIDSYNTH_EXECUTABLE || "fluidsynth", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

async function soundfontAvailable(config) {
  for (const dir of [config.soundfontDir, config.builtinSoundfontDir]) {
    const files = await listSoundFontFiles(dir);
    if (files.length > 0) return true;
  }
  return false;
}

test("render_score renders the four-section acceptance score end-to-end", async (t) => {
  if (!(await fluidsynthAvailable())) return t.skip("fluidsynth not installed in this environment");
  const config = loadConfig();
  if (!(await soundfontAvailable(config))) return t.skip("no SoundFont mounted");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "render-e2e-"));
  await fs.mkdir(path.join(tmp, "demo", "assets", "audio"), { recursive: true });
  const queue = new AudioJobQueue({ workspace: tmp, jobsDir: path.join(tmp, "jobs"), concurrency: 1, defaultTimeoutMs: 120000 });
  queue.registerRunner("render_score", createRenderScoreRunner({ config: { ...config, workspace: tmp, timeoutMs: { ...config.timeoutMs, render_score: 120000 } } }));
  await queue.ready;
  const rec = queue.enqueue({
    kind: "render_score",
    project: "demo",
    params: { project: "demo", score: FOUR_SECTIONS, soundfont: undefined, name: "score30" },
    timeoutMs: 120000,
  });
  const after = await queue.waitFor(rec.id, 180000);
  assert.equal(after.status, "succeeded", (after.error || "") + "\n" + (after.tail || []).join("\n"));
  assert.match(after.data.file, /^assets\/audio\/score30-[a-f0-9]{4}\.wav$/);
  assert.ok(Math.abs(after.data.duration - 30.0) < 0.08, `duration ${after.data.duration}`);
  assert.equal(after.data.loop, false);
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("loop mode produces exactly the requested length (fluidsynth required)", async (t) => {
  if (!(await fluidsynthAvailable())) return t.skip("fluidsynth not installed in this environment");
  const config = loadConfig();
  if (!(await soundfontAvailable(config))) return t.skip("no SoundFont mounted");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "render-loop-"));
  await fs.mkdir(path.join(tmp, "demo", "assets", "audio"), { recursive: true });
  const score = { ...FOUR_SECTIONS, loop: true };
  const queue = new AudioJobQueue({ workspace: tmp, jobsDir: path.join(tmp, "jobs"), concurrency: 1, defaultTimeoutMs: 120000 });
  queue.registerRunner("render_score", createRenderScoreRunner({ config: { ...config, workspace: tmp } }));
  await queue.ready;
  const rec = queue.enqueue({ kind: "render_score", project: "demo", params: { project: "demo", score, name: "loop" }, timeoutMs: 120000 });
  const after = await queue.waitFor(rec.id, 180000);
  assert.equal(after.status, "succeeded", (after.error || "") + "\n" + (after.tail || []).join("\n"));
  assert.ok(Math.abs(after.data.duration - 30.0) < 0.08, `duration ${after.data.duration}`);
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});
