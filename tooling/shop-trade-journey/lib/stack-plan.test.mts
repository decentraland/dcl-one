import assert from "node:assert/strict";
import { test } from "node:test";
import { planFor } from "./stack-plan.mts";

test("the launcher owns the immutable signers and limits for each supported plan", () => {
  for (const id of ["UC-01a", "UC-01i", "--prove-relay"]) {
    const plan = planFor(id);
    assert.ok(Object.isFrozen(plan) && plan.every(Object.isFrozen));
    assert.deepEqual(plan.map(s => [s.actor, s.action, s.cap, s.packed]), [
      ["b", "store", 130_000n, false], ["b", "buy", 460_000n, false],
    ]);
  }
  for (const id of ["UC-01h", "UC-11a", "", "all", "constructor", "__proto__"])
    assert.throws(() => planFor(id));
  for (const id of ["UC-11b", "UC-18a"]) {
    const plan = planFor(id);
    assert.ok(Object.isFrozen(plan) && plan.every(Object.isFrozen));
    assert.deepEqual(plan.map(s => [s.actor, s.action, s.cap, s.packed]), id === "UC-11b"
      ? [["a", "listing", 0n, false], ["b", "resale", 450_000n, true]]
      : [["b", "offer", 0n, false], ["a", "accept", 450_000n, true]]);
  }
});
