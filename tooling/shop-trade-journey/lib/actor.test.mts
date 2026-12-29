import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Browser } from "playwright-core";
import { leaked, openActor, relayFull } from "./actor.mts";

const KEY = `0x${"11".repeat(32)}` as const;
const SITE = "https://testnet.example.com";

/** A window of a browser that opens nothing, and what became of each request its page made. */
async function opened(holds: boolean) {
  type Route = { request: () => { method: () => string; url: () => string }; abort: () => void; fallback: () => void };
  const routes: { matches: (url: URL) => boolean; handler: (r: Route) => void }[] = [];
  type Source = { frame: { url: () => string }; page: { mainFrame: () => unknown } };
  let toWallet!: (source: Source, req: { method: string }) => Promise<unknown>;
  const page = { on: () => {}, evaluate: async () => {} };
  const context = {
    setDefaultNavigationTimeout: () => {}, exposeBinding: async (_: string, to: typeof toWallet) => void (toWallet = to), addInitScript: async () => {}, newPage: async () => page,
    route: async (matches: (url: URL) => boolean, handler: (r: Route) => void) => void routes.push({ matches, handler }),
  };
  const actor = await openActor({ newContext: async () => context } as unknown as Browser, { name: "A", key: KEY, allowedTo: [], sites: SITE, holds });
  const ask = (method: string, path: string) => {
    let end = "sent";
    for (const { matches, handler } of routes) if (matches(new URL(path, SITE))) handler({ request: () => ({ method: () => method, url: () => `${SITE}${path}` }), abort: () => void (end = "cut off"), fallback: () => {} });
    return end;
  };
  /** The wallet's answer to a page at `url`, or to a frame of it. */
  const from = (url: string, main = true) => {
    const frame = { url: () => url };
    return toWallet({ frame, page: { mainFrame: () => (main ? frame : {}) } }, { method: "eth_chainId" });
  };
  return { actor, ask, from };
}

describe("who reaches a window's wallet", () => {
  it("is the site's own page, and no frame or other site", async () => {
    const { from } = await opened(true);
    const refused = async (...who: Parameters<typeof from>) => JSON.stringify(await from(...who));
    assert.match(await refused(`${SITE}/shop`), /0x13882/);
    assert.match(await refused(`${SITE}/preview`, false), /a frame of https:\/\/testnet\.example\.com is not the Shop's page/);
    assert.match(await refused("https://other.example.com/shop"), /https:\/\/other\.example\.com is not the Shop's page/);
    assert.match(await refused("about:blank"), /is not the Shop's page/);
  });
});

describe("a window of a run that may send nothing", () => {
  it("cuts off what its page sends to the relay or signs for the Shop, and says so", async () => {
    const { actor, ask } = await opened(true);
    assert.equal(actor.wallet.holds, true);
    assert.equal(leaked([actor]), null);
    assert.deepEqual([ask("POST", "/transactions"), ask("POST", "/shop-api/v1/trades"), ask("GET", "/shop-api/v1/trades"), ask("POST", "/shop-api/v1/purchase-offers")], ["cut off", "cut off", "sent", "sent"]);
    assert.equal(leaked([actor]), "A's page tried to send to /transactions; A's page tried to send to /shop-api/v1/trades");
  });
  it("cuts off a rental, a discount and the Credits a purchase would take too", async () => {
    const { ask } = await opened(true);
    for (const path of ["/shop-api/v1/rentals-listings", "/shop-api/v1/coupons", "/shop-api/v1/credit-authorizations", "/shop-api/v1/credit-authorizations/batch", "/shop-api/v1/credit-authorizations/publication", "/credits/credits/authorize", "/credits/credits/authorize-publication", "/shop-api/v1/pack-orders"]) assert.equal(ask("POST", path), "cut off", path);
  });
  it("tells of a call signed for the relay's stand-in that went somewhere else", async () => {
    const { actor } = await opened(true);
    const [first, second] = [`0x${"ab".repeat(65)}`, `0x${"cd".repeat(65)}`] as const;
    // Asked for twice and sent twice, it is one call.
    actor.wallet.standIn = { signed: [first, first], got: [`0x00${"AB".repeat(64)}1b`, `0x00${"ab".repeat(65)}`] };
    assert.equal(leaked([actor]), null);
    actor.wallet.standIn.signed.push(second);
    assert.equal(leaked([actor]), "A's wallet signed a call that the relay's stand-in never got");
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

describe("relayFull", () => {
  const relay = (...codes: (string | undefined)[]) => codes.map((code) => ({ status: 400, hash: null, ...(code ? { code } : {}) }));
  it("tells a relay that takes no more calls from one that refuses a call", () => {
    assert.equal(relayFull([{ name: "A", relay: relay(undefined, "expectation_failed") }]), null);
    assert.match(relayFull([{ name: "A", relay: relay("expectation_failed") }, { name: "B", relay: relay("quota_reached") }])!, /no more calls from B/);
    assert.match(relayFull([{ name: "A", relay: relay("relay_budget_spent") }])!, /no more free calls from anybody/);
  });
});
