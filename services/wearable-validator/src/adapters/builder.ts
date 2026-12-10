/**
 * The Builder side of a validation: a claim on the oldest open request, its lease extended while the job works, each
 * item's files from the Builder's storage, the pictures it draws stored under the claim, and the verdict posted under
 * the claim. Every call but the file reads is
 * signed with WEARABLE_VALIDATOR_CALLBACK_SECRET. The Builder's address comes from config, never from a request, so a
 * claim cannot point the job at another host.
 */
import { createHmac } from "node:crypto";
import type { IConfigComponent, ILoggerComponent } from "@well-known-components/interfaces";
import type { ReviewItem } from "../logic/review-request.js";

const TIMEOUT_MS = 30_000;
const CONCURRENCY = 6;
// the same cap an upload to the run server has: one item's files together
const DEFAULT_MAX_ITEM_BYTES = 32 * 1024 * 1024;
// the callback's backoff
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
export const SIGNATURE_HEADER = "x-wearable-validator-signature";
export const TIMESTAMP_HEADER = "x-wearable-validator-timestamp";

export interface IBuilderComponent {
  /** The claimed request as the Builder answers it, or undefined when none is open; rejects on any other answer. */
  claim(): Promise<unknown>;
  /** "lost" when the claim is no longer the request's current one (409); rejects on any other failure. */
  extend(validationId: string, claimId: string): Promise<"extended" | "lost">;
  /** Stores a PNG of the claim's item: its hash, or "lost" when the claim is no longer current (409); rejects on any other answer. */
  uploadPicture(validationId: string, claimId: string, itemId: string, png: Uint8Array): Promise<string | "lost">;
  /** The item's files by path; rejects past the per-item cap or when storage does not answer. */
  fetchFiles(item: ReviewItem): Promise<Map<string, Uint8Array>>;
  /** Rejects unless the verdict route answered 2xx within its retries. */
  postResult(collectionId: string, body: unknown): Promise<void>;
}

export interface BuilderComponents {
  config: IConfigComponent;
  logs: ILoggerComponent;
  /** Injectable so tests stand in for the Builder; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injectable so tests do not wait out the backoff. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * HMAC-SHA256 over `<timestamp>.<METHOD>.<path>.<raw body>` (`shared::validator_signature` on the node): the path is
 * the one requested, without its query, so a signature opens one route only.
 */
export function signature(secret: string, timestamp: string, method: string, path: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${method.toUpperCase()}.${path}.${body}`).digest("hex")}`;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const retryable = (status: number): boolean => status >= 500 || status === 408 || status === 429;

export async function createBuilderComponent(components: BuilderComponents): Promise<IBuilderComponent> {
  const { config, logs } = components;
  const fetchImpl = components.fetch ?? globalThis.fetch;
  const sleep = components.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = logs.getLogger("builder");
  // the node's builder API, e.g. https://node.example/builder-api
  const api = (await config.requireString("BUILDER_API_URL")).replace(/\/+$/, "");
  const secret = await config.requireString("WEARABLE_VALIDATOR_CALLBACK_SECRET");
  const maxItemBytes = (await config.getNumber("MAX_UPLOAD_BYTES")) ?? DEFAULT_MAX_ITEM_BYTES;

  /** One signed POST; every call is signed anew, since the Builder refuses a signature it has seen. */
  function signedPost(url: string, body: unknown): Promise<Response> {
    const text = JSON.stringify(body);
    const timestamp = String(Date.now());
    return fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: signature(secret, timestamp, "POST", new URL(url).pathname, text) },
      body: text,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  }

  return {
    async claim() {
      const res = await signedPost(`${api}/v1/validator/claims`, {});
      if (res.status === 204) return undefined;
      if (!res.ok) throw new Error(`The Builder answered ${res.status} to a claim.`);
      const answer = (await res.json()) as { data?: unknown };
      return answer.data;
    },

    async extend(validationId, claimId) {
      const res = await signedPost(`${api}/v1/validator/claims/${encodeURIComponent(validationId)}/lease`, { claimId });
      if (res.status === 409) return "lost";
      if (!res.ok) throw new Error(`The Builder answered ${res.status} to a lease extension.`);
      return "extended";
    },

    async uploadPicture(validationId, claimId, itemId, png) {
      const picture = Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64");
      const res = await signedPost(`${api}/v1/validator/claims/${encodeURIComponent(validationId)}/pictures`, { claimId, itemId, picture });
      if (res.status === 409) return "lost";
      if (!res.ok) throw new Error(`The Builder answered ${res.status} to a picture.`);
      const answer = (await res.json()) as { data?: { hash?: unknown } };
      if (typeof answer.data?.hash !== "string") throw new Error("The Builder answered a picture with no hash.");
      return answer.data.hash;
    },

    async fetchFiles(item) {
      // the Builder stores one file per body shape: male/x.glb and female/x.glb are often the same bytes under one hash,
      // downloaded and counted once, as the catalyst counts a deployment's size
      const byHash = new Map<string, Uint8Array>();
      const queue = [...new Set(Object.values(item.contents))];
      let bytes = 0;
      const worker = async (): Promise<void> => {
        for (let hash = queue.shift(); hash; hash = queue.shift()) {
          // the route redirects to the storage bucket; fetch follows it
          const res = await fetchImpl(`${api}/v1/storage/contents/${hash}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
          if (!res.ok) throw new Error(`Builder storage answered ${res.status} for "${Object.keys(item.contents).find((file) => item.contents[file] === hash)}".`);
          const data = new Uint8Array(await res.arrayBuffer());
          bytes += data.byteLength;
          if (bytes > maxItemBytes) throw new Error(`The item's files exceed ${Math.round(maxItemBytes / 1048576)} MB.`);
          byHash.set(hash, data);
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      return new Map(Object.entries(item.contents).map(([file, hash]) => [file, byHash.get(hash)!]));
    },

    async postResult(collectionId, body) {
      const url = `${api}/v1/collections/${encodeURIComponent(collectionId)}/validation-result`;
      for (let attempt = 0; ; attempt++) {
        let res: Response | undefined;
        let reason = "";
        try {
          res = await signedPost(url, body);
        } catch (error) {
          reason = reasonOf(error);
        }
        if (res?.ok) {
          log.info("result posted", { collection: collectionId, attempts: attempt + 1 });
          return;
        }
        // a refusal the Builder meant (another 4xx) is final
        if (res && !retryable(res.status)) throw new Error(`The Builder answered ${res.status} to the verdict for collection ${collectionId}.`);
        if (res) reason = `HTTP ${res.status}`;
        if (attempt >= RETRY_DELAYS_MS.length) throw new Error(`The Builder did not take the verdict for collection ${collectionId}: ${reason}.`);
        log.warn("verdict not taken: retrying", { collection: collectionId, attempt: attempt + 1, reason });
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  };
}
