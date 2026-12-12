/**
 * workflows.js — loads the two built-in API-format ComfyUI workflow templates
 * (ACE-Step 1.5 for music, Stable Audio 3 for SFX/ambience), validates their
 * shape, injects per-job widgets and reports required model availability for
 * `comfyui_status`. Custom templates replace the built-ins via
 * ACE_STEP_WORKFLOW_JSON / STABLE_AUDIO_WORKFLOW_JSON (paths to API-format
 * workflow JSON, same injection contract — the built-in workflow override
 * also permits ACE-Step XL variants later).
 *
 * Injection is type-safe: only existing widgets of matching type are set, so
 * custom workflows keep their linked inputs intact.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_WORKFLOW_BYTES = 1024 * 1024;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_WORKFLOWS = path.join(HERE, "..", "workflows");

export function getWorkflowConfig(env = process.env) {
  return {
    aceStepWorkflowJson: String(env.ACE_STEP_WORKFLOW_JSON || "").trim(),
    stableAudioWorkflowJson: String(env.STABLE_AUDIO_WORKFLOW_JSON || "").trim(),
    // Widget overrides (applied to matching widgets in either template):
    aceStepCheckpoint: String(env.ACE_STEP_CHECKPOINT || "ace_step_1.5_turbo_aio.safetensors").trim(),
    aceSteps: positiveInt(env.ACE_STEP_STEPS, 8),
    aceCfg: positiveFloat(env.ACE_CFG, 1),
    aceShift: positiveFloat(env.ACE_SHIFT, 3),
    stableAudioCheckpoint: String(env.STABLE_AUDIO_CHECKPOINT_MEDIUM || env.STABLE_AUDIO_CHECKPOINT || "stable_audio_3_medium.safetensors").trim(),
    stableAudioCheckpointSmall: String(env.STABLE_AUDIO_CHECKPOINT_SMALL || "stable_audio_3_small_sfx.safetensors").trim(),
    stableAudioClip: String(env.STABLE_AUDIO_CLIP || "t5gemma_b_b_ul2.safetensors").trim(),
    sa3Steps: positiveInt(env.SA3_STEPS, 50),
    sa3Cfg: positiveFloat(env.SA3_CFG, 7),
  };
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveFloat(value, fallback) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// ── template loading ─────────────────────────────────────────────────────

export async function loadWorkflowTemplate(configPath, builtinName, what) {
  const source = configPath || path.join(BUILTIN_WORKFLOWS, builtinName);
  let raw;
  try {
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > MAX_WORKFLOW_BYTES) {
      throw new Error("missing, not a regular file, or larger than 1 MiB");
    }
    raw = await fs.readFile(source, "utf8");
  } catch (error) {
    throw new Error(`${what} workflow template is unusable (${source}): ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${what} workflow template must contain valid ComfyUI API-format workflow JSON`);
  }
  return validateTemplate(parsed, what);
}

export function validateTemplate(template, what) {
  if (!template || typeof template !== "object" || Array.isArray(template)) {
    throw new Error(`${what} workflow must be a ComfyUI API-format workflow object`);
  }
  for (const node of Object.values(template)) {
    if (!node || typeof node !== "object" || typeof node.class_type !== "string") {
      throw new Error(`${what} workflow nodes must each define a class_type string`);
    }
  }
  return template;
}

function find(template, predicate) {
  for (const node of Object.values(template)) {
    if (node && typeof node === "object" && predicate(node)) return node;
  }
  return null;
}

function isStr(node, name) {
  return node.inputs && typeof node.inputs[name] === "string";
}

function isNum(node, name) {
  return node.inputs && (typeof node.inputs[name] === "number" || typeof node.inputs[name] === "string") &&
    !Array.isArray(node.inputs[name]);
}

// ── ACE-Step 1.5 ─────────────────────────────────────────────────────────

export function buildAceStepWorkflow(template, { prompt, lyrics, instrumental, seed, bpm, duration, keyscale }, env = process.env) {
  const cfg = getWorkflowConfig(env);
  const workflow = structuredClone(template);
  const loader = find(workflow, (n) => n.class_type === "CheckpointLoaderSimple" && isStr(n, "ckpt_name")) ??
    find(workflow, (n) => (n.class_type === "UNETLoader" || n.class_type === "CheckpointLoaderSimple"));
  const samplerNode = find(workflow, (n) => /^KSampler/.test(n.class_type));
  const encodeNode = find(workflow, (n) => n.class_type === "TextEncodeAceStepAudio1.5" || n.class_type === "TextEncodeAceStepAudio");
  const latentNode = find(workflow, (n) => n.class_type === "EmptyAceStep1.5LatentAudio" || n.class_type === "EmptyAceStepLatentAudio");
  const shiftNode = find(workflow, (n) => n.class_type === "ModelSamplingAuraFlow" && isNum(n, "shift"));
  const saveNode = find(workflow, (n) => n.class_type === "SaveAudio" || n.class_type === "SaveAudioAdvanced");
  if (!loader || !samplerNode || !encodeNode || !latentNode || !saveNode) {
    throw new Error(
      "ACE-Step workflow must contain a model loader, TextEncodeAceStepAudio1.5, " +
      "an EmptyAceStep*LatentAudio node, a KSampler and a SaveAudio node"
    );
  }
  if (loader.class_type === "CheckpointLoaderSimple" && isStr(loader, "ckpt_name")) {
    loader.inputs.ckpt_name = cfg.aceStepCheckpoint;
  }
  if (shiftNode) shiftNode.inputs.shift = cfg.aceShift;
  const tags = prompt.trim();
  encodeNode.inputs.tags = instrumental && isStr(encodeNode, "lyrics") && !lyrics.trim()
    ? prependTag(tags, "instrumental")
    : tags;
  if (isStr(encodeNode, "lyrics")) encodeNode.inputs.lyrics = lyrics.trim();
  if ("seed" in encodeNode.inputs && (typeof encodeNode.inputs.seed === "number" || typeof encodeNode.inputs.seed === "string")) {
    encodeNode.inputs.seed = seed;
  }
  if (isNum(encodeNode, "bpm")) encodeNode.inputs.bpm = bpm;
  if (isNum(encodeNode, "duration")) encodeNode.inputs.duration = duration;
  if (isStr(encodeNode, "keyscale") && keyscale) encodeNode.inputs.keyscale = keyscale;
  latentNode.inputs.seconds = duration;
  if (latentNode.inputs.batch_size === undefined) latentNode.inputs.batch_size = 1;
  if (isNum(samplerNode, "steps")) samplerNode.inputs.steps = cfg.aceSteps;
  if (isNum(samplerNode, "cfg")) samplerNode.inputs.cfg = cfg.aceCfg;
  if ("seed" in samplerNode.inputs && (typeof samplerNode.inputs.seed === "number" || typeof samplerNode.inputs.seed === "string")) {
    samplerNode.inputs.seed = seed;
  }
  if (saveNode.class_type === "SaveAudio" && isStr(saveNode, "filename_prefix")) {
    saveNode.inputs.filename_prefix = "audio-mcp/ace-step";
  } else if (saveNode.class_type === "SaveAudioAdvanced" && isStr(saveNode, "filename_prefix")) {
    saveNode.inputs.filename_prefix = "audio-mcp/ace-step";
  }
  return workflow;
}

function prependTag(tags, tag) {
  return new RegExp(`(^|,\\s*)${tag}\\b`, "i").test(tags) ? tags : `${tag}, ${tags}`.replace(/^,\s*/, "");
}

// ── Stable Audio 3 ───────────────────────────────────────────────────────

export function buildStableAudioWorkflow(template, { prompt, negativePrompt, seed, seconds, model = "small" }, env = process.env) {
  const cfg = getWorkflowConfig(env);
  const workflow = structuredClone(template);
  const loader = find(workflow, (n) => n.class_type === "CheckpointLoaderSimple" && isStr(n, "ckpt_name"));
  const clipLoader = find(workflow, (n) => n.class_type === "CLIPLoader" && isStr(n, "clip_name"));
  const encodes = Object.values(workflow).filter((n) => n.class_type === "CLIPTextEncode");
  const secondsNode = find(workflow, (n) => n.class_type === "ConditioningStableAudio");
  const latentNode = find(workflow, (n) => n.class_type === "EmptyLatentAudio");
  const samplerNode = find(workflow, (n) => /^KSampler/.test(n.class_type));
  const saveNode = find(workflow, (n) => n.class_type === "SaveAudio" || n.class_type === "SaveAudioAdvanced");
  if (!loader || !clipLoader || encodes.length < 2 || !latentNode || !samplerNode || !saveNode) {
    throw new Error(
      "Stable Audio workflow must contain a CheckpointLoaderSimple, a CLIPLoader, two CLIPTextEncode nodes, " +
      "an EmptyLatentAudio node, a KSampler and a SaveAudio node"
    );
  }
  loader.inputs.ckpt_name = model === "medium"
    ? cfg.stableAudioCheckpoint
    : (cfg.stableAudioCheckpointSmall || cfg.stableAudioCheckpoint);
  clipLoader.inputs.clip_name = cfg.stableAudioClip;
  const posLinked = secondsNode && Array.isArray(secondsNode.inputs?.positive) ? secondsNode.inputs.positive[0] : null;
  const positive = posLinked != null
    ? encodes.find((n) => Object.entries(workflow).some(([id, cand]) => cand === n && String(id) === String(posLinked))) || encodes[0]
    : encodes[0];
  const negative = encodes.find((n) => n !== positive);
  if (isStr(positive, "text")) positive.inputs.text = prompt;
  if (isStr(negative, "text")) negative.inputs.text = negativePrompt || "";
  if (secondsNode) {
    if (isNum(secondsNode, "seconds_total")) secondsNode.inputs.seconds_total = seconds;
    if (isNum(secondsNode, "seconds_start")) secondsNode.inputs.seconds_start = 0;
  }
  latentNode.inputs.seconds = seconds;
  if (latentNode.inputs.batch_size === undefined) latentNode.inputs.batch_size = 1;
  if (isNum(samplerNode, "steps")) samplerNode.inputs.steps = cfg.sa3Steps;
  if (isNum(samplerNode, "cfg")) samplerNode.inputs.cfg = cfg.sa3Cfg;
  if ("seed" in samplerNode.inputs && (typeof samplerNode.inputs.seed === "number" || typeof samplerNode.inputs.seed === "string")) {
    samplerNode.inputs.seed = seed;
  }
  if (isStr(saveNode, "filename_prefix")) saveNode.inputs.filename_prefix = "audio-mcp/stable-audio";
  return workflow;
}

// ── model availability (comfyui_status) ──────────────────────────────────

export function getModelChecks(env = process.env) {
  const re = (name, fallback) => new RegExp(String(env[name] || fallback).trim(), "i");
  return {
    aceStep: re("AUDIO_ACE_MODEL_RE", "^ace[_-]?step[_-]?1\\.5"),
    aceSplitUnet: re("AUDIO_ACE_UNET_RE", "^acestep_v1\\.5"),
    sa3Small: re("AUDIO_SA3_SMALL_RE", "stable[_-]audio.*small|stable[_-]audio[_-]open[_-]small"),
    sa3Medium: re("AUDIO_SA3_MEDIUM_RE", "stable[_-]audio[_ -]?3|stable[_-]audio.*medium"),
    sa3Clip: re("AUDIO_SA3_CLIP_RE", "t5gemma|t5-base"),
    audioEncoder: re("AUDIO_AUDIO_ENCODER_RE", "stable[_-]audio|sgm"),
  };
}

/**
 * Availability report from a live /object_info dump. `objectInfo` is the raw
 * JSON; checks come from getModelChecks (env-tunable, never guessed at call
 * time). Returns { aceStep, stableAudioSmall, stableAudioMedium, notes[] }.
 */
export function assessModelAvailability(objectInfo, env = process.env) {
  const checks = getModelChecks(env);
  const combo = (classType, input) => {
    const def = objectInfo?.[classType]?.input?.required?.[input];
    if (!def || !Array.isArray(def)) return [];
    // ComfyUI (newer) serializes combos as [options[], meta]; older builds
    // use ["COMBO", { options }] / ["COMBO", { multiselect, options }].
    if (Array.isArray(def[0]) && def[0].every((o) => typeof o === "string")) return def[0];
    const opts = def[1]?.options ?? def[1];
    if (Array.isArray(opts)) return opts.filter((o) => typeof o === "string");
    if (opts && typeof opts === "object" && Array.isArray(opts.options)) {
      return opts.options.filter((o) => typeof o === "string");
    }
    return Object.keys(opts || {});
  };
  const checkpoints = combo("CheckpointLoaderSimple", "ckpt_name");
  const clips = combo("CLIPLoader", "clip_name");
  const encoders = combo("AudioEncoderLoader", "audio_encoder_name");
  const matches = (list, re) => list.filter((f) => re.test(f));
  const notes = [];
  const aceAio = matches(checkpoints, checks.aceStep);
  const aceSplit = matches(combo("UNETLoader", "unet_name"), checks.aceSplitUnet);
  const sa3Small = matches(checkpoints, checks.sa3Small);
  const sa3Medium = matches(checkpoints, checks.sa3Medium);
  const sa3Clips = matches(clips, checks.sa3Clip);
  const saEncoders = matches(encoders, checks.audioEncoder);
  if (sa3Small.length === 0) notes.push("Stable Audio 3 Small (SFX) checkpoint is not installed in ComfyUI models/checkpoints");
  if (sa3Medium.length === 0) notes.push("Stable Audio 3 Medium checkpoint is not installed in ComfyUI models/checkpoints");
  if ((sa3Small.length || sa3Medium.length) && sa3Clips.length === 0) {
    notes.push("Stable Audio text encoder missing in models/clip (e.g. t5-base.safetensors)");
  }
  if (aceAio.length === 0 && aceSplit.length === 0) {
    notes.push("ACE-Step 1.5 checkpoint is not installed in ComfyUI models/checkpoints");
  }
  return {
    aceStep: aceAio.length > 0 || aceSplit.length > 0,
    aceStepFiles: [...aceAio, ...aceSplit],
    stableAudioSmall: sa3Small.length > 0,
    stableAudioSmallFiles: sa3Small,
    stableAudioMedium: sa3Medium.length > 0,
    stableAudioMediumFiles: sa3Medium,
    audioEncoders: saEncoders,
    notes,
  };
}
