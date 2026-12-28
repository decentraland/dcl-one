// from: marketplace@f3956826:webapp/src/modules/sagas.ts (createSSEConnection).
//       Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd.
// The balance stream needs a signed GET. Use fetch with the host's signer because
// EventSource cannot sign the request. The caller falls back to polling after bounded retries.

import type { ShopClient } from "@shop/api/shop";
import type { ShopSigner } from "@shop/api/signer";
import { decodeUserCredits, type UserCreditsResponse } from "@shop/credits/credits";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

export type StreamHandle = { close(): void };

/** Parse `data:` lines of a server-sent-events chunk stream, one JSON message per event. */
export function parseSseChunk(buffer: string): { events: string[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const events = parts
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n"),
    )
    .filter((d) => d.length > 0);
  return { events, rest };
}

/**
 * Follow `GET /shop-api/v1/users/{address}/credits/stream`. `onBalance` gets each decoded update;
 * `onGiveUp` fires after the retries, and the caller keeps polling instead.
 */
export function openCreditsStream(opts: {
  address: string;
  signer: ShopSigner;
  client?: ShopClient;
  fetchImpl?: typeof fetch;
  onBalance: (credits: UserCreditsResponse) => void;
  onGiveUp?: (error: unknown) => void;
  maxRetries?: number;
  retryMs?: number;
}): StreamHandle {
  const client = opts.client ?? shopClient();
  const fetchImpl = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const controller = new AbortController();
  let retries = 0;
  let closed = false;
  const run = async (): Promise<void> => {
    const url = client.credits.streamUrl(opts.address);
    const headers = await opts.signer.sign("GET", new URL(url, "http://shop.invalid").pathname, {});
    const res = await fetchImpl(url, { headers: { accept: "text/event-stream", ...headers }, signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`credits stream answered ${res.status}`);
    retries = 0;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("credits stream closed");
      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseSseChunk(buffer);
      buffer = rest;
      for (const data of events) {
        try {
          opts.onBalance(decodeUserCredits(JSON.parse(data)));
        } catch {
          // A malformed event is skipped, not fatal.
        }
      }
    }
  };
  const loop = async () => {
    while (!closed) {
      try {
        await run();
      } catch (e) {
        if (closed || (e as { name?: string })?.name === "AbortError") return;
        retries += 1;
        if (retries > (opts.maxRetries ?? 5)) {
          opts.onGiveUp?.(e);
          return;
        }
        await new Promise((r) => setTimeout(r, opts.retryMs ?? 3_000));
      }
    }
  };
  void loop();
  return {
    close() {
      closed = true;
      controller.abort();
    },
  };
}
