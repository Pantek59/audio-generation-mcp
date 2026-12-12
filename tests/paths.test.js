import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  validateProjectName,
  resolveProjectDir,
  resolveAudioDir,
  publishAudioOutput,
  resolveAssetFile,
  validateAudioName,
} from "../src/paths.js";

async function tempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "audio-paths-"));
  await fs.mkdir(path.join(root, "demo", "assets", "audio"), { recursive: true });
  await fs.mkdir(path.join(root, "outside"), { recursive: true });
  return root;
}

test("rejects traversal into the project name", async (t) => {
  const root = await tempWorkspace();
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  for (const bad of ["../demo", "..\\demo", "demo/..", "demo/../../outside", "/demo", "C:\\demo", "", "demo\0", "."]) {
    assert.throws(() => validateProjectName(bad), /Project name/, `${bad} must be refused`);
  }
  await assert.rejects(() => resolveProjectDir(root, "../outside"), /stay inside|missing or outside/);
  const okProject = await resolveProjectDir(root, "demo");
  assert.equal(okProject.name, "demo");
});

test("resolveAudioDir creates assets/audio and refuses escapes", async (t) => {
  const root = await tempWorkspace();
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = await resolveProjectDir(root, "demo");
  await fs.rm(path.join(project.projectReal, "assets", "audio"), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  const audio = await resolveAudioDir({ workspace: root, projectReal: project.projectReal });
  assert.ok(audio.endsWith(path.join("assets", "audio")));
  const stat = await fs.stat(audio);
  assert.ok(stat.isDirectory());
});

test("published outputs are unique and never overwrite", async (t) => {
  const root = await tempWorkspace();
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = await resolveProjectDir(root, "demo");
  const bytes = Buffer.from("RIFF....WAVEtest");
  const first = await publishAudioOutput({
    workspace: root, projectReal: project.projectReal, name: "bed", extension: ".wav", bytes, jobId: "job-1",
  });
  const second = await publishAudioOutput({
    workspace: root, projectReal: project.projectReal, name: "bed", extension: ".wav", bytes, jobId: "job-2",
  });
  assert.notEqual(first.path, second.path);
  assert.match(first.projectPath, /^assets\/audio\/bed-[a-f0-9]{4}\.wav$/);
  assert.equal((await fs.readFile(first.path)).toString().slice(0, 4), "RIFF");
  // cleanup removes exactly its own file
  assert.equal(await first.cleanup(), true);
  await assert.rejects(() => fs.stat(first.path), { code: "ENOENT" });
  assert.equal(await fs.stat(second.path).then(() => true), true);
});

test("publish refuses garbage input and cleans up empty output", async (t) => {
  const root = await tempWorkspace();
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = await resolveProjectDir(root, "demo");
  await assert.rejects(
    () => publishAudioOutput({ workspace: root, projectReal: project.projectReal, name: "x", extension: ".wav", bytes: Buffer.alloc(0), jobId: "j" }),
    /empty/
  );
  await assert.rejects(
    () => publishAudioOutput({ workspace: root, projectReal: project.projectReal, name: "x", extension: ".wav", bytes: Buffer.from("x"), jobId: "../bad" }),
    /Invalid job id/
  );
});

test("resolveAssetFile keeps reads inside assets/", async (t) => {
  const root = await tempWorkspace();
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = await resolveProjectDir(root, "demo");
  await fs.writeFile(path.join(project.projectReal, "assets", "audio", "clip.wav"), "audio");
  for (const bad of ["../../package.json", "..\\..\\evil", "/abs", "audio/../../demo/assets/x.wav", "", "\0"]) {
    await assert.rejects(
      () => resolveAssetFile({ workspace: root, projectReal: project.projectReal, filename: bad }),
      /Filename|not be empty|must stay|missing or outside/,
      bad
    );
  }
  const good = await resolveAssetFile({ workspace: root, projectReal: project.projectReal, filename: "audio/clip.wav" });
  assert.equal(good.projectPath, "audio/clip.wav");
  const assetsForm = await resolveAssetFile({ workspace: root, projectReal: project.projectReal, filename: "assets/audio/clip.wav" });
  assert.equal(assetsForm.path, good.path);
});

test("validateAudioName accepts plain slugs and audio-relative paths", () => {
  assert.equal(validateAudioName("bed"), "bed");
  assert.equal(validateAudioName("audio/bed-a1b2"), "bed-a1b2");
  assert.equal(validateAudioName("assets/audio/voice-1"), "voice-1");
  assert.equal(validateAudioName("music/cues/whoosh"), "music/cues/whoosh");
  for (const bad of ["../bed", "..\\bed", "/bed", "", "bed\0"]) {
    assert.throws(() => validateAudioName(bad), /Output name|Filename/, bad);
  }
});
