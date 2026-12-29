import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEther } from "viem";
import { modeOf, whyStop } from "./mode.mts";

describe("modeOf", () => {
  it("sends nothing unless it is told to, in so many words", () => {
    for (const args of [["all"], ["UC-01", "UC-05b"], ["--preflight"], ["--spend-gas=no", "all"], ["--spend", "all"], ["spend-gas"], []]) {
      const { gas, holds } = modeOf(args);
      assert.deepEqual([args.join(), gas, holds], [args.join(), false, true]);
    }
    const { gas, holds, names } = modeOf(["--spend-gas", "J-01"]);
    assert.deepEqual([gas, holds, names], [true, false, ["J-01"]]);
  });
  it("runs several at a time only when nothing is sent", () => {
    assert.deepEqual([modeOf(["all"]).atOnce, modeOf(["all", "--at-once=5"]).atOnce, modeOf(["--spend-gas", "all", "--at-once=5"]).atOnce], [3, 5, 1]);
    for (const wrong of ["0", "7", "2.5", "many", ""]) assert.throws(() => modeOf([`--at-once=${wrong}`]), /from 1 to 6/);
  });
});

describe("whyStop", () => {
  it("ends a batch past its limit, or with a relay that can't pay for another run", () => {
    assert.equal(whyStop(1.4, 1.5, parseEther("0.3")), null);
    assert.equal(whyStop(1.4, 1.5, null), null);
    assert.match(whyStop(1.6, 1.5, parseEther("0.3"))!, /already spent 1\.6000 POL on gas, over its limit of 1\.5/);
    assert.match(whyStop(0, 1.5, parseEther("0.05"))!, /the relay has 0\.050 POL left/);
    // Sepolia has no relay, and its gas is worth so little that four decimals would say nothing.
    assert.equal(whyStop(0.04, 0.05, null, "ETH"), null);
    assert.match(whyStop(0.0500001, 0.05, null, "ETH")!, /already spent 0\.05000010 ETH on gas, over its limit of 0\.05/);
  });
});
