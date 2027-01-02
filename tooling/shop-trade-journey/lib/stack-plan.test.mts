import assert from "node:assert/strict";
import { test } from "node:test";
import { isTrade, itemsOf, planFor, signsTrade, tradeCases, type TradeId } from "./stack-plan.mts";

test("the launcher owns the immutable signers and limits for each supported plan", () => {
  for (const id of ["UC-01a", "UC-01i", "--prove-relay"]) {
    const plan = planFor(id);
    assert.ok(Object.isFrozen(plan) && plan.every(Object.isFrozen));
    assert.deepEqual(plan.map(s => [s.actor, s.action, s.cap, s.packed]), [
      ["b", "store", 130_000n, false], ["b", "buy", 460_000n, false],
    ]);
  }
  for (const id of ["UC-01h", "UC-35a", "UC-11a", "", "all", "constructor", "__proto__"])
    assert.throws(() => planFor(id));
  for (const id of ["UC-11b", "UC-18a"]) {
    const plan = planFor(id);
    assert.ok(Object.isFrozen(plan) && plan.every(Object.isFrozen));
    assert.deepEqual(plan.map(s => [s.actor, s.action, s.cap, s.packed]), id === "UC-11b"
      ? [["a", "listing", 0n, false], ["b", "resale", 450_000n, true]]
      : [["b", "offer", 0n, false], ["a", "accept", 450_000n, true]]);
  }
});

test("the relay sends one call in every case but UC-21a, which sends three", () => {
  // Written by hand. A new case has to be added here with its own number.
  assert.deepEqual(Object.fromEntries((Object.keys(tradeCases) as TradeId[]).map(id => [id, planFor(id).filter(part => !signsTrade(part.action)).length])), {
    "UC-02a": 1, "UC-07b": 1, "UC-07e": 1, "UC-11b": 1, "UC-13a": 1, "UC-14a": 1, "UC-15a": 1, "UC-16a": 1, "UC-17a": 1, "UC-18a": 1, "UC-20a": 1, "UC-21a": 3, "UC-22a": 1 });
});

test("each trade case declares its exact steps, trades and publications", () => {
  const items = 110_000n, mana = 120_000n, cancel = 120_000n;
  const plans = {
    "UC-02a": [["a", "credits", 530_000n, true]],
    "UC-07b": [["a", "buy", 600_000n, false]],
    "UC-07e": [["a", "credits", 730_000n, true]],
    "UC-11b": [["a", "listing", 0n, false], ["b", "resale", 450_000n, true]],
    "UC-13a": [["b", "permit-items", items, false], ["b", "listing", 0n, false]],
    "UC-14a": [["a", "listing", 0n, false], ["a", "remove", cancel, true], ["a", "reprice", 0n, false]],
    "UC-15a": [["a", "listing", 0n, false], ["a", "remove", cancel, true]],
    "UC-16a": [["a", "permit-mana", mana, false], ["a", "offer", 0n, false]],
    "UC-17a": [["b", "offer", 0n, false], ["b", "withdraw", cancel, true]],
    "UC-18a": [["b", "offer", 0n, false], ["a", "accept", 450_000n, true]],
    "UC-20a": [["a", "transfer", 200_000n, false]],
    "UC-21a": [["a", "revoke-store", 100_000n, false], ["a", "revoke-market", 80_000n, false], ["a", "revoke-items", 90_000n, false]],
    "UC-22a": [["a", "open-sales", 110_000n, false], ["a", "sell-new", 0n, false]],
  };
  assert.deepEqual(Object.keys(tradeCases), Object.keys(plans));
  for (const [id, steps] of Object.entries(plans)) {
    assert.ok(isTrade(id));
    const plan = planFor(id), counts = tradeCases[id];
    assert.ok(Object.isFrozen(plan) && plan.every(Object.isFrozen) && Object.isFrozen(counts));
    assert.deepEqual(plan.map(s => [s.actor, s.action, s.cap, s.packed]), steps);
    assert.equal(counts.trades, id === "UC-14a" ? 2 : ["UC-20a", "UC-07b", "UC-21a", "UC-02a", "UC-07e"].includes(id) ? 0 : 1);
    assert.equal(counts.trades, plan.filter(s => signsTrade(s.action)).length);
    assert.equal(plan.filter(s => s.cap).length, id === "UC-21a" ? 3 : 1, "what the relay sends");
    // The indexes follow every stored trade, and a call only once there is a trade to read again.
    assert.equal(counts.publications, counts.permitted ? plan.length : 1);
  }
  for (const id of ["UC-01a", "UC-35a", "constructor", "", undefined]) assert.ok(!isTrade(id));
  // No trade goes with exactly one publication, and only in these five.
  assert.deepEqual(Object.entries(tradeCases).filter(([, x]) => !x.trades).map(([id, x]) => [id, x.publications, x.end]),
    [["UC-02a", 1, "credited"], ["UC-07b", 1, "bought"], ["UC-07e", 1, "credited"], ["UC-20a", 1, "given"], ["UC-21a", 1, "revoked"]]);
});

test("only the cart and the search have a second item", () => {
  for (const id of [...Object.keys(tradeCases), "UC-01a", "UC-01h", "UC-01i", "--prove-relay", undefined])
    assert.equal(itemsOf(id), id === "UC-07b" || id === "UC-07e" ? 2 : 1);
  assert.equal(itemsOf("UC-35a"), 2);
});
