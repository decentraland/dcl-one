import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Browser } from "playwright-core";
import { leaked, openActor } from "./actor.mts";

const KEY = `0x${"11".repeat(32)}` as const;
const SITE = "https://testnet.example.com";

/** A window of a browser that opens nothing, and what became of each request its page made. */
async function opened(holds: boolean) {
  type Route = { request: () => { method: () => string; url: () => string }; abort: () => void; fallback: () => void };
  const routes: { matches: (url: URL) => boolean; handler: (r: Route) => void }[] = [];
  const page = { on: () => {}, evaluate: async () => {} };
  const context = {
    setDefaultNavigationTimeout: () => {}, exposeBinding: async () => {}, addInitScript: async () => {}, newPage: async () => page,
    route: async (matches: (url: URL) => boolean, handler: (r: Route) => void) => void routes.push({ matches, handler }),
  };
  const actor = await openActor({ newContext: async () => context } as unknown as Browser, { name: "A", key: KEY, allowedTo: [], sites: SITE, holds });
  const ask = (method: string, path: string) => {
    let end = "sent";
    for (const { matches, handler } of routes) if (matches(new URL(path, SITE))) handler({ request: () => ({ method: () => method, url: () => `${SITE}${path}` }), abort: () => void (end = "cut off"), fallback: () => {} });
    return end;
  };
  return { actor, ask };
}

describe("a window of a run that may send nothing", () => {
  it("cuts off what its page sends to the relay or signs for the Shop, and says so", async () => {
    const { actor, ask } = await opened(true);
    assert.equal(actor.wallet.holds, true);
    assert.equal(leaked([actor]), null);
    assert.deepEqual([ask("POST", "/transactions"), ask("POST", "/shop-api/v1/trades"), ask("GET", "/shop-api/v1/trades"), ask("POST", "/shop-api/v1/purchase-offers")], ["cut off", "cut off", "sent", "sent"]);
    assert.equal(leaked([actor]), "A's page tried to send to /transactions; A's page tried to send to /shop-api/v1/trades");
  });
  it("tells what its wallet agreed to all the same", async () => {
    const { actor } = await opened(true);
    actor.wallet.bound.push({ what: "to buy a new item" });
    assert.equal(leaked([actor]), "A's wallet agreed to buy a new item");
  });
  it("is told from one that sends for real", async () => {
    const { actor, ask } = await opened(false);
    assert.deepEqual([actor.wallet.holds, ask("POST", "/transactions")], [false, "sent"]);
  });
});
