import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeEventTopics, erc721Abi } from "viem";
import { SEPOLIA_LAND, SEPOLIA_ESTATES } from "./contracts.mts";
import { endsWatch, settlement } from "./timing.mts";
import { closeObserver, observers, passiveRead, inventoryGone } from "./timing-views.mts";
import { watchEnded, measureMoments, elapsed, receiptSeen, type Clock, type Probe } from "./moments.mts";

test("an acting step can end at six seconds while observers continue for forty seconds or four minutes", async () => {
  for (const [network, changed] of [["Amoy", 40_000], ["Sepolia", 240_000]] as const) {
    let now = 0, reloads = 0;
    const time = { now: () => now, pause: async (ms: number) => { now += ms; } };
    const [moment] = await measureMoments([{
      name: "token", how: "A", visibility: "hidden", read: async () => now >= changed,
      reload: async () => { reloads++; },
    }], p => watchEnded(network, now, false, now >= 6000 && p.acting === true), time);
    assert.equal(moment!.at, changed);
    assert.equal(moment!.visibility, "hidden");
    assert.equal(moment!.background, true);
    assert.equal(moment!.lastMissingAt, changed - 400);
    assert.equal(reloads, 0);
    now = 0;
    const [acting] = await measureMoments([{ name: "finished", how: "acting page", acting: true, read: async () => false }],
      p => watchEnded(network, now, false, now >= 6000 && p.acting === true), time);
    assert.equal(acting!.at, null);
    assert.equal(acting!.lastMissingAt, 5600);
    assert.equal(now, 6000);
  }
});

test("a later send, cleanup or end stops the live readings before one reload and preserves the lower bound", async () => {
  assert.ok(!endsWatch({ part: "then" }));
  assert.ok(!endsWatch({ part: "given", asks: [] }));
  for (const step of [{ part: "after" }, { always: true }, { asks: "any" }, { stops: () => "wallet" }])
    assert.ok(endsWatch(step as never));
  for (const [network, limit] of [["Amoy", 180_000], ["Sepolia", 540_000]] as const) {
    for (const until of [6000, limit]) {
      let now = 0, reloads = 0;
      const time = { now: () => now, pause: async (ms: number) => { now += ms; } };
      const [m] = await measureMoments([{
        name: "owner", how: "token", visibility: "visible", read: async () => reloads === 1,
        reload: async () => { reloads++; assert.equal(now, until); },
      }], () => watchEnded(network, now, now >= until && until < limit, false), time);
      assert.equal(m!.background, false);
      assert.equal(m!.lastMissingAt, until - 400);
      assert.equal(m!.reloaded, true);
      assert.equal(m!.neededReload, true);
      assert.equal(m!.at, until);
      assert.equal(reloads, 1);
    }
  }
});

test("an empty inventory proves disappearance only after a sighting and outside loading", async () => {
  let visible = "owned-empty", busy = false;
  const page = { locator: (selector: string) => ({
    count: async () => selector.includes("aria-busy") ? Number(busy) : Number(selector.includes('data-testid="' + visible + '"')),
  }) } as never;
  assert.equal(await inventoryGone(page, false, false), undefined);
  assert.equal(await inventoryGone(page, true, true), false);
  assert.equal(await inventoryGone(page, true, false), true);
  busy = true;
  assert.equal(await inventoryGone(page, true, false), undefined);
  busy = false;
  visible = "shop-empty";
  assert.equal(await inventoryGone(page, true, false), undefined);
});

test("reload polling distinguishes a slow list, an absent item and a failed reload", async () => {
  for (const kind of ["slow", "absent", "failed"]) {
    let now = 0, reloads = 0;
    const samples: number[] = [];
    const [moment] = await measureMoments([{
      name: "My items", how: "inventory",
      read: async () => {
        if (!reloads) return false;
        samples.push(now);
        return kind === "slow" && now >= 7300;
      },
      reload: async () => {
        reloads++;
        now += 4500;
        if (kind === "failed") throw new Error();
      },
    }], () => now >= 800, { now: () => now, pause: async ms => { now += ms; } });
    assert.equal(reloads, 1);
    assert.equal(moment!.lastMissingAt, 400);
    assert.equal(moment!.reloaded, true);
    assert.equal(moment!.reloadSucceeded, kind !== "failed");
    assert.equal(moment!.reloadStatus, kind === "failed" ? "navigation failed" : kind === "slow" ? "change seen" : "loaded, change not seen");
    assert.equal(moment!.afterReloadMs, kind === "failed" ? null : kind === "slow" ? 2000 : 12000);
    assert.equal(moment!.at, kind === "slow" ? 7300 : null);
    assert.equal(moment!.neededReload, kind === "slow" ? true : null);
    assert.equal(moment!.upperLimit, kind === "slow");
    if (kind === "slow") assert.deepEqual(samples, [5300, 5700, 6100, 6500, 6900, 7300]);
    if (kind === "failed") assert.deepEqual(samples, []);
    if (kind === "absent") assert.equal(now, 17300);
  }
});

test("a loaded document still waiting for its account is not a failed navigation", async () => {
  let now = 0;
  const [m] = await measureMoments([{
    name: "token", how: "another tab of B", read: async () => undefined,
    reload: async () => "account not ready" as const,
  }], () => true, { now: () => now, pause: async ms => { now += ms; } });
  assert.equal(m!.reloadSucceeded, true);
  assert.equal(m!.reloadStatus, "account not ready");
  assert.equal(m!.at, null);
});

test("Just bought is measured only on the first card for the exact token", async () => {
  const { cardState } = await import("./buying-tab.mts");
  const target = { matches: true, bought: true };
  const other = { matches: false, bought: true };
  assert.equal(cardState([target, other]), "first");
  assert.equal(cardState([other, target]), "later");
  assert.equal(cardState([other]), "missing");
  assert.equal(cardState([{ ...target, bought: false }]), "published");
  assert.equal(cardState([target, target]), "duplicate");
});

test("the receipt table separates the buying tab from the server observers and retains the actual sample time", async () => {
  const { buyingProbes, buyingTabs } = await import("./buying-tab.mts");
  const { purchaseTable } = await import("./report.mts");
  const page = {} as never;
  assert.equal(buyingProbes(page, "", false).length, 0);
  buyingTabs.set(page, { measure: true, opened: 510, first: 650 });
  const probes = buyingProbes(page, "/token", true);
  let now = 800;
  const rows = await measureMoments([probes[1]!], () => now > 950, { now: () => now, pause: async ms => { now += ms; } });
  assert.equal(rows[0]!.at, 650);
  assert.equal(rows[0]!.fromMyItemsMs, 140);
  assert.equal((await measureMoments([probes[2]!], () => true))[0]!.fromMyItemsMs, undefined);
  const html = purchaseTable({ moments: [
    { ...rows[0], fromReceiptMs: 350 },
    { name: "token", how: "another tab of B", reloaded: true, reloadStatus: "loaded, change not seen", at: null },
  ] } as import("./moments.mts").Measurement);
  for (const word of ["buying tab", "My items → Lands", "0.350 s", "From receipt", "From pressing My items", "0.140 s", "another tab of B", "loaded, change not seen"]) assert.ok(html.includes(word));
});

test("a server card that arrived before My items opened isn't a missing notice", async () => {
  const { buyingProbes, buyingTabs } = await import("./buying-tab.mts");
  const { purchaseTable } = await import("./report.mts");
  const page = {} as never;
  const visit = { measure: true, opened: 900, published: undefined as number | undefined, alreadyPublished: false };
  buyingTabs.set(page, visit);
  const probes = buyingProbes(page, "/token", false).map(p => ({ ...p }));
  visit.published = 1000;
  visit.alreadyPublished = true;
  const rows = await measureMoments(probes.slice(1), () => true);
  assert.equal(rows[0]!.at, null);
  assert.equal(rows[1]!.fromMyItemsMs, 100);
  const html = purchaseTable({ moments: rows } as import("./moments.mts").Measurement);
  assert.match(html, /server card was already there/i);
  assert.ok(!html.includes("not seen") && !html.includes("replaces Just bought"));
});

test("observer cleanup deletes only that page's recording after it closes", async () => {
  const events: string[] = [];
  const page = (name: string) => ({
    close: async () => { events.push("close " + name); },
    video: () => ({ delete: async () => { events.push("delete " + name); } }),
  }) as never;
  const observer = page("observer");
  observers.add(observer);
  await closeObserver(page("actor"));
  await closeObserver(observer);
  assert.deepEqual(events, ["close observer", "delete observer"]);
});

test("independent views start together, exclude wallet intervals and mark first-look bounds and reloads", async () => {
  let now = 100;
  const sleepers: { at: number; done(): void }[] = [];
  const clock: Clock = { now: () => now, pause: ms => new Promise(done => sleepers.push({ at: now + ms, done })) };
  const observations: string[] = [];
  const probe = (name: string, when: number, canReload = false): Probe => {
    let reloaded = false;
    return {
      name, how: "screen",
      read: async () => { observations.push(name + "-" + now); return reloaded || now >= when; },
      ...(canReload ? { reload: async () => { reloaded = true; } } : {}),
    };
  };
  const runs = measureMoments([probe("first", 0), probe("slow", 850), probe("fast", 400), probe("stale", Infinity, true),
    { name: "broken", how: "screen", read: async () => { throw new Error(); } }], () => now >= 1300, clock);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.deepEqual(observations, ["first-100", "slow-100", "fast-100", "stale-100"]);
  for (let i = 0; i < 10 && sleepers.length; i++) {
    now = Math.min(...sleepers.map(x => x.at));
    for (const x of sleepers.filter(x => x.at <= now)) {
      sleepers.splice(sleepers.indexOf(x), 1);
      x.done();
    }
    await settle();
  }
  const [first, slow, fast, stale, broken] = await runs;
  assert.ok(first!.upperLimit);
  assert.equal(slow!.upperLimit, false);
  assert.ok(fast!.at! < slow!.at!);
  assert.ok(slow!.maxGapMs <= 500);
  assert.equal(stale!.reloaded, true);
  assert.equal(stale!.upperLimit, true);
  assert.equal(broken!.at, null);
  const signing = [{ start: 200, end: 350 }, { start: 300, end: 400 }];
  assert.equal(elapsed(100, 500, signing), 200);
  assert.equal(elapsed(300, 500, signing), 100);
  assert.equal(elapsed(500, 300, signing), -100);
  assert.equal(elapsed(null, 500, signing), null);
  assert.equal(elapsed(100, null, signing), null);
});

test("observers can read a balance but cannot mark a bell, publish a trade or broadcast", () => {
  const origin = "https://shop.example";
  const rpc = new URL("/rpc/amoy", origin);
  const read = { method: "eth_getBalance", jsonrpc: "2.0", params: [] };
  assert.ok(passiveRead("POST", rpc, origin, read));
  assert.ok(!passiveRead("POST", rpc, origin, [read, { ...read, method: "eth_sendRawTransaction" }]));
  for (const path of ["/notifications/read", "/shop-api/v1/trades", "/transactions", "/internal/thirdweb-sign"])
    assert.ok(!passiveRead("POST", new URL(path, origin), origin, {}));
});

test("the receipt for an ownership change must transfer the expected token", () => {
  const token = { contract: SEPOLIA_LAND, tokenId: "7" };
  const log = { address: token.contract, data: "0x", topics: encodeEventTopics({ abi: erc721Abi, eventName: "Transfer",
    args: { from: SEPOLIA_LAND, to: SEPOLIA_ESTATES, tokenId: 7n } }) };
  const receipt = { status: "success", logs: [log] } as never;
  for (const op of ["buy", "accept", "transfer"] as const) {
    assert.ok(settlement(op, token, receipt));
    assert.ok(!settlement(op, token, { status: "success", logs: [] } as never));
    assert.ok(!settlement(op, { ...token, tokenId: "8" }, receipt));
    assert.ok(!settlement(op, { ...token, contract: SEPOLIA_ESTATES }, receipt));
  }
});

test("receipt time belongs to the final call seen by the page, never the approval or a later node read", () => {
  const events = [{ hash: "approval", at: 100 }, { hash: "payment", at: 300 }, { hash: "payment", at: 500 }];
  assert.equal(receiptSeen(events, "payment"), 300);
  assert.equal(receiptSeen(events, "other"), null);
  assert.equal(receiptSeen(events, undefined), null);
});
