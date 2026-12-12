/**
 * fetch-utils.js — helpers for outbound calls (ComfyUI). Mirrors
 * hyperframes-mcp: Surface the OS error code hidden behind Node's opaque
 * "TypeError: fetch failed" and reject non-origin base URLs so a wrong
 * COMFYUI_BASE_URL is diagnosable from the error alone.
 */
export function describeFetchError(error) {
  const message = String(error?.message || error || "request failed");
  const code = error?.cause?.code || error?.code;
  return code ? `${message} (${code})` : message;
}

export function validateHttpOrigin(baseUrl, what, envVar) {
  if (!baseUrl) throw new Error(`${what} is not configured: set ${envVar}`);
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error(`${envVar} must be a valid HTTP(S) base URL`);
  }
  if (!new Set(["http:", "https:"]).has(base.protocol) || base.username || base.password ||
      base.search || base.hash || (base.pathname !== "/" && base.pathname !== "")) {
    throw new Error(`${envVar} must be an HTTP(S) origin without credentials or a path`);
  }
  return base;
}

export async function upstreamFetch(fetchImpl, url, init, what) {
  if (typeof fetchImpl !== "function") throw new Error("This Node.js runtime does not provide fetch");
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    if (init?.signal?.aborted && error.name === "AbortError") throw error;
    throw new Error(`${what} (${url.origin}) request failed: ${describeFetchError(error)}`);
  }
}
