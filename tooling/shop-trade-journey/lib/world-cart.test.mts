import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "./cases.mts";
import { flowsOf, tierOf } from "./levels.mts";
import { AMOY } from "./places.mts";
import { onPaper } from "./scenarios.mts";
import { cartCount, checkCartQuote } from "./world-cart.mts";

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
