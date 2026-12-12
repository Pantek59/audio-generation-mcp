/**
 * jobs.js — persistent, concurrency-limited job queue for heavy audio
 * operations (render_score, generate_music, generate_sfx). Same semantics as
 * hyperframes-mcp: the MCP tool enqueues and returns a job_id immediately;
 * the agent polls get_job / wait_job. State lives on disk (one JSON file per
 * job) under AUDIO_JOBS_DIR so status survives container restarts, plus a
 * bounded in-memory tail of tool output. Runner results may carry a bounded
 * `data` object (measured duration, seed, …) persisted with the record.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

const JOBS_DIR = path.resolve(process.env.AUDIO_JOBS_DIR || "/data/jobs");
const CONCURRENCY = Math.max(1, parseInt(process.env.AUDIO_JOB_CONCURRENCY || "1", 10));
const TAIL_LINES = Math.max(20, parseInt(process.env.AUDIO_JOB_TAIL_LINES || "200", 10));
const MAX_DATA_BYTES = 32 * 1024;

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

function nowIso() {
  return new Date().toISOString();
}

export class AudioJobQueue extends EventEmitter {
  constructor({ workspace, defaultTimeoutMs = 900000, jobsDir = JOBS_DIR, concurrency = CONCURRENCY } = {}) {
    super();
    this.workspace = workspace;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.jobsDir = path.resolve(jobsDir);
    this.concurrency = Math.max(1, concurrency);
    this.jobs = new Map();
    this.pending = [];
    this.running = 0;
    this.children = new Map();
    this.controllers = new Map();
    this.runners = new Map();
    this.persistChains = new Map();
    this.ready = this.#init();
  }

  async #init() {
    await fs.mkdir(this.jobsDir, { recursive: true });
    const files = await fs.readdir(this.jobsDir).catch(() => []);
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(await fs.readFile(path.join(this.jobsDir, f), "utf8"));
        // A job left "running"/"queued" cannot have survived the restart.
        if (rec.status === "running" || rec.status === "queued") {
          rec.status = "failed";
          rec.error = "interrupted by server restart";
          rec.finishedAt = rec.finishedAt || nowIso();
          await this.#persist(rec);
        }
        this.jobs.set(rec.id, rec);
      } catch {
        /* ignore corrupt job files */
      }
    }
    this.emit("ready");
  }

  async #persist(rec) {
    const fp = path.join(this.jobsDir, `${rec.id}.json`);
    const tmp = `${fp}.${randomUUID()}.tmp`;
    const snapshot = JSON.stringify(rec, null, 2);
    const previous = this.persistChains.get(rec.id) || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(async () => {
        await fs.writeFile(tmp, snapshot);
        await fs.rename(tmp, fp);
      })
      .catch(() => {})
      .finally(() => {
        fs.unlink(tmp).catch(() => {});
        if (this.persistChains.get(rec.id) === current) this.persistChains.delete(rec.id);
      });
    this.persistChains.set(rec.id, current);
    await current;
  }

  #tail(rec, chunk) {
    rec.tail = rec.tail || [];
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line) continue;
      rec.tail.push(line);
    }
    if (rec.tail.length > TAIL_LINES) rec.tail = rec.tail.slice(-TAIL_LINES);
  }

  registerRunner(kind, runner) {
    if (typeof kind !== "string" || !kind || typeof runner !== "function") {
      throw new TypeError("A runner requires a non-empty kind and a function");
    }
    if (this.runners.has(kind)) throw new Error(`Runner already registered for job kind: ${kind}`);
    this.runners.set(kind, runner);
  }

  enqueue({ kind, project, params = {}, timeoutMs }) {
    if (!this.runners.has(kind)) throw new Error(`No runner registered for job kind: ${kind}`);
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
      throw new TypeError("Job params must be a serializable object");
    }
    let serializedParams;
    try {
      serializedParams = JSON.stringify(params);
      if (serializedParams === undefined) throw new Error("params are not serializable");
      serializedParams = JSON.parse(serializedParams);
    } catch (error) {
      throw new TypeError(`Job params must be serializable: ${error.message}`);
    }
    const rec = {
      id: randomUUID(),
      kind,
      project: project || null,
      params: serializedParams,
      status: "queued",
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      error: null,
      outputs: [],
      data: {},
      warnings: [],
      tail: [],
      timeoutMs: timeoutMs ?? this.defaultTimeoutMs,
    };
    this.jobs.set(rec.id, rec);
    this.pending.push(rec.id);
    this.#persist(rec);
    this.emit("enqueued", rec);
    this.#drain();
    return rec;
  }

  #drain() {
    while (this.running < this.concurrency && this.pending.length > 0) {
      const id = this.pending.shift();
      const rec = this.jobs.get(id);
      if (!rec || rec.status !== "queued") continue;
      this.#run(rec);
    }
  }

  #spawn(rec, command, args, options = {}) {
    const child = spawn(command, args, {
      ...options,
      windowsHide: true,
      env: { ...process.env, ...options.env },
    });
    this.children.set(rec.id, child);
    child.stdout?.on("data", (chunk) => this.#tail(rec, chunk));
    child.stderr?.on("data", (chunk) => this.#tail(rec, chunk));
    child.once("close", () => {
      if (this.children.get(rec.id) === child) this.children.delete(rec.id);
    });
    if (this.controllers.get(rec.id)?.signal.aborted) child.kill("SIGKILL");
    return child;
  }

  async #safeJson(rec, value) {
    let out;
    try {
      out = JSON.parse(JSON.stringify(value ?? {}));
    } catch {
      throw new TypeError("Runner data must be serializable JSON");
    }
    const size = Buffer.byteLength(JSON.stringify(out), "utf8");
    if (size > MAX_DATA_BYTES) throw new TypeError(`Runner data exceeds the ${MAX_DATA_BYTES}-byte limit`);
    return out;
  }

  async #run(rec) {
    this.running += 1;
    const controller = new AbortController();
    this.controllers.set(rec.id, controller);
    rec.status = "running";
    rec.startedAt = nowIso();
    let finished = false;
    let timedOut = false;
    const finish = async (status, result = {}) => {
      if (finished) return;
      finished = true;
      if (rec.status === "canceled") status = "canceled";
      if (status === "succeeded") {
        try {
          if (!Array.isArray(result.artifacts) || result.artifacts.some((a) => typeof a !== "string")) {
            throw new TypeError("Runner artifacts must be an array of project-relative path strings");
          }
          rec.artifacts = result.artifacts;
          rec.warnings = (Array.isArray(result.warnings) ? result.warnings : [])
            .filter((w) => typeof w === "string")
            .slice(0, 20)
            .map((w) => w.slice(0, 1000));
          rec.data = await this.#safeJson(rec, result.data ?? {});
        } catch (error) {
          status = "failed";
          result.error = String(error);
        }
      }
      rec.status = status;
      rec.exitCode = result.exitCode ?? (status === "succeeded" ? 0 : null);
      rec.error = status === "canceled" ? null : (result.error ?? null);
      rec.finishedAt = nowIso();
      if (status !== "succeeded") rec.outputs = [];
      await this.#persist(rec);
      this.children.delete(rec.id);
      this.controllers.delete(rec.id);
      this.running -= 1;
      this.emit("finished", rec);
      this.#drain();
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Job timed out after ${rec.timeoutMs}ms`));
      this.children.get(rec.id)?.kill("SIGKILL");
    }, rec.timeoutMs);
    timeout.unref?.();

    try {
      await this.#persist(rec);
      if (rec.status === "canceled") return await finish("canceled");
      this.emit("started", rec);
      const runner = this.runners.get(rec.kind);
      if (!runner) throw new Error(`No runner registered for job kind: ${rec.kind}`);
      const result = await runner(rec, {
        signal: controller.signal,
        workspace: this.workspace,
        log: (chunk) => this.#tail(rec, chunk),
        spawn: (command, args, options) => {
          if (controller.signal.aborted) throw controller.signal.reason || new Error("Job canceled");
          return this.#spawn(rec, command, args, options);
        },
      });
      if (rec.status === "canceled" || controller.signal.aborted) {
        if (typeof result?.cleanup === "function") {
          try {
            await result.cleanup();
          } catch (error) {
            this.#tail(rec, `Artifact cleanup failed: ${error.message}`);
          }
        }
        if (rec.status === "canceled") return await finish("canceled");
        throw controller.signal.reason || new Error("Job canceled");
      }
      await finish("succeeded", result || {});
    } catch (err) {
      if (rec.status === "canceled") await finish("canceled");
      else await finish("failed", {
        exitCode: err?.exitCode ?? null,
        error: String(timedOut ? `Job timed out after ${rec.timeoutMs}ms` : err),
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list(limit = 50) {
    return [...this.jobs.values()]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, Math.max(1, limit));
  }

  cancel(id) {
    const rec = this.jobs.get(id);
    if (!rec) return { ok: false, reason: "job not found" };
    if (TERMINAL.has(rec.status)) return { ok: false, reason: `job already ${rec.status}` };
    if (rec.status === "queued") {
      this.pending = this.pending.filter((x) => x !== id);
      rec.status = "canceled";
      rec.finishedAt = nowIso();
      this.#persist(rec);
      this.emit("finished", rec);
      this.#drain();
      return { ok: true, status: "canceled" };
    }
    rec.status = "canceled";
    this.#persist(rec);
    this.controllers.get(id)?.abort(new Error("Job canceled"));
    const child = this.children.get(id);
    if (child) child.kill("SIGKILL");
    return { ok: true, status: "canceling" };
  }

  /** Block until a job reaches a terminal state or the timeout elapses. */
  waitFor(id, timeoutMs = 600000) {
    const rec = this.jobs.get(id);
    if (!rec) return Promise.resolve(null);
    if (TERMINAL.has(rec.status)) return Promise.resolve(rec);
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        const cur = this.jobs.get(id);
        if (!cur || TERMINAL.has(cur.status)) return resolve(cur);
        if (Date.now() - started >= timeoutMs) return resolve(cur);
        setTimeout(tick, 500);
      };
      tick();
    });
  }

  stats() {
    return {
      concurrency: this.concurrency,
      running: this.running,
      queued: this.pending.length,
      total: this.jobs.size,
    };
  }
}
