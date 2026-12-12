/**
 * config.js — central environment parsing for the audio MCP server.
 * Grouped so `index.js` and the runners share one source of truth; every
 * value is overridable through the environment (documented in README.md).
 */
import path from "node:path";

function int(value, fallback, { min = 1, max = 2 ** 31 } = {}) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function float(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function loadConfig(env = process.env) {
  const workspace = path.resolve(env.AUDIO_WORKSPACE || env.HF_WORKSPACE || "/data/projects");
  return {
    version: null, // set from package.json by index.js
    workspace,
    jobsDir: path.resolve(env.AUDIO_JOBS_DIR || "/data/jobs"),
    jobConcurrency: int(env.AUDIO_JOB_CONCURRENCY, 1, { min: 1, max: 16 }),
    jobTailLines: int(env.AUDIO_JOB_TAIL_LINES, 200, { min: 20 }),
    waitMaxMs: int(env.AUDIO_WAIT_MAX_MS || env.HF_WAIT_MAX_MS, 600000),

    // Job timeouts per tool kind
    timeoutMs: {
      render_score: int(env.AUDIO_SCORE_TIMEOUT_MS, 600000, { min: 10000 }),
      generate_music: int(env.AUDIO_MUSIC_TIMEOUT_MS, 1500000, { min: 10000 }),
      generate_sfx: int(env.AUDIO_SFX_TIMEOUT_MS, 900000, { min: 10000 }),
    },

    // Audio toolchain
    ffmpeg: env.AUDIO_FFMPEG_EXECUTABLE || "ffmpeg",
    ffprobe: env.AUDIO_FFPROBE_EXECUTABLE || "ffprobe",
    fluidsynth: env.AUDIO_FLUIDSYNTH_EXECUTABLE || "fluidsynth",
    fluidsynthGain: float(env.AUDIO_FLUIDSYNTH_GAIN, 0.6, { min: 0.01, max: 10 }),
    fluidsynthTimeoutMs: int(env.AUDIO_FLUIDSYNTH_TIMEOUT_MS, 600000, { min: 10000 }),
    // Reverb tail appended beyond the MIDI end before trimming (loop mode
    // wraps it; plain mode trims it away).
    tailSeconds: float(env.AUDIO_TAIL_SECONDS, 4, { min: 0.5, max: 30 }),

    // Mastering
    targetLufs: float(env.AUDIO_TARGET_LUFS, -14, { min: -40, max: -1 }),
    targetSfxLufs: float(env.AUDIO_TARGET_SFX_LUFS, -16, { min: -40, max: -1 }),
    peakTargetDb: float(env.AUDIO_PEAK_TARGET_DB, -1, { min: -12, max: -0.1 }),
    fadeInSec: float(env.AUDIO_FADE_IN_SECONDS, 0.01, { min: 0, max: 2 }),
    fadeOutSec: float(env.AUDIO_FADE_OUT_SECONDS, 0.05, { min: 0, max: 5 }),
    peakThresholdSeconds: float(env.AUDIO_PEAK_THRESHOLD_SECONDS, 3, { min: 0.5, max: 60 }),
    silenceThresholdDb: float(env.AUDIO_SILENCE_THRESHOLD_DB, -50, { min: -90, max: -10 }),

    // SoundFonts: the pinned GeneralUser GS ships in the image; further
    // fonts mount into AUDIO_SOUNDFONT_DIR.
    builtinSoundfontDir: env.AUDIO_BUILTIN_SOUNDFONT_DIR || "/opt/soundfonts",
    soundfontDir: env.AUDIO_SOUNDFONT_DIR || "/data/soundfonts",
    defaultSoundfont: env.AUDIO_SOUNDFONT || "GeneralUser-GS.sf2",
    maxOutputBytes: int(env.AUDIO_MAX_OUTPUT_BYTES, 512 * 1024 * 1024, { min: 1024 }),

    // Generation ranges (tool input caps)
    musicDurationMax: float(env.AUDIO_MUSIC_DURATION_MAX, 600, { min: 1, max: 1000 }),
    sfxDurationMax: float(env.AUDIO_SFX_DURATION_MAX, 180, { min: 1, max: 1000 }),
  };
}
