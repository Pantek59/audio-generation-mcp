import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  loadWorkflowTemplate,
  buildAceStepWorkflow,
  buildStableAudioWorkflow,
  assessModelAvailability,
  getModelChecks,
} from "../src/workflows.js";

test("built-in templates load and validate", async () => {
  const ace = await loadWorkflowTemplate(null, "ace-step-1.5.json", "ACE-Step");
  assert.ok(ace["94"].class_type === "TextEncodeAceStepAudio1.5");
  const sa3 = await loadWorkflowTemplate(null, "stable-audio-3.json", "Stable Audio");
  // The official local-weights SA3 graph has no ConditioningStableAudio node.
  assert.ok(!Object.values(sa3).some((n) => n.class_type === "ConditioningStableAudio"));
  assert.ok(Object.values(sa3).some((n) => n.class_type === "CheckpointLoaderSimple"));
});

test("missing templates fail with actionable errors", async (t) => {
  await assert.rejects(
    () => loadWorkflowTemplate(path.join(os.tmpdir(), "definitely-missing.json"), "ace-step-1.5.json", "ACE-Step"),
    /unusable/
  );
  const empty = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "wf-")), "empty.json");
  await fs.writeFile(empty, "");
  await assert.rejects(() => loadWorkflowTemplate(empty, "ace-step-1.5.json", "ACE-Step"), /invalid ComfyUI API-format|must contain|Unexpected end|empty/);
});

test("ACE-Step injection sets tags, lyrics, seed, bpm, duration, key", async () => {
  const tpl = await loadWorkflowTemplate(null, "ace-step-1.5.json", "ACE-Step");
  const built = buildAceStepWorkflow(tpl, {
    prompt: "dreamy synthwave, analog pads",
    lyrics: "",
    instrumental: true,
    seed: 12345,
    bpm: 105,
    duration: 42.5,
    keyscale: "F# minor",
  });
  const pos = Object.values(built).find((n) => n.class_type === "TextEncodeAceStepAudio1.5");
  assert.match(pos.inputs.tags, /instrumental/);
  assert.match(pos.inputs.tags, /synthwave/);
  assert.equal(pos.inputs.lyrics, "");
  assert.equal(pos.inputs.seed, 12345);
  assert.equal(pos.inputs.bpm, 105);
  assert.equal(pos.inputs.duration, 42.5);
  assert.equal(pos.inputs.keyscale, "F# minor");
  const latent = Object.values(built).find((n) => n.class_type === "EmptyAceStep1.5LatentAudio");
  assert.equal(latent.inputs.seconds, 42.5);
  const sampler = Object.values(built).find((n) => n.class_type === "KSampler");
  assert.equal(sampler.inputs.seed, 12345);
  // structuredClone: template must remain untouched
  const again = buildAceStepWorkflow(tpl, { prompt: "other", lyrics: "", instrumental: false, seed: 1, bpm: 120, duration: 10, keyscale: "C major" });
  const pos2 = Object.values(again).find((n) => n.class_type === "TextEncodeAceStepAudio1.5");
  assert.equal(pos2.inputs.bpm, 120);
  assert.equal(tpl["94"].inputs.duration, 30, "original template unmodified");
});

test("ACE-Step lyrics mode keeps lyrics and does not prepend instrumental", async () => {
  const tpl = await loadWorkflowTemplate(null, "ace-step-1.5.json", "ACE-Step");
  const built = buildAceStepWorkflow(tpl, {
    prompt: "pop ballad",
    lyrics: "[Verse]\nla la",
    instrumental: false,
    seed: 1, bpm: 90, duration: 20, keyscale: "C major",
  });
  const pos = Object.values(built).find((n) => n.class_type === "TextEncodeAceStepAudio1.5");
  assert.equal(pos.inputs.tags, "pop ballad");
  assert.equal(pos.inputs.lyrics, "[Verse]\nla la");
});

test("Stable Audio injection: small default, medium override, official sampler defaults", async () => {
  const tpl = await loadWorkflowTemplate(null, "stable-audio-3.json", "Stable Audio");
  const small = buildStableAudioWorkflow(tpl, { prompt: "rain on canvas", negativePrompt: "distortion", seed: 9, seconds: 12.5 });
  const loaderSmall = Object.values(small).find((n) => n.class_type === "CheckpointLoaderSimple");
  assert.equal(loaderSmall.inputs.ckpt_name, "stable_audio_3_small_sfx.safetensors");
  const samplerSmall = Object.values(small).find((n) => n.class_type === "KSampler");
  assert.equal(samplerSmall.inputs.sampler_name, "lcm");
  assert.equal(samplerSmall.inputs.scheduler, "simple");
  assert.equal(samplerSmall.inputs.steps, 50);
  assert.equal(samplerSmall.inputs.cfg, 7);
  assert.equal(samplerSmall.inputs.seed, 9);
  const encodes = Object.values(small).filter((n) => n.class_type === "CLIPTextEncode");
  assert.ok(encodes.some((n) => n.inputs.text === "rain on canvas"));
  assert.ok(encodes.some((n) => n.inputs.text === "distortion"));
  const clipLoader = Object.values(small).find((n) => n.class_type === "CLIPLoader");
  assert.equal(clipLoader.inputs.clip_name, "t5gemma_b_b_ul2.safetensors");
  assert.equal(clipLoader.inputs.type, "stable_audio");
  const latent = Object.values(small).find((n) => n.class_type === "EmptyLatentAudio");
  assert.equal(latent.inputs.seconds, 12.5);

  // medium model param selects the medium checkpoint
  const medium = buildStableAudioWorkflow(tpl, { prompt: "storm ambience", negativePrompt: "", seed: 5, seconds: 60, model: "medium" });
  const loaderMedium = Object.values(medium).find((n) => n.class_type === "CheckpointLoaderSimple");
  assert.equal(loaderMedium.inputs.ckpt_name, "stable_audio_3_medium.safetensors");

  // env overrides still win
  const overridden = buildStableAudioWorkflow(tpl, { prompt: "x", negativePrompt: "", seed: 1, seconds: 5, model: "small" }, { STABLE_AUDIO_CHECKPOINT_SMALL: "my_small.safetensors", SA3_STEPS: "20" });
  const loaderOverridden = Object.values(overridden).find((n) => n.class_type === "CheckpointLoaderSimple");
  const samplerOverridden = Object.values(overridden).find((n) => n.class_type === "KSampler");
  assert.equal(loaderOverridden.inputs.ckpt_name, "my_small.safetensors");
  assert.equal(samplerOverridden.inputs.steps, 20);
});

test("legacy templates with ConditioningStableAudio still inject seconds", async () => {
  // Custom (env-replaceable) workflows may keep the ConditioningStableAudio
  // node — the builder must inject seconds there and target the linked encode.
  const tpl = {
    "a": { inputs: { ckpt_name: "x.safetensors" }, class_type: "CheckpointLoaderSimple" },
    "b": { inputs: { clip_name: "enc.safetensors", type: "stable_audio" }, class_type: "CLIPLoader" },
    "c": { inputs: { text: "pos", clip: ["b", 0] }, class_type: "CLIPTextEncode" },
    "d": { inputs: { text: "neg", clip: ["b", 0] }, class_type: "CLIPTextEncode" },
    "e": { inputs: { positive: ["c", 0], negative: ["d", 0], seconds_start: 0, seconds_total: 30 }, class_type: "ConditioningStableAudio" },
    "f": { inputs: { seconds: 30, batch_size: 1 }, class_type: "EmptyLatentAudio" },
    "g": { inputs: { model: ["a", 0], seed: 1, steps: 20, cfg: 5, sampler_name: "lcm", scheduler: "simple", denoise: 1, positive: ["e", 0], negative: ["e", 1], latent_image: ["f", 0] }, class_type: "KSampler" },
    "h": { inputs: { samples: ["g", 0], vae: ["a", 2] }, class_type: "VAEDecodeAudio" },
    "i": { inputs: { audio: ["h", 0], filename_prefix: "p", format: "flac" }, class_type: "SaveAudioAdvanced" },
  };
  const built = buildStableAudioWorkflow(tpl, { prompt: "waves", negativePrompt: "hiss", seed: 4, seconds: 44, model: "medium" });
  assert.deepEqual(built.e.inputs.seconds_total, 44);
  assert.equal(built.c.inputs.text, "waves");
  assert.equal(built.d.inputs.text, "hiss");
  const loader = Object.values(built).find((n) => n.class_type === "CheckpointLoaderSimple");
  assert.equal(loader.inputs.ckpt_name, "stable_audio_3_medium.safetensors");
});

test("assessment flags missing SA3 weights (live-shaped fixture)", () => {
  const objInfo = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sd_xl_base.safetensors", "ace_step_1.5_turbo_aio.safetensors"], {}] } } },
    CLIPLoader: { input: { required: { clip_name: [["qwen_0.6b_ace15.safetensors"], {}] } } },
    AudioEncoderLoader: { input: { required: { audio_encoder_name: [["wav2vec2_large_english_fp16.safetensors"], {}] } } },
  };
  const a = assessModelAvailability(objInfo);
  assert.equal(a.aceStep, true);
  assert.equal(a.stableAudioSmall, false);
  assert.equal(a.stableAudioMedium, false);
  assert.deepEqual(a.notes.map((n) => (n.startsWith("Stable Audio 3 Small") ? "small" : n.startsWith("Stable Audio 3 Medium") ? "medium" : n)), ["small", "medium"]);
});

test("SA3 present when its files match the configurable regexes", () => {
  const env = {};
  const checks = getModelChecks(env);
  assert.equal(checks.sa3Medium.test("stable_audio_3_medium.safetensors"), true);
  assert.equal(checks.sa3Medium.test("stable_audio_3_medium_base.safetensors"), true);
  assert.equal(checks.sa3Small.test("stable_audio_3_small_sfx.safetensors"), true);
  assert.equal(checks.sa3Clip.test("t5gemma_b_b_ul2.safetensors"), true);
  assert.equal(checks.sa3Clip.test("t5-base.safetensors"), true);
});

test("env overrides steer widget injection without touching templates", async () => {
  const tpl = await loadWorkflowTemplate(null, "ace-step-1.5.json", "ACE-Step");
  const built = buildAceStepWorkflow(tpl, { prompt: "x", lyrics: "", instrumental: true, seed: 3, bpm: 100, duration: 10, keyscale: "C major" }, {
    ACE_STEP_CHECKPOINT: "ace_step_custom.safetensors",
    ACE_STEP_STEPS: "4",
    ACE_CFG: "1.5",
  });
  const loader = Object.values(built).find((n) => n.class_type === "CheckpointLoaderSimple");
  assert.equal(loader.inputs.ckpt_name, "ace_step_custom.safetensors");
  const sampler = Object.values(built).find((n) => n.class_type === "KSampler");
  assert.equal(sampler.inputs.steps, 4);
  assert.equal(sampler.inputs.cfg, 1.5);
  const builtDefault = buildAceStepWorkflow(tpl, { prompt: "x", lyrics: "", instrumental: true, seed: 3, bpm: 100, duration: 10, keyscale: "C major" }, {});
  const samplerDefault = Object.values(builtDefault).find((n) => n.class_type === "KSampler");
  assert.equal(samplerDefault.inputs.steps, 8);
});
