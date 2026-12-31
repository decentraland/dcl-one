import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEther } from "viem";
import { CASES } from "./cases.mts";
import { Waiting } from "./evidence.mts";
import { flowsOf, tierOf } from "./levels.mts";
import { AMOY } from "./places.mts";
import { onPaper } from "./scenarios.mts";
import { checkChoiceFunds, checkWorldQuote, choiceHeading, dove, jacket } from "./world-choice.mts";


test("the review waits for the quote body and a finished action before reading its own heading", async () => {
  const { finishedQuote } = await import("./world-choice.mts");
  const events: string[] = [];
  const response = { finished: async () => { events.push("body"); return null; } };
  const button = { or: () => button, first: () => button, waitFor: async () => { events.push("action"); } };
  const title = { first: () => title, textContent: async () => {
    events.push("heading");
    return "Choose your payment method";
  } };
  const dialog = { getByRole: (role: string, options: { name: RegExp }) => {
    assert.equal(role, "button");
    for (const name of ["Buy Item", "Buy credits"]) assert.ok(options.name.test(name));
    assert.ok(!options.name.test("Cancel"));
    return button;
  }, locator: (selector: string) => {
    if (selector !== "label:has(input)") assert.equal(selector, 'xpath=.//*[@role="group" and @aria-label]//h2');
    return title;
  } };
  assert.equal(await finishedQuote(response as never, dialog as never), "Choose your payment method");
  assert.deepEqual(events, ["body", "action", "heading"]);
  await assert.rejects(finishedQuote(null, dialog as never));
});

test("the two payment choices end at Cancel in a single held window", () => {
  for (const [id, tier] of [["IW-19", "happy"], ["IW-20", "critical"]]) {
    const scenario = CASES.find(s => s.id === id)!;
    assert.ok(scenario.inWorld && scenario.unfilmed && !scenario.sends);
    assert.deepEqual(Object.keys(scenario.roles), ["a"]);
    assert.deepEqual(flowsOf(scenario), ["world"]);
    assert.equal(tierOf(scenario), tier);
    const plan = onPaper(scenario);
    assert.ok(plan.every(s => s.actor === "A" && !s.asks && !s.stops));
    assert.match(plan.at(-1)!.name, /Cancel/);
  }
});

test("the wallet may have signed in before the purchase opens", async () => {
  const { afterSignIn } = await import("./world-choice.mts");
  const history = [{ what: "sign-in" }];
  const quiet = afterSignIn(history);
  quiet();
  history.push({ what: "purchase" });
  assert.throws(quiet, /before confirmation/);
});

test("the two fixture items are blocked locally before sign-in", async () => {
  for (const id of ["IW-19", "IW-20"]) {
    const row = CASES.find(s => s.id === id)!;
    const run = { gas: false, a: AMOY.mana, b: AMOY.marketplace };
    assert.match((await row.pending!("https://127.0.0.1:4123", run))!, /deployed/);
    assert.equal(await row.pending!("https://shop.example", run), null);
  }
});

test("balance requirements block the case before opening the world", () => {
  const one = parseEther("1"), fifteen = parseEther("15");
  checkChoiceFunds(dove, one, 3);
  assert.throws(() => checkChoiceFunds(dove, one - 1n, 3), Waiting);
  assert.throws(() => checkChoiceFunds(dove, one, 2.9), Waiting);
  checkChoiceFunds(jacket, fifteen - 1n, 85);
  assert.throws(() => checkChoiceFunds(jacket, fifteen, 85), Waiting);
});

test("a name is insufficient to identify the item in the game's purchase quote", () => {
  const asset = { chainId: AMOY.chain.id, contract: dove.contract, token: { kind: "item", itemId: "0" } };
  const line = { asset, quantity: 1 };
  checkWorldQuote({ lines: [line] }, dove);
  for (const change of [{ chainId: 1 }, { contract: jacket.contract }, { token: { kind: "item", itemId: "1" } },
    { token: { kind: "token", itemId: "0" } }])
    assert.throws(() => checkWorldQuote({ lines: [{ ...line, asset: { ...asset, ...change } }] }, dove));
  for (const lines of [[], [line, line], [{ ...line, quantity: 2 }]]) assert.throws(() => checkWorldQuote({ lines }, dove));
});

test("a Credits-only purchase has its own diagnostic", () => {
  choiceHeading("Choose your payment method");
  assert.throws(() => choiceHeading("Buy item"), /The Shop offered only Credits for an item priced in MANA/);
  assert.throws(() => choiceHeading("Insufficient Funds"), /Insufficient Funds/);
});
