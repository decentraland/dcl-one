import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Frame, Route } from "playwright-core";
import { CASES } from "./cases.mts";
import { flowsOf, tierOf } from "./levels.mts";
import { onPaper, type Person } from "./scenarios.mts";
import { rpcNodes } from "./funding.mts";
import { createHash } from "node:crypto";
import { AMOY, SEPOLIA } from "./places.mts";
import { localLobby, forbidWorldPayments, inWorld, visibleItems, worldRun } from "./cases-world.mts";

describe("opening the Shop in the world", () => {
  it("uses A alone, without video, gas or a request to pay", () => {
    const smoke = CASES.find(s => s.id === "IW-01")!;
    assert.deepEqual([flowsOf(smoke), tierOf(smoke), Object.keys(smoke.roles)], [["world"], "smoke", ["a"]]);
    assert.ok(smoke.inWorld && smoke.unfilmed && !smoke.sends);
    const plan = onPaper(smoke);
    assert.ok(plan.every(s => s.actor === "A" && !s.asks && !s.stops));
    assert.equal(plan.map(s => s.name).filter(n => /Cancel|Jump In|sidebar/.test(n)).length, 4);
  });

  it("requires a named case on the deployed site and a wallet that holds", () => {
    const s = CASES.find(s => s.id === "IW-01")!;
    assert.doesNotThrow(() => worldRun([s], ["IW-01"], false, true));
    for (const names of [["all"], [], ["IW-01", "UC-01a"]]) assert.throws(() => worldRun([s], names, false, true));
    assert.throws(() => worldRun([s], ["IW-01"], true, true));
    assert.throws(() => worldRun([s], ["IW-01"], false, false));
  });

  it("requires one named held case, two local forks and disposable accounts", async t => {
    const nodes = rpcNodes({ E2E_RPC_AMOY: "http://127.0.0.1:8545", E2E_RPC_SEPOLIA: "http://localhost:8546" });
    let bad = "";
    for (const { chain } of Object.values(nodes)) t.mock.method(chain, "request", async ({ method }: { method: string }) =>
      method === "eth_chainId" ? bad === "chain" ? 1 : chain.chain.id : bad === "client" ? "other" : "anvil/v1.0");
    const site = "https://127.0.0.1:4123";
    const smoke = CASES.find(s => s.id === "IW-01")!;
    const choice = CASES.find(s => s.id === "IW-19")!;
    const digest = (what: string) => createHash("sha256").update(what).digest("hex");
    const wallets = [AMOY.mana, SEPOLIA.mana];
    const verify = (origin = site, enabled = true, list = digest("unused"), checksum = digest(list)) =>
      localLobby(nodes, origin, enabled, { E2E_LOCAL_DENY_WALLETS: list, E2E_LOCAL_DENY_WALLETS_SHA256: checksum }, wallets);
    const allowed = await verify();
    assert.ok(allowed);
    for (const id of ["IW-01", "IW-04", "IW-05", "IW-19", "IW-20"]) {
      const row = CASES.find(s => s.id === id)!;
      assert.doesNotThrow(() => worldRun([row], [id], true, true, allowed));
      assert.throws(() => worldRun([row], [id], true, false, allowed));
      assert.throws(() => worldRun([row], [id], true, true, false));
    }
    assert.throws(() => worldRun([smoke, choice], [smoke.id, choice.id], true, true, allowed));
    assert.throws(() => worldRun([smoke], ["all"], true, true, allowed));
    assert.equal(await verify(site, false), false);
    for (const other of ["https://shop.example", "https://localhost", "https://127.0.0.1.example", site + "/path"])
      assert.equal(await verify(other), false);
    for (const address of wallets) assert.equal(await verify(site, true, digest(address.toLowerCase())), false);
    assert.equal(await verify(site, true, "bad"), false);
    assert.equal(await verify(site, true, digest("unused"), "wrong"), false);
    for (bad of ["chain", "client"]) assert.equal(await verify(), false);
  });

  it("waits for cards or an explicit empty result rather than the loading grid", async () => {
    for (const shop of [true, false]) for (const empty of [true, false]) {
      const log: string[] = [];
      const ready = { first: () => ready, or: () => ready, waitFor: async () => log.push("visible"), evaluateAll: async () => log.push("images") };
      const view = {
        locator: (selector: string) => { assert.match(selector, shop ? /article/ : /button.*aria-pressed/); return ready; },
        getByText: (match: RegExp) => {
          assert.ok(match.test(shop ? "Nothing on sale right now" : "No items in this category"));
          assert.ok(!match.test("Couldn't load your emotes"));
          return { isVisible: async () => empty };
        },
      };
      await visibleItems(view as unknown as Frame, shop);
      assert.deepEqual(log, empty ? ["visible"] : ["visible", "images"]);
    }
  });

  it("waits for the console to confirm entry, even when the sidebar is already there", async () => {
    for (const value of [false, "true", 1, null, true]) {
      const frame = { evaluate: async (run: () => Promise<boolean>) => {
        const window = { engine_console_command: async (line: string) => {
          assert.equal(line, "/world_state");
          return JSON.stringify({ inWorld: value });
        } };
        Object.assign(globalThis, { window });
        try { return await run(); } finally { Reflect.deleteProperty(globalThis, "window"); }
      } };
      assert.equal(await inWorld(frame as unknown as Frame), value === true);
    }
  });

  it("aborts both a reservation and a release, even from a second page", async () => {
    let match!: (url: URL) => boolean, handle!: (route: Route) => Promise<void>;
    const context = { route(m: typeof match, h: typeof handle) { match = m; handle = h; } };
    const cut: string[] = [];
    await forbidWorldPayments({ context, cut, wallet: { holds: true } } as unknown as Person);
    let stopped = 0, passed = 0;
    for (const path of ["credit-authorizations", "credit-authorizations/batch", "credit-authorizations/cancel", "credit-authorizations/submitted",
      "credits/credits/authorize", "credits/credits/authorize/batch", "credits/credits/authorize/cancel", "credits/credits/authorize/submitted"]) {
      assert.ok(match(new URL("https://example.test/shop-api/v1/" + path + "?q=1")));
      for (const method of ["OPTIONS", "POST"]) await handle({
        request: () => ({ method: () => method }), abort: async () => { stopped++; }, fallback: async () => { passed++; },
      } as unknown as Route);
    }
    assert.deepEqual([cut.length, stopped, passed], [8, 8, 8]);
  });
});
