/**
 * media.js — audio toolchain glue, all local binaries, no cloud calls:
 *   - FluidSynth renders a compiled MIDI to WAV (deterministic: fixed gain,
 *     sample rate, single synth core).
 *   - ffmpeg post chain: trim/pad to the exact requested duration, optional
 *     leading-silence trim, loudness normalisation (EBU R128 integrated LUFS
 *     via a measurement pass + a fixed `volume` gain — sample-accurate, no
 *     filter latency), a -1 dB sample-peak limiter with latency compensation,
 *     and short fades to avoid clicks.
 *   - inspect: duration, peak, integrated loudness, leading-silence offset.
 *
 * Why not `loudnorm` for the render_score path: the loudnorm filter runs
 * through a resampler that can shift content and resamples to 192 kHz
 * internally; accents must stay within ±20 ms of the requested times, so we
 * measure LUFS with ebur128 (no latency) and apply a pure gain instead.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

export const DEFAULT_DB_CONFIG = {
  ffmpeg: process.env.AUDIO_FFMPEG_EXECUTABLE || "ffmpeg",
  ffprobe: process.env.AUDIO_FFPROBE_EXECUTABLE || "ffprobe",
  fluidsynth: process.env.AUDIO_FLUIDSYNTH_EXECUTABLE || "fluidsynth",
};

function dbConfig(overrides = {}) {
  const merged = { ...DEFAULT_DB_CONFIG };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && value !== null && String(value).trim() !== "") merged[key] = value;
  }
  return merged;
}
function nullDevice() {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

function num3(value) {
  return (Math.round(value * 1000) / 1000).toFixed(3);
}

// ── probing ──────────────────────────────────────────────────────────────

export async function probeAudio(file, { spawnFn, signal, ffprobe, timeoutMs = 60000 } = {}) {
  const cfg = dbConfig({ ffprobe });
  const result = await import("./proc.js").then((m) => m.runProc({
    spawnFn,
    command: cfg.ffprobe,
    args: ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
    timeoutMs,
    signal,
  }));
  if (result.code !== 0) {
    throw new Error(`ffprobe failed (code ${result.code}): ${lastLines(result.stderr)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error("ffprobe returned malformed JSON");
  }
  const stream = (parsed.streams || []).find((s) => s.codec_type === "audio");
  if (!stream) throw new Error("no audio stream in file");
  return {
    duration: Math.max(Number(stream.duration) || Number(parsed.format?.duration) || 0, 0),
    sampleRate: Number(stream.sample_rate) || null,
    channels: Number(stream.channels) || null,
    codec: stream.codec_name || null,
    bitRate: Number(parsed.format?.bit_rate) || null,
    size: Number(parsed.format?.size) || null,
  };
}

// ── analysis ─────────────────────────────────────────────────────────────

async function runFilter(file, filter, { spawnFn, signal, ffmpeg, timeoutMs = 300000, extraArgs = [] } = {}) {
  const cfg = dbConfig({ ffmpeg });
  return import("./proc.js").then((m) => m.runProc({
    spawnFn,
    command: cfg.ffmpeg,
    args: ["-hide_banner", "-nostdin", "-loglevel", "info", "-i", file, "-filter:a", filter, "-f", "null", nullDevice(), ...extraArgs],
    timeoutMs,
    signal,
  }));
}

function parseEbur128(stderr) {
  const matches = [...stderr.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)];
  if (matches.length === 0) return null;
  return Number(matches[matches.length - 1][1]);
}

function parseMaxVolume(stderr) {
  const m = /[Mm]ax_volume:\s*(?:(-?\d+(?:\.\d+)?)|(-inf))\s*dB/.exec(stderr);
  if (!m) return null;
  return m[2] ? -Infinity : Number(m[1]);
}

/** Integrated loudness (LUFS) of a (time-sliced) range; null when silent. */
export async function measureLoudness(file, { offset = 0, duration, spawnFn, signal, ffmpeg, timeoutMs = 300000 } = {}) {
  const parts = [];
  if (offset > 0 || duration != null) {
    parts.push("atrim=" + (offset || 0) + ":" + (duration != null ? num3(offset + duration) : "9000"),
      "asetpts=PTS-STARTPTS");
  }
  parts.push("ebur128");
  const result = await runFilter(file, parts.join(","), { spawnFn, signal, ffmpeg, timeoutMs });
  return parseEbur128(result.stderr);
}

/** Sample peak (dBFS) of a (time-sliced) range; -Infinity for silence. */
export async function measurePeak(file, { offset = 0, duration, spawnFn, signal, ffmpeg, timeoutMs = 300000 } = {}) {
  const parts = [];
  if (offset > 0 || duration != null) {
    parts.push("atrim=" + (offset || 0) + ":" + (duration != null ? num3(offset + duration) : "9000"),
      "asetpts=PTS-STARTPTS");
  }
  parts.push("volumedetect");
  const result = await runFilter(file, parts.join(","), { spawnFn, signal, ffmpeg, timeoutMs });
  const peak = parseMaxVolume(result.stderr);
  if (peak === null) throw new Error("could not determine audio peak (volumedetect output missing)");
  return peak;
}

/**
 * Leading silence = a silence block that starts at (effectively) 0 seconds;
 * the onset is where that block ends. Trailing silences (music that ends
 * early, padded tails) do NOT count — a first silence_end mid-file is not a
 * leading block. Returns 0 when the file starts loud.
 */
export async function detectLeadingSilence(file, { thresholdDb = -50, startEpsilon = 0.001, spawnFn, signal, ffmpeg, timeoutMs = 300000 } = {}) {
  const result = await runFilter(file, `silencedetect=noise=${thresholdDb}dB:d=0.01`, { spawnFn, signal, ffmpeg, timeoutMs });
  const starts = [...result.stderr.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const ends = [...result.stderr.matchAll(/silence_end:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  if (starts.length === 0 || starts[0] > startEpsilon) return 0;
  // A leading block may have no silence_end inside a fully silent file
  // (silence_end is emitted only when audio returns above the threshold or
  // the input ends); fall back to the file end in that case.
  return ends.length > 0 ? ends[0] : Infinity;
}

// ── post chain ───────────────────────────────────────────────────────────

/**
 * Post-process one audio file to the final WAV:
 *   atrim(start → start+duration), gain (LUFS or peak target), -1 dB
 *   limiter (latency-compensated), resample 48 kHz stereo, pad/clamp to the
 *   exact duration, short fades.
 *
 * mode "lufs":   measure ebur128 on the sliced range; gain = target - I.
 * mode "peak":   gain = peakTarget - maxVolume.
 * mode "auto":   LUFS when the sliced range is >= peakThresholdSeconds,
 *                else peak (per the brief: short effects are tuned by peak).
 * `offset` trims leading material (loop wrap point or SFX silence onset).
 */
export async function postProcess(file, dest, {
  offset = 0,
  duration,
  mode = "auto",
  targetLufs = -14,
  targetSfxLufs = -16,
  peakTargetDb = -1,
  limitDb = -1,
  fadeInSec = 0.01,
  fadeOutSec = 0.05,
  isSfx = false,
  peakThresholdSeconds = 3,
  rate = 48000,
  spawnFn,
  signal,
  ffmpeg,
  timeoutMs = 300000,
} = {}) {
  if (!(duration > 0)) throw new Error("postProcess needs a positive duration");
  const cfg = dbConfig({ ffmpeg });
  const loudnessMeasure = measureLoudness(file, { offset, duration, spawnFn, signal, ffmpeg, timeoutMs }).catch(() => null);
  const peakMeasure = measurePeak(file, { offset, duration, spawnFn, signal, ffmpeg, timeoutMs: timeoutMs });

  const [loudness, peak] = await Promise.all([loudnessMeasure, peakMeasure]);
  const effective = mode === "auto" ? (duration >= peakThresholdSeconds ? "lufs" : "peak") : mode;
  let gainDb;
  if (effective === "lufs" && loudness !== null) {
    const target = isSfx ? targetSfxLufs : targetLufs;
    gainDb = target - loudness;
  } else if (Number.isFinite(peak)) {
    gainDb = peakTargetDb - peak;
    if (!Number.isFinite(gainDb)) gainDb = 0;
  } else {
    gainDb = 0;
  }
  gainDb = Math.max(-60, Math.min(36, Math.round(gainDb * 100) / 100));

  const limitLin = Math.pow(10, limitDb / 20);
  const fadeOut = Math.min(fadeOutSec, Math.max(0.005, duration * 0.25));
  const fadeIn = Math.min(fadeInSec, Math.max(0, duration * 0.25));
  const chain = [
    "atrim=" + num3(offset) + ":" + num3(offset + duration),
    "asetpts=PTS-STARTPTS",
    "volume=" + gainDb + "dB",
    "alimiter=limit=" + limitLin.toFixed(4) + ":attack=5:release=50:level=false:latency=1",
    "aresample=" + rate + ":resampler=swr",
    "pan=stereo|FL<FL+0.707*FC|FR<FR+0.707*FC",
    "apad",
    "atrim=0:" + num3(duration),
    "asetpts=PTS-STARTPTS",
  ];
  if (fadeIn > 0.001) chain.push("afade=t=in:st=0:d=" + num3(fadeIn));
  if (fadeOut > 0.001) chain.push("afade=t=out:st=" + num3(Math.max(0, duration - fadeOut)) + ":d=" + num3(fadeOut));

  await fs.mkdir(path.dirname(dest), { recursive: true });
  const result = await import("./proc.js").then((m) => m.runProc({
    spawnFn,
    command: cfg.ffmpeg,
    args: [
      "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
      "-i", file,
      "-filter:a", chain.join(","),
      "-map_metadata", "-1", "-vn", "-sn",
      "-acodec", "pcm_s16le", "-ar", String(rate), "-ac", "2",
      dest,
    ],
    timeoutMs,
    signal,
  }));
  if (result.code !== 0) {
    throw new Error(`ffmpeg post-processing failed (code ${result.code}): ${lastLines(result.stderr)}`);
  }
  return {
    measured: { integratedLufs: loudness, peakDbfs: peak },
    gainDb,
    mode: effective === "lufs" && loudness !== null ? "lufs" : "peak",
    duration,
    fadeInSec: fadeIn,
    fadeOutSec: fadeOut,
  };
}

// ── FluidSynth rendering ─────────────────────────────────────────────────

/**
 * Render a MIDI file to WAV with FluidSynth. Deterministic given the same
 * MIDI, SoundFont, gain, rate and FluidSynth build: fixed gain, single core,
 * default reverb/chorus.
 */
export async function renderMidi(midiFile, soundfontFile, dest, {
  gainDb = 0.6,
  rate = 48000,
  spawnFn,
  signal,
  fluidsynth,
  timeoutMs = 600000,
} = {}) {
  const cfg = dbConfig({ fluidsynth });
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const result = await import("./proc.js").then((m) => m.runProc({
    spawnFn,
    command: cfg.fluidsynth,
    args: [
      "-ni",
      "-g", String(gainDb),
      "-r", String(rate),
      "-o", "synth.cpu-cores=1",
      "-F", dest,
      soundfontFile,
      midiFile,
    ],
    timeoutMs,
    signal,
  }));
  if (result.code !== 0) {
    throw new Error(`FluidSynth rendering failed (code ${result.code}): ${lastLines(result.stderr)}`);
  }
  await fs.access(dest);
  return dest;
}

// ── inspect ──────────────────────────────────────────────────────────────

/**
 * Full inspection for the inspect_audio tool. LUFS is only reported for
 * files at least `peakThresholdSeconds` long (short effects are peak-driven).
 */
export async function inspectAudio(file, {
  peakThresholdSeconds = 3,
  silenceThresholdDb = -50,
  spawnFn,
  signal,
} = {}) {
  const probe = await probeAudio(file, { spawnFn, signal });
  const [peak, loudness, silence] = await Promise.all([
    measurePeak(file, { spawnFn, signal }).catch((e) => { throw new Error(`peak measurement failed: ${e.message}`); }),
    probe.duration >= peakThresholdSeconds
      ? measureLoudness(file, { spawnFn, signal }).catch(() => null)
      : Promise.resolve(null),
    detectLeadingSilence(file, { thresholdDb: silenceThresholdDb, spawnFn, signal }).catch(() => null),
  ]);
  return {
    duration: probe.duration,
    sampleRate: probe.sampleRate,
    channels: probe.channels,
    codec: probe.codec,
    sizeBytes: probe.size,
    peakDbfs: peak,
    integratedLufs: loudness,
    leadingSilenceSec: silence ?? 0,
  };
}

function lastLines(text, count = 3) {
  return String(text || "").trim().split(/\r?\n/).slice(-count).join(" | ").slice(0, 800);
}
