/**
 * proc.js — bounded child-process runner for fluidsynth/ffmpeg/ffprobe.
 * Captures stdout/stderr (bounded), forwards to the job tail via onLine,
 * kills on timeout or abort signal, and classifies failures.
 */
import { spawn as defaultSpawn } from "node:child_process";

const MAX_CAPTURE = 512 * 1024;

export async function runProc({
  spawnFn = defaultSpawn,
  command,
  args = [],
  timeoutMs = 600000,
  signal,
  onLine,
  stdin,
}) {
  if (typeof spawnFn !== "function") throw new Error("No spawn function provided");
  const child = spawnFn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let overLimit = false;
  let timedOut = false;

  const collect = (stream, sink) => {
    let buffer = "";
    const pushLines = (chunk, final = false) => {
      buffer += chunk;
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? "";
      for (const line of parts) deliver(line);
      if (final && buffer) deliver(buffer);
    };
    const deliver = (line) => {
      if (!line) return;
      if (stderr.length + stdout.length < MAX_CAPTURE) onLine?.(line);
    };
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      if (stderr.length + stdout.length + chunk.length > MAX_CAPTURE) overLimit = true;
      pushLines(chunk);
      sink(chunk);
    });
    const done = () => pushLines("", true);
    stream.on("end", done);
    stream.on("close", done);
  };
  collect(child.stdout, (c) => (stdout += c));
  collect(child.stderr, (c) => (stderr += c));

  let stdoutDone = Promise.resolve();
  if (child.stdout) stdoutDone = new Promise((r) => child.stdout.once("end", r));

  let settled = () => {};
  const exited = new Promise((resolve) => (settled = resolve));
  child.once("error", settled);
  child.once("close", () => settled(null));
  const rejectIfAborted = () => {
    timedOut = true;
    child.kill("SIGKILL");
  };
  const onAbort = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(rejectIfAborted, timeoutMs);
  timer.unref?.();

  if (stdin != null) {
    child.stdin.on("error", () => {});
    child.stdin.write(Buffer.concat([Buffer.from(stdin), Buffer.from("\n")]));
    child.stdin.end();
  } else {
    child.stdin.end();
  }

  try {
    await exited;
    await stdoutDone;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  const code = child.exitCode;
  if (signal?.aborted) {
    const error = new Error(signal.reason || "Job canceled");
    error.name = signal.reason?.name || "AbortError";
    throw error;
  }
  if (code === null) {
    // "error" event fired without an exit — surface stderr as context.
    const tail = stderr.trim().split(/\r?\n/).slice(-3).join(" | ");
    throw new Error(`${command} exited without a status${tail ? `: ${tail}` : ""}`);
  }
  return {
    code,
    stdout: stdout.slice(0, MAX_CAPTURE),
    stderr: stderr.slice(0, MAX_CAPTURE),
    timedOut,
    overLimit,
  };
}
