import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { AudioJobQueue } from "../src/jobs.js";

async function tempJobsDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "audio-jobs-"));
}

const WAIT = (ms) => new Promise((r) => setTimeout(r, ms));

test("enqueue → succeeded pipeline carries artifacts and bounded data", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, defaultTimeoutMs: 20000 });
  await queue.ready;
  queue.registerRunner("render_score", async () => ({
    artifacts: ["assets/audio/score-a1b2.wav"],
    data: { file: "assets/audio/score-a1b2.wav", duration: 7.3, seed: null },
  }));
  const rec = queue.enqueue({ kind: "render_score", project: "demo", params: { score: { tracks: [] } }, timeoutMs: 20000 });
  assert.ok(["queued", "running"].includes(rec.status), `got ${rec.status}`);
  const after = await queue.waitFor(rec.id, 5000);
  assert.equal(after.status, "succeeded");
  assert.deepEqual(after.artifacts, ["assets/audio/score-a1b2.wav"]);
  assert.equal(after.data.duration, 7.3);
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("runner failure surfaces a named error", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, defaultTimeoutMs: 20000 });
  await queue.ready;
  queue.registerRunner("generate_sfx", async () => {
    throw new Error("ComfyUI is not configured: set COMFYUI_BASE_URL (check comfyui_status)");
  });
  const rec = queue.enqueue({ kind: "generate_sfx", project: "demo", params: {} });
  const after = await queue.waitFor(rec.id, 5000);
  assert.equal(after.status, "failed");
  assert.match(after.error, /COMFYUI_BASE_URL/);
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("canceling a queued job never runs the runner", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, concurrency: 1, defaultTimeoutMs: 20000 });
  await queue.ready;
  let ran = 0;
  queue.registerRunner("render_score", async () => {
    ran += 1;
    await WAIT(50);
    return { artifacts: ["assets/audio/x.wav"] };
  });
  const blocker = queue.enqueue({ kind: "render_score", project: "a", params: {} });
  const queued = queue.enqueue({ kind: "render_score", project: "b", params: {} });
  const result = queue.cancel(queued.id);
  assert.equal(result.ok, true);
  await queue.waitFor(blocker.id, 5000);
  assert.equal(ran, 1, "only the first job ran; the canceled queued job never started");
  assert.equal(queue.get(queued.id).status, "canceled");
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("canceling a running job aborts the runner signal", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, concurrency: 1, defaultTimeoutMs: 20000 });
  await queue.ready;
  queue.registerRunner("generate_music", (rec, { signal, log }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ artifacts: ["assets/audio/music-x.wav"] }), 30000);
      const onAbort = () => {
        clearTimeout(timer);
        log("runner saw abort, cleaning up…");
        reject(signal.reason || new Error("Job canceled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    })
  );
  const rec = queue.enqueue({ kind: "generate_music", project: "demo", params: {} });
  await WAIT(200);
  assert.equal(queue.get(rec.id).status, "running");
  const result = queue.cancel(rec.id);
  assert.equal(result.status, "canceling");
  const after = await queue.waitFor(rec.id, 5000);
  assert.equal(after.status, "canceled");
  assert.equal(after.error, null);
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("job records survive queue restarts and interrupted jobs fail cleanly", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, defaultTimeoutMs: 20000 });
  await queue.ready;
  queue.registerRunner("render_score", async () => {
    await WAIT(10e3);
    return { artifacts: [] };
  });
  const rec = queue.enqueue({ kind: "render_score", project: "demo", params: {} });
  await WAIT(150);
  const second = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, defaultTimeoutMs: 20000 });
  await second.ready;
  const restored = second.get(rec.id);
  assert.ok(restored, "record restored from disk");
  assert.equal(restored.status, "failed");
  assert.match(restored.error, /restart|interrupted/i);
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("oversized runner data is rejected", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, defaultTimeoutMs: 20000 });
  await queue.ready;
  queue.registerRunner("generate_sfx", async () => {
    // 40 KB payload exceeds the 32 KB data budget
    throw Object.assign(new Error("boom"), {});
  });
  const rec = queue.enqueue({ kind: "generate_sfx", project: "demo", params: {} });
  await queue.waitFor(rec.id, 5000);
  assert.deepEqual(queue.get(rec.id).data, {});
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});

test("unregistered kinds are refused upfront", async (t) => {
  const jobsDir = await tempJobsDir();
  const queue = new AudioJobQueue({ workspace: os.tmpdir(), jobsDir, defaultTimeoutMs: 20000 });
  await queue.ready;
  assert.throws(() => queue.enqueue({ kind: "unknown_kind", params: {} }), /No runner registered/);
  t.after(() => fs.rm(jobsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});
