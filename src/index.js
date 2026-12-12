#!/usr/bin/env node
/**
 * audio-mcp — self-hosted MCP server that generates music and sound effects
 * for HyperFrames videos, entirely on local infra:
 *   - FluidSynth + SoundFont: renders a JSON score written by the agent.
 *   - ComfyUI (ACE-Step 1.5 for music, Stable Audio 3 for SFX/ambience) for
 *     richer generated sound when exact internal timing is not required.
 *
 * Runs next to hyperframes-mcp in the LibreChat stack, mounts the same
 * HF_WORKSPACE and writes results to <project>/assets/audio/ as
 * project-relative paths (assets/audio/bed-a1b2.wav). Results are never
 * sent over the MCP connection.
 *
 * Transports: HTTP (default, POST /mcp Streamable HTTP stateless; GET
 * /health public) and stdio (MCP_TRANSPORT=stdio for local agents).
 * MCP_AUTH_TOKEN (bearer, CSV rotation) guards everything except /health.
 */
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { AudioJobQueue } from "./jobs.js";
import { createRenderScoreRunner, createGenerateMusicRunner, createGenerateSfxRunner, parseScoreParam, resolveSoundfont, validateMusicParams, validateSfxParams } from "./runners.js";
import { validateScore, ScoreError } from "./score.js";
import { listInstruments } from "./instruments.js";
import { isAuthorized, authEnabled } from "./auth.js";
import { getComfyConfig, createComfyClient, describeFetchError } from "./comfyui.js";
import { loadWorkflowTemplate, getWorkflowConfig, assessModelAvailability } from "./workflows.js";
import { inspectAudio } from "./media.js";
import { resolveProjectDir, resolveAssetFile } from "./paths.js";
import { listSoundFontFiles } from "./sf2.js";

const { version: SERVER_VERSION } = createRequire(import.meta.url)("../package.json");
const SERVER_NAME = "audio-mcp";

const CFG = loadConfig();
CFG.version = SERVER_VERSION;

const WAIT_MAX_MS = CFG.waitMaxMs;

// Single shared job queue: generation is GPU/CPU bound, so tools enqueue and
// return a job_id immediately; the agent polls get_job / wait_job.
const queue = new AudioJobQueue({
  workspace: CFG.workspace,
  jobsDir: CFG.jobsDir,
  concurrency: CFG.jobConcurrency,
  defaultTimeoutMs: CFG.timeoutMs.generate_music,
});
queue.registerRunner("render_score", createRenderScoreRunner({ config: CFG }));
queue.registerRunner("generate_music", createGenerateMusicRunner({ config: CFG }));
queue.registerRunner("generate_sfx", createGenerateSfxRunner({ config: CFG }));

// ── helpers ──────────────────────────────────────────────────────────────

function ok(value, structured) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return structured === false
    ? { content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }], structuredContent: value };
}

function fail(message) {
  return { content: [{ type: "text", text: String(message) }], isError: true };
}

function serializeJob(rec, { tailLines = 12 } = {}) {
  if (!rec) return null;
  return {
    job_id: rec.id,
    kind: rec.kind,
    project: rec.project,
    status: rec.status,
    created_at: rec.createdAt,
    started_at: rec.startedAt,
    finished_at: rec.finishedAt,
    error: rec.error ?? null,
    warnings: rec.warnings,
    comfy_prompt_id: rec.comfyPromptId ?? null,
    file: rec.data?.file ?? null,
    data: rec.data ?? {},
    tail: tailLines > 0 ? (rec.tail || []).slice(-tailLines) : [],
  };
}

function enqueueTool(kind, params, wait, timeoutMs) {
  const job = queue.enqueue({ kind, project: params.project || null, params, timeoutMs });
  if (wait === true) {
    return { wait: queue.waitFor(job.id, WAIT_MAX_MS), job };
  }
  return {
    wait: Promise.resolve({
      ...job,
      note: `job_id ${job.id} — track with get_job/wait_job, or re-call with wait: true`,
    }),
    job,
  };
}

async function respondQueued(kind, params, wait) {
  const { wait: waiter } = enqueueTool(kind, params, wait, CFG.timeoutMs[kind]);
  const rec = await waiter;
  const brief = serializeJob(rec, { tailLines: wait === true ? 30 : 8 });
  return ok(brief, false);
}

// ── MCP tool handlers ────────────────────────────────────────────────────

const SCORE_EXAMPLE = JSON.stringify({
  tracks: [
    { name: "keys", preset: 12, volume: 95, pan: 64, reverb: 45 },
    { name: "bass", preset: 33, volume: 82 },
    { name: "drums", drum: true, volume: 72 },
  ],
  sections: [
    {
      seconds: 7.3, beats: 14,
      tracks: { keys: { pattern: "chords" }, bass: { pattern: "walking" }, drums: { pattern: "beat" } },
    },
  ],
  patterns: {
    chords: { len: 4, repeat: 4, events: [{ b: 0, notes: [64, 67, 71], dur: 3.9, vel: 52 }] },
    walking: { len: 2, repeat: 7, events: [
      { b: 0, notes: [48], dur: 1.9, vel: 82 },
      { b: 1, notes: [43], dur: 0.9, vel: 62 },
    ] },
    beat: { len: 2, repeat: 7, events: [
      { b: 0, notes: [36], dur: 0.1, vel: 66 },
      { b: 0.5, notes: [38], dur: 0.1, vel: 52 },
    ] },
  },
  accents: [{ t: 0.05, notes: [84], dur: 0.8, vel: 88, track: "keys" }],
});

function buildServer() {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "render_score",
    {
      title: "Render score (FluidSynth)",
      description:
        "Render a JSON score to 48 kHz stereo WAV with FluidSynth and General MIDI: pick this tool " +
        "when exact internal timing matters (accents land within ~1 ms of the requested seconds; " +
        'audio follows <audio data-start="…"> precisely). Use generate_music instead when richer, ' +
        "vocal-capable or prompt-driven music matters more than sample-accurate timing. Writes " +
        "<project>/assets/audio/<name>-<hex>.wav (never overwrites) and returns the project-relative " +
        "path plus the measured duration. Enqueues a job (job_id immediately, wait: true to block). " +
        "Score: sections with seconds + beats (tempo = 60*beats/seconds, boundaries land exactly on " +
        "those times), tracks with GM preset/volume(0-127)/pan/reverb, reusable patterns (" +
        "len in beats, repeat count, events b/notes/dur/vel; 2+ notes = chord), accents at absolute " +
        'seconds, optional loop: true (reverb tail wraps). Valid example: ' + SCORE_EXAMPLE +
        '. Errors name the faulty field (e.g. "sections[0].beats: integer 1..512").',
      inputSchema: {
        project: z.string().describe("HyperFrames project in the shared workspace"),
        score: z.union([z.string(), z.record(z.unknown())]).describe("The JSON score object (or a JSON string)"),
        soundfont: z.string().optional().describe("SoundFont file name (default AUDIO_SOUNDFONT; list with list_instruments)"),
        name: z.string().optional().describe('Output slug without extension (default "score")'),
        wait: z.boolean().optional().describe("Block until the job finishes (default false)"),
      },
    },
    async (args) => {
      try {
        // Score validation first (pure JSON, no environment), then project
        // and soundfont so the model can fix its own output before anything
        // environmental is tested.
        const score = parseScoreParam(args.score);
        const validation = validateScore(score);
        if (!validation.ok) {
          return fail(new ScoreError(validation.errors).message);
        }
        await resolveProjectDir(CFG.workspace, args.project);
        await resolveSoundfont(CFG, args.soundfont);
        return await respondQueued("render_score", { ...args, score }, args.wait);
      } catch (error) {
        return fail(error.message || error);
      }
    }
  );

  server.registerTool(
    "list_instruments",
    {
      title: "List SoundFonts & instruments",
      description:
        "List the available SoundFonts with their General MIDI presets (bank/program/name) and the " +
        "GM percussion note map for the drum channel. Use it before render_score to pick preset " +
        "numbers and drum note numbers.",
      inputSchema: {
        soundfont: z.string().optional().describe("Limit to one SoundFont file name"),
      },
    },
    async (args) => {
      try {
        return ok(await listInstruments({ config: CFG, soundfont: args.soundfont }));
      } catch (error) {
        return fail(error.message || error);
      }
    }
  );

  server.registerTool(
    "generate_music",
    {
      title: "Generate music (ACE-Step 1.5)",
      description:
        "Generate music from a text prompt with ACE-Step 1.5 Turbo on ComfyUI: pick this when richer, " +
        "prompt-driven (or vocal) music matters more than exact internal timing — for beds under " +
        "video, use render_score when elements must sit at exact times. Instrumental by default; " +
        "pass lyrics + instrumental: false for vocals. Writes <project>/assets/audio/<name>-<hex>.wav " +
        "(never overwrites) and returns the path, measured duration and seed. Needs ComfyUI reachable " +
        "(check comfyui_status). Enqueues a job (wait: true to block).",
      inputSchema: {
        project: z.string().describe("HyperFrames project in the shared workspace"),
        prompt: z.string().describe("Music description / tags, e.g. 'lo-fi hip hop, warm vinyl, mellow'"),
        duration: z.number().optional().describe("Length in seconds (default 30)"),
        bpm: z.number().int().min(10).max(300).optional().describe("Tempo (default 120)"),
        key: z.string().optional().describe('Key like "C major", "A minor" (default "C major")'),
        seed: z.number().int().optional().describe("Seed for reproducibility"),
        instrumental: z.boolean().optional().describe("Instrumental (default true)"),
        lyrics: z.string().optional().describe("ACE lyrics structure, used when instrumental: false"),
        name: z.string().optional().describe('Output slug without extension (default "music")'),
        wait: z.boolean().optional().describe("Block until the job finishes (default false)"),
      },
    },
    async (args) => {
      try {
        const normalized = validateMusicParams(args, CFG);
        return await respondQueued("generate_music", { ...args, ...normalized }, args.wait);
      } catch (error) {
        return fail(error.message || error);
      }
    }
  );

  server.registerTool(
    "generate_sfx",
    {
      title: "Generate sound effect (Stable Audio 3)",
      description:
        "Generate a sound effect or ambience bed from a text prompt with Stable Audio 3 on ComfyUI. " +
        "Leading silence is trimmed so the audible onset matches data-start exactly. model: 'small' " +
        "(default) for short effects, 'medium' for longer ambience/atmospheric beds. Writes " +
        "<project>/assets/audio/<name>-<hex>.wav (never overwrites) and returns the path, measured " +
        "duration, seed and the trimmed leading silence. Needs ComfyUI reachable; if the required " +
        "model is missing, comfyui_status says so. Enqueues a job (wait: true to block).",
      inputSchema: {
        project: z.string().describe("HyperFrames project in the shared workspace"),
        prompt: z.string().describe("Effect description, e.g. 'gentle rain on a tent'"),
        duration: z.number().optional().describe("Length in seconds (default 10)"),
        seed: z.number().int().optional().describe("Seed for reproducibility"),
        model: z.enum(["small", "medium"]).optional().describe("'small' for SFX (default), 'medium' for ambience"),
        negative_prompt: z.string().optional().describe("Negative prompt (Stable Audio)"),
        name: z.string().optional().describe('Output slug without extension (default "sfx")'),
        wait: z.boolean().optional().describe("Block until the job finishes (default false)"),
      },
    },
    async (args) => {
      try {
        const sfx = validateSfxParams(args, CFG);
        if (args.negative_prompt) sfx.negativePrompt = args.negative_prompt;
        if (args.model) sfx.model = args.model;
        return await respondQueued("generate_sfx", { ...args, ...sfx }, args.wait);
      } catch (error) {
        return fail(error.message || error);
      }
    }
  );

  server.registerTool(
    "inspect_audio",
    {
      title: "Inspect an audio asset",
      description:
        "Measure an audio file under <project>/assets/ (usually assets/audio/…): duration, sample rate, " +
        "channels, size, peak (dBFS), integrated loudness (LUFS, only for files >= the configured " +
        "short threshold) and leading silence (seconds until the audible onset) — useful to sanity-check " +
        "generated files and to align data-start.",
      inputSchema: {
        project: z.string().describe("HyperFrames project name"),
        filename: z.string().describe('Path relative to assets/, e.g. "audio/sfx-1a2b.wav"'),
      },
    },
    async (args) => {
      try {
        const projectDir = await resolveProjectDir(CFG.workspace, args.project);
        const input = await resolveAssetFile({ workspace: CFG.workspace, projectReal: projectDir.projectReal, filename: args.filename, maxBytes: CFG.maxOutputBytes });
        const info = await inspectAudio(input.path, {
          peakThresholdSeconds: CFG.peakThresholdSeconds,
          silenceThresholdDb: CFG.silenceThresholdDb,
          signal: undefined,
        });
        return ok({ project: projectDir.name, file: `assets/${input.projectPath}`, ...info });
      } catch (error) {
        return fail(error.message || error);
      }
    }
  );

  server.registerTool(
    "comfyui_status",
    {
      title: "ComfyUI status",
      description:
        "Report whether the ComfyUI backend is reachable and whether the models required by " +
        "generate_music (ACE-Step 1.5) and generate_sfx (Stable Audio 3 small / medium) are installed. " +
        "Returns reachable, version, GPU, queue load and per-model availability with notes. Call it " +
        "before enqueuing generation jobs; render_score never needs ComfyUI.",
      inputSchema: {},
    },
    async () => {
      const comfy = getComfyConfig();
      if (!comfy.baseUrl) {
        return ok({
          reachable: false,
          base_url: null,
          error: "COMFYUI_BASE_URL is not configured",
          models: { aceStep: false, stableAudioSmall: false, stableAudioMedium: false },
        });
      }
      const client = createComfyClient(comfy);
      const base = {
        reachable: false,
        base_url: client.baseUrl,
        workflows: {
          aceStepOverride: !!getWorkflowConfig().aceStepWorkflowJson,
          stableAudioOverride: !!getWorkflowConfig().stableAudioWorkflowJson,
        },
      };
      try {
        const [stats, queueState, objectInfo] = await Promise.all([
          client.systemStats(undefined),
          client.queueState(undefined).catch(() => null),
          client.objectInfo(undefined),
        ]);
        const models = assessModelAvailability(objectInfo);
        return ok({
          ...base,
          reachable: true,
          version: stats?.system?.comfyui_version ?? null,
          python: stats?.system?.python_version ?? null,
          devices: (stats?.devices || []).map((d) => ({ name: d.name, type: d.type, vramFree: d.vram_free })),
          queue: queueState ?? null,
          models,
        });
      } catch (error) {
        return ok({
          ...base,
          reachable: false,
          error: describeFetchError(error),
          models: { aceStep: false, stableAudioSmall: false, stableAudioMedium: false },
        });
      }
    }
  );

  // ── jobs (same behaviour as hyperframes-mcp) ───────────────────────────
  server.registerTool(
    "get_job",
    {
      description: "Status + log tail of a render/generation job.",
      inputSchema: { job_id: z.string().describe("Job id as returned by the render/generate tools") },
    },
    async ({ job_id }) => {
      const rec = queue.get(job_id);
      if (!rec) return fail(`job not found: ${job_id}`);
      return ok(serializeJob(rec), false);
    }
  );

  server.registerTool(
    "wait_job",
    {
      description: "Block until a job finishes (or the timeout elapses).",
      inputSchema: {
        job_id: z.string().describe("Job id"),
        timeout_ms: z.number().int().optional().describe(`Wait cap in ms (default ${WAIT_MAX_MS})`),
      },
    },
    async ({ job_id, timeout_ms }) => {
      const rec = await queue.waitFor(job_id, Math.min(timeout_ms ?? WAIT_MAX_MS, WAIT_MAX_MS));
      if (!rec) return fail(`job not found: ${job_id}`);
      return ok(serializeJob(rec, { tailLines: 30 }), false);
    }
  );

  server.registerTool(
    "list_jobs",
    {
      description: "Recent jobs and queue state.",
      inputSchema: { limit: z.number().int().optional().describe("Max jobs (default 50)") },
    },
    async ({ limit }) => {
      const jobs = queue.list(limit ?? 50).map((j) => serializeJob(j, { tailLines: 0 }));
      return ok({ queue: queue.stats(), jobs });
    }
  );

  server.registerTool(
    "cancel_job",
    {
      description:
        "Cancel a queued or running job. A running ComfyUI generation only ever interrupts its own " +
        "prompt (the shared ComfyUI queue is left untouched otherwise).",
      inputSchema: { job_id: z.string().describe("Job id") },
    },
    async ({ job_id }) => {
      const rec = queue.get(job_id);
      if (!rec) return fail(`job not found: ${job_id}`);
      const result = queue.cancel(job_id);
      if (!result.ok) return fail(result.reason);
      return ok({ job_id, ...result });
    }
  );

  return server;
}

// ── HTTP transport ───────────────────────────────────────────────────────

const TRANSPORT = (process.env.MCP_TRANSPORT || "http").toLowerCase();
const PORT = parseInt(process.env.PORT || "8080", 10);

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startHttp() {
  await queue.ready;
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      // /health is public so orchestrators can probe liveness.
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ status: "ok", service: SERVER_NAME, auth: authEnabled, queue: queue.stats() }));
      }

      if (!isAuthorized(req.headers)) {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end('{"jsonrpc":"2.0","error":{"code":-32001,"message":"unauthorized"}}');
      }

      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(
          JSON.stringify(
            {
              name: SERVER_NAME,
              version: SERVER_VERSION,
              workspace: CFG.workspace,
              mcp_endpoint: "/mcp",
              tools: [
                "render_score",
                "list_instruments",
                "generate_music",
                "generate_sfx",
                "inspect_audio",
                "comfyui_status",
                "get_job",
                "wait_job",
                "list_jobs",
                "cancel_job",
              ],
            },
            null,
            2
          )
        );
      }

      if (req.method === "GET" && url.pathname === "/jobs") {
        const jobs = queue.list(100).map((j) => ({
          job_id: j.id,
          kind: j.kind,
          status: j.status,
          project: j.project,
          created_at: j.createdAt,
          finished_at: j.finishedAt,
        }));
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ queue: queue.stats(), jobs }, null, 2));
      }
      if (req.method === "GET" && /^\/jobs\/[^/]+$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.slice("/jobs/".length));
        const job = queue.get(id);
        res.writeHead(job ? 200 : 404, { "content-type": "application/json" });
        return res.end(JSON.stringify(job ? serializeJob(job) : { error: "not found", job_id: id }, null, 2));
      }
      if (req.method === "POST" && /^\/jobs\/[^/]+\/cancel$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.slice("/jobs/".length, -"/cancel".length));
        const r = queue.cancel(id);
        res.writeHead(r.ok ? 200 : 409, { "content-type": "application/json" });
        return res.end(JSON.stringify(r));
      }

      if (url.pathname === "/mcp") {
        let parsed;
        try {
          const raw = await readBody(req);
          parsed = raw ? JSON.parse(raw) : undefined;
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          return res.end('{"jsonrpc":"2.0","error":{"code":-32700,"message":"parse error"}}');
        }
        const server = buildServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined, // stateless
          enableJsonResponse: true,
        });
        res.on("close", () => {
          transport.close();
          server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, parsed);
        return;
      }

      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    } catch (error) {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" } }));
      } catch { /* socket gone */ }
      console.error(`[audio-mcp] request failed: ${error?.message || error}`);
    }
  });

  srv.listen(PORT, "0.0.0.0", () => {
    console.error(`[audio-mcp] HTTP listening on 0.0.0.0:${PORT} (mcp: /mcp)`);
  });
}

// ── Cancellation: only our own prompt is removed/interrupted ─────────────
// The ComfyUI queue is shared with hyperframes-mcp (Fish Audio TTS), so a
// canceled generation job deletes exactly its own queued prompt and only
// sends /interrupt when our prompt_id is the one currently executing.
queue.on("finished", async (rec) => {
  try {
    if (rec.status !== "canceled" || !rec.comfyPromptId) return;
    if (rec.kind !== "generate_music" && rec.kind !== "generate_sfx") return;
    if (!getComfyConfig().baseUrl) return;
    const client = createComfyClient(getComfyConfig());
    const result = await client.cancelOwnPrompt(rec.comfyPromptId);
    if (result.deleted || result.interrupted) {
      rec.tail = [...(rec.tail || []), `ComfyUI prompt removed=${result.deleted} interrupted=${result.interrupted}`].slice(-200);
    }
  } catch (error) {
    console.error(`[audio-mcp] comfy prompt cleanup failed: ${error?.message || error}`);
  }
});

// ── Boot ─────────────────────────────────────────────────────────────────
async function main() {
  if (TRANSPORT === "http") {
    await startHttp();
  } else if (TRANSPORT === "stdio") {
    await queue.ready;
    const server = buildServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("[audio-mcp] stdio transport ready");
  } else {
    throw new Error(`Unknown MCP_TRANSPORT "${TRANSPORT}" (http | stdio)`);
  }
}

main().catch((error) => {
  console.error(`[audio-mcp] fatal: ${error?.message || error}`);
  process.exit(1);
});
