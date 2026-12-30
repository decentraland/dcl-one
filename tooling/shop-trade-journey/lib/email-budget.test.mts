import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther } from "viem";
import { CASES } from "./cases.mts";
import { emailBudget, claimCase, claimSelection, receiptCost, cancellation } from "./email-budget.mts";
import { SEPOLIA } from "./places.mts";

test("one paid email case per invocation and one durable claim per case, including retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  try {
    let total = 0n;
    for (const s of CASES.filter(s => s.email)) {
      const offer = ["UC-43h", "UC-27c"].includes(s.id);
      const limit = offer ? "0.0016" : "0.0022";
      const plan = (one = limit, batch = "0.0054") => emailBudget([s], [s.id], one, batch);
      if (!offer && s.id !== "UC-31c") {
        assert.throws(() => plan());
        continue;
      }
      assert.equal(plan(), parseEther(limit));
      total += plan()!;
      assert.throws(() => emailBudget([s], [s.id], undefined, "0.0054"));
      assert.throws(() => emailBudget([s], [s.id], limit, undefined));
      assert.throws(() => plan("0.002200000000000001"));
      assert.throws(() => plan(limit, "0.005400000000000001"));
      assert.throws(() => emailBudget([s, s], [s.id], limit, limit));
      assert.throws(() => emailBudget([s], ["all"], limit, limit));
      if (offer) {
        assert.equal(plan("0.00146"), parseEther("0.00146"));
        assert.throws(() => plan("0.001459999999999999"));
      }
      claimCase(s.id, plan()!, dir);
      assert.throws(() => claimCase(s.id, plan()!, dir));
    }
    assert.equal(total, parseEther("0.0054"));
    assert.equal(cancellation, parseEther("0.0008"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("an unavailable site consumes the attempt before setup", () => {
  const dir = mkdtempSync(join(tmpdir(), "scenario-"));
  const one = CASES.find(s => s.id === "UC-31c")!;
  const start = () => {
    claimSelection([one], [one.id], "0.0022", "0.0054", dir);
    throw new Error("site unavailable");
  };
  try {
    assert.throws(start, /site unavailable/);
    assert.throws(start, /email-claim-unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a missing report fee cannot free a reservation and a failed receipt cannot settle one", () => {
  const hash = "0x01";
  const from = SEPOLIA.mana;
  const receipt = { from, transactionHash: hash, status: "success", gasUsed: 2n, effectiveGasPrice: 3n };
  assert.equal(receiptCost(receipt, hash, from, 6n), 6n);
  assert.throws(() => receiptCost(receipt, hash, from, 5n));
  for (const change of [{ status: "reverted" }, { from: "" }, { transactionHash: "" }, { gasUsed: 0n }])
    assert.throws(() => receiptCost({ ...receipt, ...change }, hash, from, 6n));
});
