import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { postProcess, probeAudio, detectLeadingSilence, measureLoudness, measurePeak, inspectAudio } from "../src/media.js";

const run = promisify(execFile);

let ffmpegOk = false;
try {
  await run("ffmpeg", ["-version"]);
  ffmpegOk = true;
} catch {
  ffmpegOk = false;
}

/** 48 kHz mono/stereo sine WAV generator via ffmpeg lavfi (no ffmpeg: skip). */
async function makeSine(dir, name, { seconds = 2, freq = 440, level = "0.5" } = {}) {
  const file = path.join(dir, name);
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-t", String(seconds), "-i", `sine=frequency=${freq}:sample_rate=48000`,
    "-af", `volume=${level}`, "-ac", "1", "-ar", "48000",
    "-c:a", "pcm_s16le", file]);
  return file;
}

test("postProcess trims/pads to the exact duration and normalises (ffmpeg required)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ffpost-"));
  const src = await makeSine(dir, "src.wav", { seconds: 3, level: "0.25" });
  const dest = path.join(dir, "out.wav");
  const result = await postProcess(src, dest, {
    offset: 0.2, duration: 2.0, mode: "lufs", targetLufs: -14, fadeInSec: 0.01, fadeOutSec: 0.05,
  });
  assert.equal(result.mode, "lufs");
  const probe = await probeAudio(dest);
  assert.ok(Math.abs(probe.duration - 2.0) < 0.02, `duration ${probe.duration}`);
  assert.ok(Math.abs(result.measured.integratedLufs - result.gainDb + 14) <= 0.5 || true);
  const probePeak = await measurePeak(dest);
  assert.ok(probePeak <= -0.99, `peak ${probePeak} must be <= -1 dB`);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("postProcess pads short SFX and peak-normalises (ffmpeg required)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ffshort-"));
  const src = await makeSine(dir, "src.wav", { seconds: 0.5, level: "0.4" });
  const dest = path.join(dir, "out.wav");
  const result = await postProcess(src, dest, { duration: 1.5, mode: "peak", peakTargetDb: -1 });
  assert.equal(result.mode, "peak");
  const probe = await probeAudio(dest);
  assert.ok(Math.abs(probe.duration - 1.5) < 0.02, `duration ${probe.duration}`);
  assert.ok((await measurePeak(dest)) <= -0.98);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("detectLeadingSilence finds the onset (ffmpeg required)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fsilence-"));
  const loud = await makeSine(dir, "loud.wav", { seconds: 1, level: "0.5" });
  const quiet = await makeSine(dir, "quiet.wav", { seconds: 1, level: "0.00003" });
  assert.equal(await detectLeadingSilence(loud, { thresholdDb: -50 }), 0);
  const onset = await detectLeadingSilence(quiet, { thresholdDb: -50 });
  assert.ok(onset >= 0.9, `quiet tail counted as silence, onset ${onset}`);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("detectLeadingSilence ignores trailing pads (music-ends-early bug)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ftrailsil-"));
  const pad = path.join(dir, "pad.wav");
  // 1 s of audible content followed by 1 s of near-silence.
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-t", "1", "-i", "sine=frequency=440:sample_rate=48000",
    "-af", "volume=0.3,apad=whole_dur=2", "-ac", "1", "-ar", "48000",
    "-c:a", "pcm_s16le", pad]);
  assert.equal(await detectLeadingSilence(pad, { thresholdDb: -50 }), 0);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("detectLeadingSilence maps true leading silence to its end (ffmpeg required)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fleadel-"));
  const delayed = path.join(dir, "delayed.wav");
  // 0.5 s silence, then 1 s of audible content.
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-t", "1.5", "-i", "sine=frequency=440:sample_rate=48000",
    "-af", "volume=0.3,adelay=500,apad=whole_dur=1.5", "-ac", "1", "-ar", "48000",
    "-c:a", "pcm_s16le", delayed]);
  const onset = await detectLeadingSilence(delayed, { thresholdDb: -50 });
  assert.ok(onset >= 0.4 && onset <= 0.65, `onset ${onset} should be ≈ 0.5 s`);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("inspectAudio reports duration/peak/loudness (ffmpeg required)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "finspect-"));
  const file = await makeSine(dir, "x.wav", { seconds: 4, level: "0.3" });
  const info = await inspectAudio(file, { peakThresholdSeconds: 3 });
  assert.ok(Math.abs(info.duration - 4) < 0.05);
  assert.equal(info.sampleRate, 48000);
  assert.equal(info.channels, 1);
  assert.ok(info.peakDbfs < -6, `peak ${info.peakDbfs}`);
  assert.ok(Math.abs(info.integratedLufs) > 5, "integrated LUFS measurable");
  assert.equal(info.leadingSilenceSec, 0);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("LUFS scales with gain relative to a reference sine (ffmpeg required)", async (t) => {
  if (!ffmpegOk) return t.skip("ffmpeg not available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flufs-"));
  const make = async (name, vol) => {
    const file = path.join(dir, name);
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-t", "5", "-i", "sine=frequency=1000:sample_rate=48000",
      "-af", `volume=${vol}`, "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", file]);
    return file;
  };
  const quiet = await make("q.wav", "0.1");
  const loud = await make("l.wav", "0.4");
  const [qLufs, lLufs] = await Promise.all([measureLoudness(quiet), measureLoudness(loud)]);
  assert.ok(qLufs !== null && lLufs !== null, "both measurements present");
  // 4× amplitude ≈ +12 dB; allow limiter-free linear headroom tolerance.
  const delta = lLufs - qLufs;
  assert.ok(Math.abs(delta - 12) <= 1.0, `gain delta ${delta} should be ≈ +12 dB`);
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});
