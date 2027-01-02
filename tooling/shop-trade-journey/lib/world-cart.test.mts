import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "viem";
import { CASES } from "./cases.mts";
import { flowsOf, tierOf } from "./levels.mts";
import { AMOY } from "./places.mts";
import { onPaper } from "./scenarios.mts";
import { testnetWallet } from "./wallet.mts";
import { cartCount, WORLD_CART } from "./world-cart.mts";
import { checkCartQuote } from "./world-choice.mts";
import { cheapestFirst } from "./world-purchase.mts";

const KEY: Hex = `0x${"11".repeat(32)}`;
const items = ["1", "2"].map(n => ({ contract: "0x" + n.repeat(40), itemId: n, name: "Hat " + n, credits: 3 }));
const line = (i: (typeof items)[number], change = {}) => ({ quantity: 1, asset: { chainId: AMOY.chain.id, contract: i.contract, token: { kind: "item", itemId: i.itemId } }, ...change });

test("the cart case pays nothing and asks the wallet for nothing", () => {
  const s = CASES.find(s => s.id === "IW-12")!;
  assert.deepEqual([flowsOf(s), tierOf(s), Object.keys(s.roles)], [["world"], "happy", ["a"]]);
  assert.ok(s.inWorld && s.unfilmed && !s.sends);
  assert.ok(onPaper(s).every(x => x.actor === "A" && !x.asks && !x.stops));
});

test("the checkout asks for one copy of each item in the cart, in any order", () => {
  const [one, two] = items.map(i => line(i));
  checkCartQuote({ lines: [two, one] }, items);
  for (const lines of [undefined, [], [one], [one, one], [one, two, two], [one, { ...two, quantity: 2 }],
    [one, line(items[1]!, { asset: { ...two!.asset, chainId: 1 } })], [one, line({ ...items[1]!, itemId: "9" })]])
    assert.throws(() => checkCartQuote({ lines }, items), /one copy of each/);
});

test("the cart's button says how many there are", () =>
  assert.deepEqual([0, 1, 2].map(cartCount), ["Cart", "Cart, 1 item", "Cart, 2 items"]));

test("the two cheapest wearables are taken, so that two that fit are always found", () => {
  assert.deepEqual(cheapestFirst(["4 Credits", "1,200 Credits", "3 Credits", null, "2 Credits", "3 Credits"]), [4, 2, 5, 0, 1, 3]);
  assert.deepEqual(cheapestFirst([]), []);
});

test("the cart case without enough Credits is blocked, and its last step finds nothing wrong", async t => {
  let free = 10;
  t.mock.method(globalThis, "fetch", async () => Response.json({ usd: { balanceCents: free } }));
  const { address } = testnetWallet({ key: KEY });
  const a = { key: KEY, address, wallet: { wanted: [{}], bound: [], submissions: 0 }, relayed: [] };
  const steps = WORLD_CART.steps({ a, sites: "https://shop.example" } as never);
  await assert.rejects(async () => steps[0]!.run({} as never), /at least 2 Credits/);
  const last = async () => steps.at(-1)!.run({} as never);
  await last();
  a.wallet.wanted.push({});
  await assert.rejects(last, /Unexpected wallet/);
  a.wallet.wanted.pop();
  free = 9;
  await assert.rejects(last, /The server showed/);
});
