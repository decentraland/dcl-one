import assert from "node:assert/strict";
import { it } from "node:test";
import { matrix, signsPurchase } from "./listing-states.mts";
import { CASES } from "./cases.mts";
import { onPaper } from "./scenarios.mts";
import { tierOf } from "./levels.mts";
import { expiryWait, replacement, sameAttempt } from "./cases-cancelled.mts";
import { Waiting } from "./evidence.mts";

it("checks both Credits reviews against a real balance and rejects even a released reservation", async () => {
  const { listingCase } = await import("./listing-states.mts");
  const { checkLedger, checkParts, holdPath } = await import("./listing-credits.mts");
  for (const id of ["UC-12y", "UC-12z"]) {
    const row = CASES.find(s => s.id === id)!;
    assert.ok(row.localOnly && row.unfilmed && !row.sends && row.pending);
    assert.deepEqual(listingCase(id), { id, resale: false, allowed: false, end: "cancelled" });
    assert.ok(!signsPurchase(id) && onPaper(row, true).every(step => !step.asks && !step.stops));
    assert.equal(tierOf(row), "critical");
  }
  checkParts(false, 1000, 3, 0);
  checkParts(true, 10, 1, 0.6);
  for (const [free, credits, mana] of [[20, 1, 0.6], [10, 1, 0], [10, 1, 1], [10, 2, 0.6]])
    assert.throws(() => checkParts(true, free!, credits!, mana!));
  const balance = { free: 10, held: 0 };
  checkLedger(balance, balance, 0);
  assert.throws(() => checkLedger(balance, balance, 1));
  assert.throws(() => checkLedger(balance, { ...balance, held: 10 }, 0));
  assert.throws(() => checkLedger(balance, { ...balance, free: 0 }, 0));
  for (const path of ["/shop-api/v1/credit-authorizations", "/credits/credits/authorize"]) {
    assert.ok(holdPath(path) && holdPath(path + "/batch"));
    assert.ok(!holdPath(path + "/cancel") && !holdPath(path + "/submitted"));
  }
});

it("covers every combination once and only permits a purchase signature for 12g and 12h", () => {
  assert.equal(new Set(matrix.map(row => row.id)).size, 16);
  assert.deepEqual(matrix.filter(r => signsPurchase(r.id)).map(r => r.id), ["UC-12g", "UC-12h"]);
  for (const resale of [true, false]) for (const allowed of [true, false]) {
    const rows = matrix.filter(r => r.resale === resale && r.allowed === allowed);
    assert.deepEqual(rows.map(r => r.end).sort(), ["cancelled", "expired", "repriced", "used"]);
    for (const { id } of rows) {
      const row = CASES.find(s => s.id === id)!;
      assert.ok(row.localOnly && row.unfilmed && !row.sends && row.pending);
      assert.equal(tierOf(row), "critical");
      assert.deepEqual(Object.keys(row.roles), ["b"]);
      assert.equal(onPaper(row, true).some(step => !!step.asks), signsPurchase(id));
    }
  }
});

it("waits in real time, rejects an already expired seed and checks replacement price and identity", () => {
  assert.equal(expiryWait(102, 100000), 3000);
  for (const time of [0, 100, 400, NaN, 103.5]) assert.throws(() => expiryWait(time, 100000), Waiting);
  for (const next of [undefined, "old", "../new"]) assert.throws(() => replacement("old", next, String(15n * 10n ** 17n)));
  assert.throws(() => replacement("old", "new", "100"));
  assert.equal(replacement("old", "new", String(15n * 10n ** 17n)), "new");
});

it("refuses to reuse a real approval or a changed listing in a held case", () => {
  sameAttempt("UC-12i", 10n ** 18n, "a", "a");
  sameAttempt("UC-12j", 0n, "a", "a");
  assert.throws(() => sameAttempt("UC-12j", 10n ** 18n, "a", "a"));
  assert.throws(() => sameAttempt("UC-12i", 0n, "a", "a"));
  assert.throws(() => sameAttempt("UC-12i", 10n ** 18n, "a", "b"));
});
