import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createComfyClient } from "../src/comfyui.js";

/** Stub ComfyUI REST server for queue/cancel behaviour. */
function comfyStub(state) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const body = await new Promise((r) => {
      const c = [];
      req.on("data", (d) => c.push(d));
      req.on("end", () => r(c.length ? JSON.parse(Buffer.concat(c).toString()) : {}));
    });
    if (url.pathname === "/queue") {
      if (req.method === "POST" && body.delete) {
        state.deleted = [...(state.deleted || []), ...body.delete];
        state.pending = state.pending.filter((x) => !body.delete.includes(x[1] ?? x));
        return res.end("{}");
      }
      return res.end(JSON.stringify({
        running: state.running.map((r) => (Array.isArray(r) ? r : [null, r])),
        pending: state.pending.map((p) => (Array.isArray(p) ? p : [null, p])),
      }));
    }
    if (url.pathname === "/interrupt") {
      state.interrupted = true;
      return res.end("{}");
    }
    if (url.pathname === "/system_stats") {
      return res.end(JSON.stringify({ system: { comfyui_version: "0.47.0" }, devices: [{ name: "RTX", type: "cuda", vram_total: 16, vram_free: 8 }] }));
    }
    res.writeHead(404);
    res.end("{}");
  });
}

async function listen(srv) {
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  return `http://127.0.0.1:${port}`;
}

async function closeServer(srv) {
  if (!srv) return;
  srv.closeIdleConnections?.();
  await new Promise((r) => srv.close(r));
}

test("queue details and counts read both shapes", async (t) => {
  const state = { running: [["1", "prompt-abc"]], pending: [["2", "prompt-def"]] };
  const srv = comfyStub(state);
  const base = await listen(srv);
  const client = createComfyClient({ baseUrl: base });
  assert.deepEqual(await client.queueState(), { running: 1, pending: 1 });
  assert.deepEqual(await client.queueDetails(), { running: ["prompt-abc"], pending: ["prompt-def"] });
  t.after(() => closeServer(srv));
});

test("cancelOwnPrompt deletes only its own pending prompt", async (t) => {
  const state = { running: [[null, "other-running"]], pending: [[null, "ours"], [null, "theirs"]] };
  const srv = comfyStub(state);
  const base = await listen(srv);
  const client = createComfyClient({ baseUrl: base });
  const result = await client.cancelOwnPrompt("ours");
  assert.deepEqual(state.deleted, ["ours"]);
  assert.equal(result.deleted, true);
  // foreign prompt still running → NO interrupt was sent
  assert.equal(result.interrupted, false);
  assert.deepEqual(state.pending, [[null, "theirs"]]);
  t.after(() => closeServer(srv));
});

test("cancelOwnPrompt interrupts only when ours is the sole running prompt", async (t) => {
  const ours = { running: [[null, "ours"]], pending: [] };
  const srv = comfyStub(ours);
  const base = await listen(srv);
  const client = createComfyClient({ baseUrl: base });
  const result = await client.cancelOwnPrompt("ours");
  assert.equal(result.interrupted, true);
  // With a foreign prompt also "running" (multi-device edge), do not interrupt.
  const shared = { running: [[null, "ours"], [null, "fish-tts"]], pending: [] };
  const srv2 = comfyStub(shared);
  const base2 = await listen(srv2);
  const client2 = createComfyClient({ baseUrl: base2 });
  const result2 = await client2.cancelOwnPrompt("ours");
  assert.equal(result2.interrupted, false);
  assert.equal(shared.interrupted, undefined);
  t.after(() => closeServer(srv));
  t.after(() => closeServer(srv2));
});

test("cancelOwnPrompt is best-effort against a down ComfyUI", async (t) => {
  const client = createComfyClient({ baseUrl: "http://127.0.0.1:1" });
  const result = await client.cancelOwnPrompt("x");
  assert.deepEqual(result, { deleted: false, interrupted: false, foreignRunning: null });
});

test("origin validation rejects unusable bases", () => {
  assert.throws(() => createComfyClient({}), /COMFYUI_BASE_URL/);
  assert.throws(() => createComfyClient({ baseUrl: "http://comfy:8188/sub" }), /without credentials or a path/);
  assert.throws(() => createComfyClient({ baseUrl: "http://user:pass@comfy:8188" }), /without credentials or a path/);
});

test("objectInfo parses combo definitions in both serializations", async (t) => {
  const NEW = { "CheckpointLoaderSimple": { input: { required: { ckpt_name: [["a.safetensors", "b.safetensors"], { tooltip: "the name" }] } } } };
  const LEGACY = { "CheckpointLoaderSimple": { input: { required: { ckpt_name: ["COMBO", { options: ["a.safetensors"] }] } } } };
  const serve = (payload) => createServer((req, res) => {
    if (req.url === "/object_info") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(payload));
    }
    res.writeHead(404);
    res.end("{}");
  });
  const srv1 = serve(NEW);
  const srv2 = serve(LEGACY);
  const base1 = await listen(srv1);
  const base2 = await listen(srv2);
  const c1 = createComfyClient({ baseUrl: base1 });
  const c2 = createComfyClient({ baseUrl: base2 });
  assert.deepEqual(await c1.comboOptions("CheckpointLoaderSimple", "ckpt_name"), ["a.safetensors", "b.safetensors"]);
  assert.deepEqual(await c2.comboOptions("CheckpointLoaderSimple", "ckpt_name"), ["a.safetensors"]);
  t.after(() => closeServer(srv1));
  t.after(() => closeServer(srv2));
});
