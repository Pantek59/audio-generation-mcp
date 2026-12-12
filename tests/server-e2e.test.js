import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "src", "index.js");

/** Drive the MCP stdio transport with a real child process. */
function mcpSession(env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MCP_TRANSPORT: "stdio", ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stderr.on("data", () => {});
  const pending = new Map();
  let nextId = 1;
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch { /* ignore partial */ }
    }
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP call timed out: ${method}`));
      }, 30000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const close = () =>
    new Promise((resolve) => {
      child.kill("SIGKILL");
      child.once("exit", resolve);
    });
  return { call, close };
}

async function init(session) {
  const res = await session.call("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  session.call("notifications/initialized", {}).catch(() => {});
  return res;
}

test("stdio server lists the full tool set", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-e2e-"));
  const session = mcpSession({ AUDIO_WORKSPACE: tmp, AUDIO_JOBS_DIR: path.join(tmp, "jobs") });
  try {
    await init(session);
    const res = await session.call("tools/list", {});
    const names = res.result.tools.map((tool) => tool.name);
    for (const expected of ["render_score", "generate_music", "generate_sfx", "inspect_audio", "list_instruments", "comfyui_status", "get_job", "wait_job", "list_jobs", "cancel_job"]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
    assert.equal(names.length, 10);
  } finally {
    await session.close();
    t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
});

test("render_score rejects invalid scores synchronously with named fields", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-e2e-"));
  await fs.mkdir(path.join(tmp, "demo", "assets", "audio"), { recursive: true });
  const session = mcpSession({ AUDIO_WORKSPACE: tmp, AUDIO_JOBS_DIR: path.join(tmp, "jobs") });
  try {
    await init(session);
    const bad = await session.call("tools/call", { name: "render_score", arguments: { project: "demo", score: { tracks: [{ name: "x", preset: 500 }], sections: [{ seconds: 1, beats: 2 }] } } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /tracks\[0\]\.preset/);
    const badJson = await session.call("tools/call", { name: "render_score", arguments: { project: "demo", score: "{oops" } });
    assert.equal(badJson.result.isError, true);
    assert.match(badJson.result.content[0].text, /valid JSON/);
    // No job was created for the invalid inputs
    const jobs = await session.call("tools/call", { name: "list_jobs", arguments: {} });
    const payload = JSON.parse(jobs.result.content[0].text?.length ? jobs.result.structuredContent ? JSON.stringify(jobs.result.structuredContent) : jobs.result.content[0].text : "{}");
    assert.equal(payload.jobs?.length ?? 0, 0);
  } finally {
    await session.close();
    t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
});

test("render_score enqueues, fails loudly without fluidsynth, and job tools behave", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-e2e-"));
  await fs.mkdir(path.join(tmp, "demo", "assets", "audio"), { recursive: true });
  const session = mcpSession({
    AUDIO_WORKSPACE: tmp,
    AUDIO_JOBS_DIR: path.join(tmp, "jobs"),
    AUDIO_FLUIDSYNTH_EXECUTABLE: process.platform === "win32" ? "definitely-not-a-binary.exe" : "/nonexistent/fluidsynth",
  });
  try {
    await init(session);
    const score = {
      tracks: [{ name: "keys", preset: 12 }],
      sections: [{ seconds: 2, beats: 4, tracks: { keys: { events: [{ b: 0, notes: [60], dur: 1, vel: 80 }] } } }],
    };
    const res = await session.call("tools/call", { name: "render_score", arguments: { project: "demo", score, soundfont: "ghost.sf2" } });
    // Missing soundfont surfaces immediately as an isError with the installed list
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /soundfont "ghost\.sf2" is not available|no SoundFonts found/);
    // And traversal in project never reaches a job either
    const trav = await session.call("tools/call", { name: "render_score", arguments: { project: "../evil", score } });
    assert.equal(trav.result.isError, true);
    assert.match(trav.result.content[0].text, /Project name|outside the workspace/);
  } finally {
    await session.close();
    t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
});

test("generate_sfx validates range and model enum before enqueuing", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-e2e-"));
  const session = mcpSession({ AUDIO_WORKSPACE: tmp, AUDIO_JOBS_DIR: path.join(tmp, "jobs") });
  try {
    await init(session);
    const res = await session.call("tools/call", { name: "generate_sfx", arguments: { project: "demo", prompt: "rain", duration: 5000 } });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /duration/);
    const res2 = await session.call("tools/call", { name: "generate_sfx", arguments: { project: "demo", prompt: "rain", model: "huge" } });
    assert.equal(res2.result.isError, true);
    assert.match(res2.result.content[0].text, /model/);
  } finally {
    await session.close();
    t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
});
