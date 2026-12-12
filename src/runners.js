/**
 * runners.js — job runners for the three heavy tools.
 *
 * render_score:   JSON score → MIDI (score.js) → FluidSynth WAV → ffmpeg
 *                 mastering → <project>/assets/audio/<slug>-<hex>.wav.
 * generate_music: ACE-Step 1.5 (ComfyUI) → FLAC/WAV → ffmpeg mastering →
 *                 same publishing.
 * generate_sfx:   Stable Audio 3 (ComfyUI), same tail, plus leading-silence
 *                 trim so data-start lands on the audible onset.
 *
 * All runners receive { signal, workspace, log, spawn } from the job queue;
 * every child process goes through spawn so cancellation kills it.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileScore, validateScore, ScoreError } from "./score.js";
import { renderMidi, postProcess, detectLeadingSilence, probeAudio } from "./media.js";
import {
  resolveProjectDir,
  publishAudioOutput,
  validateAudioName,
} from "./paths.js";
import { getComfyConfig, createComfyClient } from "./comfyui.js";
import {
  loadWorkflowTemplate,
  buildAceStepWorkflow,
  buildStableAudioWorkflow,
  getWorkflowConfig,
} from "./workflows.js";
import { listSoundFontFiles } from "./sf2.js";

const ACE_KEYS = [
  ...["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"]
    .flatMap((root) => [`${root} major`, `${root} minor`]),
];
const MAX_PROMPT_CHARS = 4000;
const MAX_LYRICS_CHARS = 16000;
const MAX_SCORE_BYTES = 2 * 1024 * 1024;

// ── shared helpers ───────────────────────────────────────────────────────

async function tempRenderDir(jobId) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `audio-mcp-${jobId.slice(0, 8)}-`));
  return dir;
}

async function readForPublish(file, { maxBytes, jobId, signal }) {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) throw new Error("Rendered audio vanished before publication");
  if (stat.size > maxBytes) throw new Error(`Rendered audio exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB output limit`);
  const bytes = Buffer.alloc(stat.size);
  const handle = await fs.open(file, "r");
  try {
    if (signal?.aborted) throw signal.reason || new Error("Job canceled");
    await handle.read(bytes, 0, stat.size, 0);
  } finally {
    await handle.close().catch(() => {});
  }
  return bytes;
}

function requireProject(params, workspace) {
  const project = String(params.project || "").trim();
  if (!project) throw new Error('Parameter "project" is required (a HyperFrames project name)');
  return project;
}

/** Accept inline JSON strings as well as decoded objects for `score`. */
export function parseScoreParam(raw) {
  let score = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) throw new Error("Parameter \"score\": empty string — pass the JSON score object");
    if (text.length > MAX_SCORE_BYTES) throw new Error(`Parameter "score": exceeds the ${Math.round(MAX_SCORE_BYTES / 1024)} KB limit`);
    try {
      score = JSON.parse(text);
    } catch (error) {
      throw new Error(`Parameter "score": is not valid JSON (${error.message})`);
    }
  }
  if (!score || typeof score !== "object" || Array.isArray(score)) {
    throw new Error('Parameter "score": must be the JSON score object (see the tool description)');
  }
  return score;
}

export async function resolveSoundfont(config, requested) {
  const wanted = String(requested || config.defaultSoundfont || "").trim();
  const dirs = [config.soundfontDir, config.builtinSoundfontDir];
  const available = [];
  for (const dir of dirs) {
    const files = await listSoundFontFiles(dir);
    for (const f of files) {
      available.push({ ...f, dir });
      if (f.name.toLowerCase() === wanted.toLowerCase() && !/[/\\]/.test(wanted)) {
        return { path: path.join(dir, f.name), name: f.name };
      }
    }
  }
  const names = [...new Map(available.map((a) => [`${a.dir}/${a.name}`, a])).values()].map((a) => a.name);
  if (!wanted || /[/\\]/.test(wanted)) {
    throw new Error(`soundfont must be one of the mounted font names${names.length ? `: ${names.join(", ")}` : " (no SoundFonts found — check AUDIO_SOUNDFONT_DIR / the image)"}`);
  }
  throw new Error(`soundfont "${wanted}" is not available${names.length ? ` (installed: ${names.join(", ")})` : " (no SoundFonts found — check AUDIO_SOUNDFONT_DIR / the image)"}`);
}

// ── parameter validation (used by tools before enqueue, and by runners) ──

export function validateMusicParams(params, config) {
  const prompt = String(params.prompt || "").trim();
  if (!prompt) throw new Error('Parameter "prompt" is required (music description/tags)');
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`Parameter "prompt": exceeds the ${MAX_PROMPT_CHARS}-character limit`);
  const duration = typeof params.duration === "number" && params.duration > 0 ? params.duration : 30;
  if (duration < 5 || duration > config.musicDurationMax) {
    throw new Error(`Parameter "duration": must be between 5 and ${config.musicDurationMax} seconds`);
  }
  const bpm = Number.isInteger(params.bpm) ? params.bpm : 120;
  if (bpm < 10 || bpm > 300) throw new Error('Parameter "bpm": must be an integer 10..300');
  if (params.key !== undefined && !ACE_KEYS.includes(params.key)) {
    throw new Error(`Parameter "key": must be an ACE-Step key like "C major" or "A minor" (got ${JSON.stringify(params.key)})`);
  }
  const instrumental = params.instrumental === undefined ? true : params.instrumental === true;
  const lyrics = String(params.lyrics || "").trim();
  if (lyrics.length > MAX_LYRICS_CHARS) throw new Error(`Parameter "lyrics": exceeds the ${MAX_LYRICS_CHARS}-character limit`);
  const seed = normalizedSeed(params.seed);
  return {
    prompt,
    lyrics: instrumental ? "" : lyrics,
    instrumental,
    seed,
    bpm,
    duration,
    keyscale: params.key,
  };
}

export function validateSfxParams(params, config) {
  const prompt = String(params.prompt || "").trim();
  if (!prompt) throw new Error('Parameter "prompt" is required (effect/ambience description)');
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`Parameter "prompt": exceeds the ${MAX_PROMPT_CHARS}-character limit`);
  const duration = typeof params.duration === "number" && params.duration > 0 ? params.duration : 10;
  if (duration < 0.5 || duration > config.sfxDurationMax) {
    throw new Error(`Parameter "duration": must be between 0.5 and ${config.sfxDurationMax} seconds`);
  }
  const model = params.model === undefined ? "small" : params.model;
  if (model !== "small" && model !== "medium") {
    throw new Error('Parameter "model": must be "small" (short SFX) or "medium" (longer ambience)');
  }
  const seed = normalizedSeed(params.seed);
  const seconds = Math.min(Math.max(1, duration), model === "small" ? Math.min(47, config.sfxDurationMax) : config.sfxDurationMax);
  return {
    prompt,
    negativePrompt: typeof params.negative_prompt === "string" ? params.negative_prompt : "",
    seed,
    seconds,
    duration,
    model,
  };
}

function normalizedSeed(seed) {
  return Number.isInteger(seed) && seed >= 0 ? seed % (2 ** 53) : Math.floor(Math.random() * (2 ** 31));
}

async function publishRendered({ config, projectDir, name, ext, renderedFile, jobId, signal, extraData }) {
  const bytes = await readForPublish(renderedFile, { maxBytes: config.maxOutputBytes, jobId, signal });
  const published = await publishAudioOutput({
    workspace: config.workspace,
    projectReal: projectDir.projectReal,
    name,
    extension: ext,
    bytes,
    jobId,
    signal,
  });
  const probe = await probeAudio(published.path, { signal, ffprobe: config.ffprobe });
  await fs.unlink(renderedFile).catch(() => {});
  return {
    artifacts: [published.projectPath],
    data: {
      file: published.projectPath,
      bytes: probe.size,
      duration: probe.duration,
      sampleRate: probe.sampleRate,
      channels: probe.channels,
      ...extraData,
    },
  };
}

// ── render_score ─────────────────────────────────────────────────────────

export function createRenderScoreRunner({ config } = {}) {
  return async (job, { workspace, signal, log, spawn } = {}) => {
    const params = job.params || {};
    const project = requireProject(params, workspace);
    const projectDir = await resolveProjectDir(config.workspace, project);
    const score = parseScoreParam(params.score);
    const validation = validateScore(score);
    if (!validation.ok) throw new ScoreError(validation.errors);
    const soundfont = await resolveSoundfont(config, params.soundfont);
    const name = validateAudioName(typeof params.name === "string" && params.name.trim() ? path.posix.parse(params.name.trim().replace(/\.(wav|mp3)$/i, "")).name : "score");
    const loop = score.loop === true;

    const dir = await tempRenderDir(job.id);
    const midiFile = path.join(dir, "score.mid");
    const rawFile = path.join(dir, "raw.wav");
    const outFile = path.join(dir, "out.wav");
    try {
      const midi = compileScore(score, { tailSeconds: config.tailSeconds });
      await fs.writeFile(midiFile, midi, { signal });
      log(`rendering score (${score.sections.length} section(s), ${soundfont.name}${loop ? ", loop" : ""})`);
      await renderMidi(midiFile, soundfont.path, rawFile, {
        gainDb: config.fluidsynthGain,
        rate: 48000,
        spawnFn: spawn,
        signal,
        fluidsynth: config.fluidsynth,
        timeoutMs: config.fluidsynthTimeoutMs,
      });
      const offset = loop ? validation.totalSeconds : 0;
      const mastered = await postProcess(rawFile, outFile, {
        offset,
        duration: validation.totalSeconds,
        mode: "lufs",
        targetLufs: config.targetLufs,
        peakTargetDb: config.peakTargetDb,
        fadeInSec: config.fadeInSec,
        fadeOutSec: config.fadeOutSec,
        spawnFn: spawn,
        signal,
        ffmpeg: config.ffmpeg,
      });
      log(`mastered: ${mastered.mode} gain ${mastered.gainDb} dB`);
      return await publishRendered({ config, projectDir, name, ext: ".wav", renderedFile: outFile, jobId: job.id, signal, extraData: {
        soundfont: soundfont.name,
        loop,
        normalise: mastered,
      } });
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

// ── ComfyUI generation (shared) ──────────────────────────────────────────

async function generateViaComfy({
  config, job, runnerParams, ctx, kind,
}) {
  const { workspace, signal, log, spawn } = ctx;
  const project = requireProject(runnerParams, workspace);
  const projectDir = await resolveProjectDir(config.workspace, project);
  const name = validateAudioName(typeof runnerParams.name === "string" && runnerParams.name.trim()
    ? path.posix.parse(runnerParams.name.trim()).name
    : kind === "generate_music" ? "music" : "sfx");

  const comfy = getComfyConfig();
  if (!comfy.baseUrl) {
    throw new Error("ComfyUI is not configured: set COMFYUI_BASE_URL (check comfyui_status)");
  }
  const client = createComfyClient(comfy);
  const wfConfig = getWorkflowConfig();
  const template = kind === "generate_music"
    ? await loadWorkflowTemplate(wfConfig.aceStepWorkflowJson, "ace-step-1.5.json", "ACE-Step")
    : await loadWorkflowTemplate(wfConfig.stableAudioWorkflowJson, "stable-audio-3.json", "Stable Audio");
  const workflow = kind === "generate_music"
    ? buildAceStepWorkflow(template, runnerParams)
    : buildStableAudioWorkflow(template, runnerParams);
  if (signal?.aborted) throw signal.reason || new Error("Job canceled");

  const promptId = await client.submitWorkflow({ workflow, signal });
  // Remember the ComfyUI prompt id on the job record: cancellation must
  // remove/interrupt exactly this prompt and nothing else (shared queue
  // with Fish Audio TTS). The index.js "finished" listener acts on it.
  job.comfyPromptId = promptId;
  log(`ComfyUI prompt ${promptId}`);
  const outputs = await client.waitForCompletion({ promptId, signal });

  const audioItems = [];
  for (const nodeOutput of Object.values(outputs)) {
    if (nodeOutput && Array.isArray(nodeOutput.audio)) audioItems.push(...nodeOutput.audio);
  }
  if (audioItems.length === 0) throw new Error("ComfyUI workflow produced no audio output");
  const produced = audioItems[0];
  if (typeof produced?.filename !== "string" || !produced.filename) {
    throw new Error("ComfyUI workflow returned an unnamed audio output");
  }
  const audio = await client.fetchOutput({
    filename: produced.filename,
    subfolder: produced.subfolder,
    type: produced.type,
    maxBytes: config.maxOutputBytes,
    signal,
  });
  const magic4 = audio.slice(0, 4).toString("ascii");
  if (magic4 !== "fLaC" && magic4 !== "RIFF") {
    throw new Error(`ComfyUI produced an unsupported audio format for "${produced.filename}"`);
  }
  if (signal?.aborted) throw signal.reason || new Error("Job canceled");

  const extension = magic4 === "fLaC" ? ".flac" : ".wav";
  const dir = await tempRenderDir(job.id);
  const sourceFile = path.join(dir, `source${extension}`);
  const outFile = path.join(dir, "out.wav");
  try {
    await fs.writeFile(sourceFile, audio, { signal });
    let offset = 0;
    let leadingSilence = 0;
    if (kind === "generate_sfx") {
      leadingSilence = await detectLeadingSilence(sourceFile, {
        thresholdDb: config.silenceThresholdDb,
        spawnFn: spawn, signal, ffmpeg: config.ffmpeg,
      });
      // Trim only a real leading block that ends before most of the file
      // (a fully-silent or late-ending block means the file itself is the
      // problem — keep it so the error stays visible). 5 ms pre-roll keeps
      // the very first transient unclipped.
      if (Number.isFinite(leadingSilence) && leadingSilence > 0 && leadingSilence < runnerParams.duration * 0.75) {
        offset = Math.max(0, leadingSilence - 0.005);
        log(`leading silence ${leadingSilence.toFixed(3)} s, trimming from ${offset.toFixed(3)} s`);
      } else {
        if (!Number.isFinite(leadingSilence)) leadingSilence = 0;
        log(`no leading block to trim (detected onset ${Number.isFinite(leadingSilence) ? leadingSilence.toFixed(3) : "end"})`);
      }
    }
    const mastered = await postProcess(sourceFile, outFile, {
      offset,
      duration: runnerParams.duration,
      mode: "auto",
      targetLufs: config.targetLufs,
      targetSfxLufs: config.targetSfxLufs,
      peakTargetDb: config.peakTargetDb,
      fadeInSec: config.fadeInSec,
      fadeOutSec: config.fadeOutSec,
      isSfx: kind === "generate_sfx",
      peakThresholdSeconds: config.peakThresholdSeconds,
      spawnFn: spawn,
      signal,
      ffmpeg: config.ffmpeg,
    });
    log(`mastered: ${mastered.mode} gain ${mastered.gainDb} dB`);
    const out = await publishRendered({ config, projectDir, name, ext: ".wav", renderedFile: outFile, jobId: job.id, signal, extraData: {
      seed: runnerParams.seed,
      model: kind === "generate_sfx" ? runnerParams.model : undefined,
      prompt: kind === "generate_music" ? runnerParams.prompt : undefined,
      leadingSilenceSec: leadingSilence,
      normalise: mastered,
      comfyFilename: produced.filename,
    } });
    return { artifacts: out.artifacts, data: out.data };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function createGenerateMusicRunner({ config } = {}) {
  return async (job, ctx) => {
    const params = job.params || {};
    return generateViaComfy({
      config,
      job,
      ctx,
      kind: "generate_music",
      runnerParams: {
        project: params.project,
        name: params.name,
        ...validateMusicParams(params, config),
      },
    });
  };
}

export function createGenerateSfxRunner({ config } = {}) {
  return async (job, ctx) => {
    const params = job.params || {};
    return generateViaComfy({
      config,
      job,
      ctx,
      kind: "generate_sfx",
      runnerParams: {
        project: params.project,
        name: params.name,
        ...validateSfxParams(params, config),
      },
    });
  };
}
