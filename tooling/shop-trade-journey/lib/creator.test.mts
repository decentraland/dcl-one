import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, parseEther, toHex, type Hex } from "viem";
import { CALLS } from "./asked.mts";
import { envelope } from "./polygon-relay.mts";
import { CASES } from "./cases.mts";
import { onPaper, type Context } from "./scenarios.mts";
import { creatorCollections, firstSale, KEPT, leftOpen, listingAction, hatsBlocked, hatsSelection, PREPARE_HATS, usesHats, HATS, type Made } from "./creator.mts";
import { Waiting } from "./evidence.mts";
import { AMOY } from "./places.mts";

test("the local collection adds a genuine unlisted emote after the three hats", () => {
  const local = creatorCollections(true);
  const remote = creatorCollections(false);
  assert.deepEqual(local[0]!.items.slice(0, 3), remote[0]!.items);
  assert.deepEqual(local[0]!.items[3], { name: "Emote not on sale", emote: true });
  assert.deepEqual(local[1], remote[1]);
  assert.equal(remote[0]!.items.length, 3);
  assert.deepEqual(local[0]!.items.filter(x => x.credits).map(x => x.credits), [1, 10]);
});

test("only an explicit single command can prepare the collection", () => {
  const name = PREPARE_HATS.id;
  assert.equal(CASES.some(s => s.id === name), false);
  assert.equal(hatsSelection(["all"], false, true), false);
  assert.equal(hatsSelection([name], false, true), true);
  assert.throws(() => hatsSelection([name], false, false));
  assert.throws(() => hatsSelection([name], true, true));
  for (const ids of [[name, name], [name, "UC-22a"], ["all", name]]) assert.throws(() => hatsSelection(ids, false, true));
  assert.ok(onPaper(CASES.find(s => s.id === "UC-22a")!, true).some(s => s.part === "after" && s.always));
  assert.equal(onPaper(PREPARE_HATS, true).filter(s => s.asks).length, 2);
});

test("thirteen cases require both existing listings without preparing them, also with gas", async t => {
  const cases = CASES.filter(s => usesHats(s.id));
  assert.deepEqual(cases.map(s => s.id).sort(), ["UC-02f", "UC-05c", "UC-05f", "UC-22b", "UC-22c", "UC-22d", "UC-22e", "UC-22f", "UC-23a", "UC-23b", "UC-24a", "UC-24b", "UC-24c"]);
  let allowed = true, flag = false, listed = true, owner = AMOY.mana;
  const hat = { name: "Hat not on sale", itemId: "2", category: "wearable", available: 2, isOnSale: false, contractAddress: AMOY.mana };
  const emote = { ...hat, name: "Emote not on sale", category: "emote", itemId: "3" };
  let pair = [hat, emote];
  t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/internal/feature-flags?app=dapps&variants=1") ?
    Response.json({ flags: { "dapps-offchain-public-item-orders": flag } }) :
    Response.json({ data: [...pair, ...["Hat on sale", "Hat for discounts"].map((name, i) => ({
      name, contractAddress: AMOY.mana, itemId: String(i), available: 2, isOnSale: !i || listed,
      tradeId: !i || listed ? name : undefined, priceCurrency: "USD", price: String(parseEther(i ? "1" : "0.1")),
    }))] }));
  const c = { sites: "https://shop.example", creatorAddress: AMOY.mana, a: { name: "A", address: AMOY.mana }, b: { name: "B" }, chain: {
    readContract: async ({ functionName }: { functionName: string }) => functionName === "name" ? HATS : functionName === "creator" ? owner : allowed,
  } } as unknown as Context;
  const why = (id: string) => hatsBlocked(id, c.sites, c.a.address, c.chain);
  for (const id of ["UC-22b", "UC-23a", "UC-23b"]) assert.match((await why(id))!, /dapps-offchain-public-item-orders/);
  flag = true;
  for (const gas of [false, true]) for (const scenario of cases) {
    const first = scenario.steps({ ...c, gas })[0]!;
    assert.equal(first.asks, undefined);
    allowed = false;
    assert.match((await why(scenario.id))!, /needs permission/);
    allowed = true;
    listed = false;
    await assert.rejects(first.run({} as never), /Hat for discounts/);
    listed = true;
    assert.equal(await why(scenario.id), null);
    await first.run({} as never);
  }
  for (const id of ["UC-22d", "UC-24c"]) {
    const email = CASES.find(s => s.id === id)!;
    const [first] = email.steps({ ...c, gas: false, a: { ...c.a, address: AMOY.marketplace } } as Context);
    await first!.run({} as never);
    await assert.rejects(email.steps({ ...c, gas: false, creatorAddress: undefined } as Context)[0]!.run({} as never), /the creator's wallet/);
  }
  for (const invalid of [[], [{ ...emote, category: "wearable" }], [emote, emote], [{ ...emote, available: 0 }],
    [{ ...emote, contractAddress: AMOY.marketplace }], [{ ...emote, itemId: hat.itemId }], [{ ...emote, isOnSale: true }]]) {
    pair = [hat, ...invalid];
    assert.match((await why("UC-22f"))!, /Emote not on sale/);
    assert.equal(await why("UC-22b"), null);
  }
  pair = [hat, emote];
  for (const step of PREPARE_HATS.steps({ ...c, gas: true })) assert.match(String(await step.run({} as never)), /already/i);
  owner = AMOY.marketplace;
  assert.match((await why(PREPARE_HATS.id))!, /creator/);
});

test("a missing or differently priced discount seed never waits for a price or replaces another listing", () => {
  const discountListing = (i: Made, gas: boolean) => listingAction(i, 10, gas);
  const hat: Made = { name: "Hat for discounts", contract: AMOY.mana, itemId: "2", available: 10, listed: false };
  assert.throws(() => discountListing(hat, false), Waiting);
  assert.equal(discountListing(hat, true), "list");
  const live = { ...hat, listed: true, trade: "one", currency: "USD", price: String(parseEther("1")) };
  assert.throws(() => listingAction(live, 1, true), Waiting);
  assert.equal(listingAction({ ...live, price: String(parseEther("0.1")) }, 1, false), "keep");
  for (const gas of [true, false]) {
    assert.equal(discountListing(live, gas), "keep");
    assert.throws(() => discountListing({ ...live, price: "1" }, gas), Waiting);
    assert.throws(() => discountListing({ ...live, currency: "MANA" }, gas), Waiting);
  }
  assert.throws(() => discountListing({ ...hat, trade: "existing" }, true), Waiting);
});

test("a permission named only by the relay's 504 is turned off again, once its transaction is confirmed", async () => {
  const enable = encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[AMOY.marketplace], [true]] });
  const disable = encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[AMOY.marketplace], [false]] });
  const signature = ("0x" + "23".repeat(64) + "1b") as Hex;
  const [from, collection] = [toHex(5, { size: 20 }), toHex(6, { size: 20 })];
  const [hash, own, blockHash] = [71, 72, 73].map(n => toHex(n, { size: 32 })) as [Hex, Hex, Hex];
  for (const mode of ["confirmed", "other call", "reverted", "no hash", "two replies"]) {
    let enabled = false;
    const sends: Hex[] = [];
    const a = { address: from, relayed: [] as Promise<Hex | null>[], relay: [] as object[], wallet: {
      sent: [], submissions: 0, sendOwn: async (tx: { data: Hex }) => { sends.push(tx.data); enabled = false; return own; },
    } as Record<string, unknown> };
    const input = envelope(from, enable, signature, true);
    const chain = {
      chain: AMOY.chain, getChainId: async () => AMOY.chain.id, getBlockNumber: async () => 9n,
      readContract: async ({ functionName }: { functionName: string }) => functionName === "name" ? KEPT : functionName === "creator" ? from : enabled,
      waitForTransactionReceipt: async (q: { hash: Hex }) => ({ transactionHash: q.hash, to: collection, blockHash, blockNumber: 8n,
        status: mode === "reverted" ? "reverted" : "success" }),
      getTransaction: async () => ({ hash, chainId: AMOY.chain.id, value: 0n, blockHash, blockNumber: 8n, to: collection,
        input: mode === "other call" ? "0x1234" : input }),
    };
    const { check, restore } = firstSale({ a, chain, gas: true } as unknown as Context);
    await check({ contract: collection } as Made).catch((error: Error) => { throw new Error(mode + ": " + error.message); });
    (a.wallet.signedMeta as (...args: unknown[]) => void)(collection, enable, signature, 0n, true);
    enabled = true;
    a.relayed.push(Promise.resolve(null));
    a.relay.push({ status: 504, hash: null, ...(mode === "no hash" ? {} : { unconfirmed: hash }) });
    if (mode === "two replies") a.relay.push({ status: 504, hash: null, unconfirmed: own });
    const done = restore.run({} as never);
    if (mode === "confirmed") assert.equal(await done, "The creator's wallet turned it off");
    else if (mode === "reverted") assert.equal(await done, "The enable reverted");
    else await assert.rejects(done, /Reconcile the enable/, mode);
    assert.deepEqual(sends, mode === "confirmed" ? [disable] : [], mode);
  }
});

test("My store has a result to close after a sale or issued copies, and none after a discount, whose step closes its own", () => {
  assert.equal(leftOpen({ name: "Hat", credits: 1 }), "shop-primary-listed");
  assert.equal(leftOpen({ name: "Hat", left: () => 1 }), "shop-issue-done");
  for (const discount of ["active", "cancelled"] as const) assert.equal(leftOpen({ discount }), null);
});
