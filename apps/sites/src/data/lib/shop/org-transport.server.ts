import { catalystUrl } from "../catalyst/bases";

export class PreviewError extends Error {
  constructor(readonly status: number) { super("Preview request failed"); }
}

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" };
const errors: Record<number, string> = {
  400: "Invalid request", 403: "Unavailable", 404: "Unavailable", 405: "Method not allowed",
  429: "Too many requests", 502: "Invalid catalogue response", 503: "Catalogue unavailable", 504: "Catalogue timed out",
};
// HTTP/2 can deliver a full grid before its first thumbnail finishes. Admit in
// arrival order, bounding the waiting list as well as the number of live reads.
// The request deadline includes the wait. Dropping a tab releases its place.
function readPool(capacity: number, waiting: number) {
  let active = 0;
  const queue = new Set<() => void>();
  function release() {
    const next = queue.values().next().value;
    if (next) next();
    else active--;
  }
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (active < capacity) {
      active++;
      return release;
    }
    if (queue.size >= waiting) throw new PreviewError(429);
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        queue.delete(grant);
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        queue.delete(grant);
        reject(signal.reason);
      };
      queue.add(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
    return release;
  };
}
const listingSlot = readPool(8, 16);
const mediaSlot = readPool(24, 120);

export async function servePreview(
  request: Request, isMedia: boolean, run: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const fail = (status: number) => Response.json({ error: errors[status] }, {
    status, headers: status === 429 ? { ...headers, "Retry-After": "1" } : headers,
  });
  if (process.env.SHOP_ORG_CATALOG_ENABLED !== "true") return fail(404);
  if (request.headers.get("sec-fetch-site") === "cross-site") return fail(403);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(isMedia ? 15_000 : 6_000)]);
  let release: (() => void) | undefined;
  try {
    release = await (isMedia ? mediaSlot : listingSlot)(signal);
    signal.throwIfAborted();
    const response = await run(signal);
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    return response;
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) return fail(504);
    return fail(error instanceof PreviewError ? error.status : 502);
  } finally {
    release?.();
  }
}

export async function boundedBytes(response: Response | Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new PreviewError(response instanceof Request ? 400 : 502);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new PreviewError(response instanceof Request ? 400 : 502);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

// Never forward visitor headers, sessions or credentials to a public service.
async function read(url: string, signal: AbortSignal, payload?: unknown, binary = false) {
  const response = await fetch(url, {
    signal, credentials: "omit", redirect: "error",
    ...(payload === undefined ? { headers: { Accept: binary ? "*/*" : "application/json" } }
      : { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload) }),
  });
  if (response.status !== 200 || (!binary && response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")) {
    await response.body?.cancel();
    throw new PreviewError(response.status === 429 ? 429 : response.status === 503 ? 503 : 502);
  }
  return boundedBytes(response, binary ? 8 * 1024 * 1024 : 1024 * 1024);
}

const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
const PEER = "https://peer.decentraland.org/content";

export async function listingsJson(path: string, signal: AbortSignal) {
  if (!/^\/(?:v3\/catalog\/unified|v1\/nfts)\?/.test(path)) throw new PreviewError(400);
  return json(await read("https://marketplace-api.decentraland.org" + path, signal));
}

export async function entitiesJson(pointers: string[], signal: AbortSignal) {
  return json(await read(PEER + "/entities/active", signal, { pointers }));
}

type ContentIdentity = { urn: string; entityId: string; hashes: string[] };
export async function previewPolicy(items: ContentIdentity[], signal: AbortSignal): Promise<boolean[]> {
  if (!items.length) return [];
  try {
    const url = catalystUrl() + "/internal/shop/catalog-preview-policy";
    const answer = json(await read(url, signal, { items })) as { allowed?: unknown };
    if (Array.isArray(answer.allowed) && answer.allowed.length === items.length && answer.allowed.every((x) => typeof x === "boolean")) {
      return answer.allowed;
    }
  } catch {
    // An unavailable check must never look like permission or an empty page.
  }
  throw new PreviewError(503);
}

export function remoteBytes(source: "map" | "content", path: string, signal: AbortSignal) {
  const prefix = source === "map" ? "https://api.decentraland.org/v1/" : PEER + "/contents/";
  return read(prefix + path, signal, undefined, true);
}
