import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEther } from "viem";
import { CASES } from "./cases.mts";
import { onPaper, type Context } from "./scenarios.mts";
import { creatorCollections, listingAction, hatsBlocked, hatsSelection, PREPARE_HATS, usesHats, HATS, type Made } from "./creator.mts";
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

test("nine cases require both existing listings without preparing them, also with gas", async t => {
  const cases = CASES.filter(s => usesHats(s.id));
  assert.deepEqual(cases.map(s => s.id).sort(), ["UC-05c", "UC-05f", "UC-22b", "UC-22e", "UC-22f", "UC-23a", "UC-23b", "UC-24a", "UC-24b"]);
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
  const c = { sites: "https://shop.example", a: { name: "A", address: AMOY.mana }, b: { name: "B" }, chain: {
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
