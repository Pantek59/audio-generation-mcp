/**
 * comfyui.js — minimal ComfyUI REST client for the audio generation runners
 * (and the comfyui_status health tool). Origin-validated base URL, submit an
 * API-format workflow via POST /prompt, poll GET /history/{prompt_id},
 * download outputs via GET /view, plus read-only /system_stats, /queue and
 * /object_info probes.
 *
 * Queue safety: ComfyUI is shared with hyperframes-mcp (Fish Audio TTS), so
 * cancellation never touches foreign prompts — deleteQueuedPrompt() removes
 * only our own pending prompt, and interruptIfRunning() sends /interrupt only
 * when our prompt_id is the one currently executing (ComfyUI runs a single
 * prompt at a time on a device); otherwise the cancel is left to delete-only.
 */
import { randomUUID } from "node:crypto";
import { describeFetchError, validateHttpOrigin, upstreamFetch } from "./fetch-utils.js";

const MAX_JSON_BYTES = 32 * 1024 * 1024;

export function getComfyConfig(env = process.env) {
  return {
    baseUrl: String(env.COMFYUI_BASE_URL || "").trim(),
    apiKey: String(env.COMFYUI_API_KEY || "").trim(),
  };
}

export { describeFetchError };

export function createComfyClient({ baseUrl, apiKey, fetchImpl = globalThis.fetch } = {}) {
  baseUrl = String(baseUrl || "").trim();
  const base = validateHttpOrigin(baseUrl, "ComfyUI", "COMFYUI_BASE_URL");
  apiKey = String(apiKey || "").trim();
  if (typeof fetchImpl !== "function") throw new Error("This Node.js runtime does not provide fetch");

  const endpoint = (pathname) => new URL(pathname, base);
  const headers = () => {
    const out = {};
    if (apiKey) out.authorization = `Bearer ${apiKey}`;
    return out;
  };

  async function readBoundedResponse(response, maxBytes) {
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`ComfyUI response exceeds the ${maxBytes}-byte limit`);
    }
    if (!response.body) throw new Error("ComfyUI returned an empty response");
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error(`ComfyUI response exceeds the ${maxBytes}-byte limit`);
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, size);
  }

  async function readJson(response, maxBytes = MAX_JSON_BYTES) {
    const buffer = await readBoundedResponse(response, maxBytes);
    let parsed;
    try {
      parsed = JSON.parse(buffer.toString("utf8"));
    } catch {
      throw new Error("ComfyUI returned malformed JSON");
    }
    return parsed;
  }

  function statusError(what) {
    return (response) => `ComfyUI ${what} returned HTTP ${response.status}`;
  }

  return {
    baseUrl,
    endpoint,

    /** GET /system_stats — parsed JSON (version, GPU info) or throws. */
    async systemStats(signal) {
      const response = await upstreamFetch(fetchImpl, endpoint("/system_stats"), {
        headers: { accept: "application/json", ...headers() },
        signal,
        redirect: "error",
      }, "ComfyUI status request");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("status request")(response));
      }
      return readJson(response);
    },

    /** GET /object_info — full node registry (large; capped). */
    async objectInfo(signal) {
      const response = await upstreamFetch(fetchImpl, endpoint("/object_info"), {
        headers: { accept: "application/json", ...headers() },
        signal,
        redirect: "error",
      }, "ComfyUI node registry request");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("node registry request")(response));
      }
      return readJson(response);
    },

    /** Combo options for one widget of one node class, or null. */
    async comboOptions(classType, inputName, signal) {
      const info = await this.objectInfo(signal);
      const def = info?.[classType]?.input?.required?.[inputName];
      if (!def || !Array.isArray(def)) return null;
      // Newer ComfyUI: [options[], meta]; older: ["COMBO", { options }].
      if (Array.isArray(def[0]) && def[0].every((o) => typeof o === "string")) return def[0];
      let options = def[1]?.options ?? def[1];
      if (options && typeof options === "object" && !Array.isArray(options)) {
        options = Array.isArray(options.options) ? options.options : Object.keys(options);
      }
      return Array.isArray(options) ? options.filter((o) => typeof o === "string") : null;
    },

    /** GET /queue — { running, pending } counts only. */
    async queueState(signal) {
      const response = await upstreamFetch(fetchImpl, endpoint("/queue"), {
        headers: { accept: "application/json", ...headers() },
        signal,
        redirect: "error",
      }, "ComfyUI queue request");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("queue request")(response));
      }
      const data = await readJson(response);
      return {
        running: Array.isArray(data?.running) ? data.running.length : 0,
        pending: Array.isArray(data?.pending) ? data.pending.length : 0,
      };
    },

    /** GET /queue — full entry arrays with prompt_ids. */
    async queueDetails(signal) {
      const response = await upstreamFetch(fetchImpl, endpoint("/queue"), {
        headers: { accept: "application/json", ...headers() },
        signal,
        redirect: "error",
      }, "ComfyUI queue request");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("queue request")(response));
      }
      const data = await readJson(response);
      const ids = (entries) => (Array.isArray(entries) ? entries.map((e) => e?.[1] ?? e?.prompt_id ?? null) : []);
      return { running: ids(data?.running), pending: ids(data?.pending) };
    },

    /** POST /queue {delete} — remove queued prompts by id. */
    async deleteQueuedPrompt(promptId, signal) {
      const response = await upstreamFetch(fetchImpl, endpoint("/queue"), {
        method: "POST",
        headers: { accept: "application/json", ...headers(), "content-type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
        signal,
        redirect: "error",
      }, "ComfyUI queue-delete request");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("queue-delete request")(response));
      }
      await response.body?.cancel().catch(() => {});
      return true;
    },

    /** POST /interrupt — interrupt the currently executing prompt. */
    async interruptRunning(signal) {
      const response = await upstreamFetch(fetchImpl, endpoint("/interrupt"), {
        method: "POST",
        headers: { ...headers() },
        signal,
        redirect: "error",
      }, "ComfyUI interrupt request");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("interrupt request")(response));
      }
      await response.body?.cancel().catch(() => {});
      return true;
    },

    /** Cancel without touching foreign prompts. Returns what was done. */
    async cancelOwnPrompt(promptId, signal) {
      const result = { deleted: false, interrupted: false, foreignRunning: null };
      try {
        const details = await this.queueDetails(signal);
        const isPending = details.pending.includes(promptId);
        const isRunning = details.running.includes(promptId);
        result.foreignRunning = details.running.filter((id) => id !== promptId);
        if (isPending) {
          result.deleted = await this.deleteQueuedPrompt(promptId, signal);
        }
        if (isRunning && (details.running.length === 1 || result.foreignRunning.length === 0)) {
          // Our prompt is the one executing — interrupting stops it and only it.
          result.interrupted = await this.interruptRunning(signal);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // Cancellation is best-effort: never mask the cancel with an API error.
      }
      return result;
    },

    /** POST /prompt — submit an API-format workflow; returns the prompt id. */
    async submitWorkflow({ workflow, signal }) {
      const response = await upstreamFetch(fetchImpl, endpoint("/prompt"), {
        method: "POST",
        headers: { accept: "application/json", ...headers(), "content-type": "application/json" },
        body: JSON.stringify({ prompt: workflow, client_id: randomUUID() }),
        signal,
        redirect: "error",
      }, "ComfyUI workflow submission");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`ComfyUI rejected the workflow (HTTP ${response.status})`);
      }
      const data = await readJson(response);
      const nodeErrors = data?.node_errors && typeof data.node_errors === "object"
        ? Object.keys(data.node_errors).length
        : 0;
      if (nodeErrors > 0) {
        throw new Error(`ComfyUI rejected the workflow (${nodeErrors} node error${nodeErrors === 1 ? "" : "s"})`);
      }
      if (typeof data?.prompt_id !== "string" || !data.prompt_id) {
        throw new Error("ComfyUI did not return a prompt_id");
      }
      return data.prompt_id;
    },

    /** GET /history/{prompt_id} — the workflow entry, or null until known. */
    async history(promptId, signal) {
      const response = await upstreamFetch(fetchImpl, endpoint(`/history/${encodeURIComponent(promptId)}`), {
        headers: { accept: "application/json", ...headers() },
        signal,
        redirect: "error",
      }, "ComfyUI history request");
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("history request")(response));
      }
      const data = await readJson(response);
      const entry = data?.[promptId];
      return entry && typeof entry === "object" ? entry : null;
    },

    /** Poll /history until the workflow completes; rejects on execution error. */
    async waitForCompletion({ promptId, signal, pollMs = 1000, onQueued } = {}) {
      const sleep = () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, pollMs);
        function onAbort() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(signal.reason || new Error("Job canceled"));
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      let seen = false;
      for (;;) {
        if (signal?.aborted) throw signal.reason || new Error("Job canceled");
        const entry = await this.history(promptId, signal);
        if (entry) {
          if (!seen) {
            seen = true;
            onQueued?.(entry);
          }
          const status = entry.status || {};
          if (status.status_str === "error") {
            throw new Error("ComfyUI reported an execution error for the workflow");
          }
          if (status.completed || status.status_str === "success") return entry.outputs || {};
        }
        await sleep();
      }
    },

    /** GET /view — download an output artifact, capped at maxBytes. */
    async fetchOutput({ filename, subfolder, type, maxBytes, signal }) {
      const url = new URL("/view", base);
      url.searchParams.set("filename", String(filename || ""));
      url.searchParams.set("subfolder", String(subfolder || ""));
      url.searchParams.set("type", String(type || "output"));
      const response = await upstreamFetch(fetchImpl, url, {
        headers: headers(),
        signal,
        redirect: "error",
      }, "ComfyUI output download");
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(statusError("output download")(response));
      }
      return readBoundedResponse(response, maxBytes);
    },
  };
}
