import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEther, type Hex } from "viem";
import { planTopUps, targetFunds, treasuryShortfall } from "./funding.mts";

const A = `0x${"a".repeat(40)}` as Hex;
const B = `0x${"b".repeat(40)}` as Hex;
const target = { pol: parseEther("1"), mana: parseEther("10") };

describe("targetFunds", () => {
  it("is 0.15 POL and 3 MANA unless set", () => {
    assert.deepEqual(targetFunds({}), { pol: parseEther("0.15"), mana: parseEther("3") });
    assert.deepEqual(targetFunds({ E2E_TARGET_POL: "0.3", E2E_TARGET_MANA: "8" }), { pol: parseEther("0.3"), mana: parseEther("8") });
  });
  for (const value of ["0", "-1", "abc", "1e3", "2"]) it(`refuses ${value} POL`, () => assert.throws(() => targetFunds({ E2E_TARGET_POL: value }), /E2E_TARGET_POL/));
});

describe("planTopUps", () => {
  it("brings an empty wallet to its target", () =>
    assert.deepEqual(planTopUps([{ to: A, name: "A", funds: { pol: 0n, mana: 0n } }], target), [{ to: A, name: "A", ...target }]));
  it("sends nothing to a wallet at half its target or over", () =>
    assert.deepEqual(planTopUps([{ to: A, name: "A", funds: { pol: parseEther("0.5"), mana: parseEther("30") } }], target), []));
  it("sends only what each wallet lacks", () =>
    assert.deepEqual(
      planTopUps([{ to: A, name: "A", funds: { pol: parseEther("0.4"), mana: parseEther("9") } }, { to: B, name: "B", funds: { pol: parseEther("2"), mana: parseEther("1") } }], target),
      [{ to: A, name: "A", pol: parseEther("0.6"), mana: 0n }, { to: B, name: "B", pol: 0n, mana: parseEther("9") }],
    ));
});

describe("planTopUps for a run that needs more", () => {
  const wallet = (mana: string) => [{ to: A, name: "A", funds: { pol: parseEther("1"), mana: parseEther(mana) }, needs: parseEther("6") }];
  it("tops up a wallet that is over half its target and under what the run needs", () => assert.deepEqual(planTopUps(wallet("5.9"), target), [{ to: A, name: "A", pol: 0n, mana: parseEther("4.1") }]));
  it("sends nothing to one that holds enough", () => assert.deepEqual(planTopUps(wallet("6"), target), []));
  it("goes past the target when the run needs more than it", () => assert.deepEqual(planTopUps(wallet("1"), { ...target, mana: parseEther("3") }), [{ to: A, name: "A", pol: 0n, mana: parseEther("5") }]));
});

describe("treasuryShortfall", () => {
  const plan = [{ to: A, name: "A", ...target }];
  it("is null when the treasury covers the plan and its own gas", () => assert.equal(treasuryShortfall({ pol: parseEther("1.05"), mana: parseEther("10") }, plan), null));
  it("names what is missing", () => assert.equal(treasuryShortfall({ pol: parseEther("0.05"), mana: parseEther("4") }, plan), "1 POL and 6 MANA"));
  it("asks for nothing when nobody needs a top-up", () => assert.equal(treasuryShortfall({ pol: 0n, mana: 0n }, []), null));
});
