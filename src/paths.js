/**
 * paths.js — workspace/project path safety and no-overwrite publishing for
 * generated audio. Same protections as hyperframes-mcp asset-ops: all reads
 * and writes stay under the workspace; outputs are published into
 * <project>/assets/audio/ with a unique, non-replacing name; project-relative
 * paths (e.g. assets/audio/bed-a1b2.wav) are what tools return.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";

function inside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

export function validateProjectName(project) {
  if (typeof project !== "string" || !project.trim() || project.includes("\0") || project.includes("\\") ||
      path.isAbsolute(project) || path.win32.isAbsolute(project)) {
    throw new Error("Project name must be a relative folder name");
  }
  if (project.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Project name must stay inside the workspace");
  }
  const name = project.trim().replace(/\/+$/, "");
  return name;
}

/** Resolve + validate an existing project directory. Errors are actionable. */
export async function resolveProjectDir(workspace, project) {
  if (!workspace) throw new Error("Workspace is not configured");
  const name = validateProjectName(project);
  const workspaceReal = await fs.realpath(workspace).catch(() => null);
  if (!workspaceReal) throw new Error(`Workspace is missing: ${workspace}`);
  const projectReal = await fs.realpath(path.join(workspaceReal, name.split("/").join(path.sep))).catch(() => null);
  if (!projectReal || !inside(workspaceReal, projectReal)) {
    throw new Error(`Project "${name}" is missing or outside the workspace`);
  }
  const stat = await fs.stat(projectReal);
  if (!stat.isDirectory()) throw new Error(`Project "${name}" is not a directory`);
  return { name, workspaceReal, projectReal };
}

/**
 * Resolve (and create if missing) <project>/assets — the shared convention
 * with hyperframes-mcp.
 */
export async function resolveAssetsDir({ projectReal }) {
  const requested = path.join(projectReal, "assets");
  const assetsReal = await fs.realpath(requested).catch(() => null);
  if (!assetsReal || !inside(projectReal, assetsReal)) {
    throw new Error("Project assets directory is missing or unsafe");
  }
  const stat = await fs.stat(assetsReal);
  if (!stat.isDirectory()) throw new Error("Project assets directory is not a directory");
  return assetsReal;
}

/**
 * Resolve <project>/assets/audio, creating it on demand. Audio outputs live
 * there and therefore show up in hyperframes-mcp list_assets.
 */
export async function resolveAudioDir({ workspace, projectReal }) {
  const assetsReal = await resolveAssetsDir({ projectReal });
  if (!workspace) throw new Error("Workspace is not configured");
  const audioReal = path.join(assetsReal, "audio");
  await fs.mkdir(audioReal, { recursive: true });
  const checked = await fs.realpath(audioReal);
  if (!inside(assetsReal, checked)) {
    throw new Error("Project assets/audio directory escaped assets/");
  }
  return checked;
}

function sanitizeSlug(name) {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug;
}

/** Validate a user-provided output file name (project-relative, assets/audio). */
export function validateAudioName(filename) {
  if (typeof filename !== "string" || !filename.trim() || filename.includes("\0") || filename.includes("\\") ||
      path.isAbsolute(filename) || path.win32.isAbsolute(filename)) {
    throw new Error("Output name must be relative to assets/audio/");
  }
  const rel = filename.replace(/^assets\/audio\//, "").replace(/^audio\//, "");
  if (rel.startsWith("../")) throw new Error("Output name must stay inside assets/audio/");
  const parts = rel.split("/").filter((p) => p !== "");
  if (parts.length === 0) throw new Error("Output name must not be empty");
  if (parts.some((part) => part === "." || part === "..")) {
    throw new Error("Output name must stay inside assets/audio/");
  }
  return parts.join("/");
}

/**
 * Publish generated audio bytes under <project>/assets/audio/<slug>-<4hex>.<ext>
 * without ever overwriting an existing file: a private temp file is written,
 * re-validated, then hard-linked into place (fs.link fails if the target
 * exists — retry with a fresh suffix). Returns { path, artifactPath, cleanup }.
 */
export async function publishAudioOutput({
  workspace,
  projectReal,
  name,
  extension = ".wav",
  bytes,
  jobId,
  signal,
}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error("Generated audio is empty");
  }
  if (typeof jobId !== "string" || !/^[A-Za-z0-9-]+$/.test(jobId)) throw new Error("Invalid job id");
  const ext = typeof extension === "string" && /^\.[a-z0-9]{1,8}$/i.test(extension)
    ? extension.toLowerCase()
    : ".wav";
  const slug = sanitizeSlug(name) || "audio";
  const audioReal = await resolveAudioDir({ workspace, projectReal });

  let published = false;
  let identity;
  let outputReal;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    if (attempt > 50) throw new Error("Could not find a free output file name in assets/audio/");
    const suffix = randomBytes(2).toString("hex");
    const candidate = path.join(audioReal, `${slug}-${suffix}${ext}`);
    let handle;
    try {
      handle = await fs.open(candidate, "wx", 0o644);
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    try {
      outputReal = candidate;
      await handle.writeFile(bytes);
      await handle.sync();
      identity = await handle.stat();
      break;
    } finally {
      await handle.close().catch(() => {});
    }
  }
  try {
    if (signal?.aborted) throw signal.reason || new Error("Job canceled");
    const st = await fs.lstat(outputReal);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("Output must be a regular file");
    if (st.dev !== identity.dev || st.ino !== identity.ino) throw new Error("Output changed before publication");
    if (signal?.aborted) throw signal.reason || new Error("Job canceled");
    published = true;
  } catch (error) {
    await fs.unlink(outputReal).catch(() => {});
    throw error;
  }
  // Project-relative, posix-style path, exactly what job results return.
  const relToWorkspace = path.relative((await fs.realpath(workspace)), outputReal).split(path.sep).join("/");
  const relToProject = path.relative((await fs.realpath(projectReal)), outputReal).split(path.sep).join("/");
  const cleanup = async () => {
    if (!published) return false;
    const stat = await fs.lstat(outputReal).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat || !stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
    await fs.unlink(outputReal);
    return true;
  };
  return {
    path: outputReal,
    cleanup,
    artifactPath: relToWorkspace,
    projectPath: relToProject,
  };
}

/**
 * Resolve an existing file inside <project>/assets/** for inspection inputs.
 * Accepts "assets/audio/x.wav" (project-relative) or "audio/x.wav"
 * (audio-relative); traversal and symlinks escaping assets/ are refused.
 */
export async function resolveAssetFile({ workspace, projectReal, filename, maxBytes }) {
  if (typeof filename !== "string" || !filename.trim() || filename.includes("\0") || filename.includes("\\") ||
      path.isAbsolute(filename) || path.win32.isAbsolute(filename)) {
    throw new Error("Filename must be relative to assets/");
  }
  let rel = filename.trim();
  const first = rel.split("/")[0];
  // The "assets/" namespace is stripped for convenience; "audio/…" stays as
  // a natural sub-path under assets/.
  if (first === "assets") rel = rel.slice("assets/".length);
  if (!rel) throw new Error("Filename must not be empty");
  const assetsReal = await resolveAssetsDir({ projectReal });
  const candidate = path.resolve(assetsReal, rel);
  if (!inside(assetsReal, candidate)) throw new Error("Filename must stay inside assets/");
  const real = await fs.realpath(candidate).catch(() => null);
  if (!real || !inside(assetsReal, real)) throw new Error(`Asset is missing or outside assets/: ${filename}`);
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new Error("Asset must be a regular file");
  if (maxBytes && stat.size > maxBytes) throw new Error(`Asset exceeds the ${maxBytes}-byte limit`);
  return { assetsReal, path: real, stat, projectPath: rel };
}

export function randomHex4() {
  return randomBytes(2).toString("hex");
}

export function randomJobId() {
  return randomUUID();
}
