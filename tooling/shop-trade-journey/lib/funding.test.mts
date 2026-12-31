import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEther, type Hex } from "viem";
import { polygonAmoy, sepolia } from "viem/chains";
import { permissionFees, planTopUps, targetFunds, topUp, treasuryShortfall, type ChainClient } from "./funding.mts";
import { AMOY, SEPOLIA } from "./places.mts";

const A = `0x${"a".repeat(40)}` as Hex;
const B = `0x${"b".repeat(40)}` as Hex;
const target = { gas: parseEther("1"), mana: parseEther("10") };

describe("targetFunds", () => {
  it("is 0.15 POL and 3 MANA unless set", () => {
    assert.deepEqual(targetFunds({}, AMOY), { gas: parseEther("0.15"), mana: parseEther("3") });
    assert.deepEqual(targetFunds({ E2E_TARGET_POL: "0.3", E2E_TARGET_MANA: "8" }, AMOY), { gas: parseEther("0.3"), mana: parseEther("8") });
  });
  for (const value of ["0", "-1", "abc", "1e3", "2"]) it(`refuses ${value} POL`, () => assert.throws(() => targetFunds({ E2E_TARGET_POL: value }, AMOY), /E2E_TARGET_POL/));
});

describe("targetFunds on Sepolia", () => {
  it("is in its own coin, and never reads Amoy's", () => {
    assert.deepEqual(targetFunds({ E2E_TARGET_POL: "0.9" }, SEPOLIA), { gas: parseEther("0.05"), mana: parseEther("3") });
    assert.equal(targetFunds({ E2E_TARGET_ETH: "0.1" }, SEPOLIA).gas, parseEther("0.1"));
    assert.throws(() => targetFunds({ E2E_TARGET_ETH: "1" }, SEPOLIA), /E2E_TARGET_ETH/);
  });
});

describe("planTopUps", () => {
  it("brings an empty wallet to its target", () =>
    assert.deepEqual(planTopUps([{ to: A, name: "A", funds: { gas: 0n, mana: 0n } }], target), [{ to: A, name: "A", ...target }]));
  it("sends nothing to a wallet at half its target or over", () =>
    assert.deepEqual(planTopUps([{ to: A, name: "A", funds: { gas: parseEther("0.5"), mana: parseEther("30") } }], target), []));
  it("sends only what each wallet lacks", () =>
    assert.deepEqual(
      planTopUps([{ to: A, name: "A", funds: { gas: parseEther("0.4"), mana: parseEther("9") } }, { to: B, name: "B", funds: { gas: parseEther("2"), mana: parseEther("1") } }], target),
      [{ to: A, name: "A", gas: parseEther("0.6"), mana: 0n }, { to: B, name: "B", gas: 0n, mana: parseEther("9") }],
    ));
});

describe("planTopUps for a run that needs more", () => {
  const wallet = (mana: string) => [{ to: A, name: "A", funds: { gas: parseEther("1"), mana: parseEther(mana) }, needs: parseEther("6") }];
  it("tops up a wallet that is over half its target and under what the run needs", () => assert.deepEqual(planTopUps(wallet("5.9"), target), [{ to: A, name: "A", gas: 0n, mana: parseEther("4.1") }]));
  it("sends nothing to one that holds enough", () => assert.deepEqual(planTopUps(wallet("6"), target), []));
  it("goes past the target when the run needs more than it", () => assert.deepEqual(planTopUps(wallet("1"), { ...target, mana: parseEther("3") }), [{ to: A, name: "A", gas: 0n, mana: parseEther("5") }]));
});

describe("treasuryShortfall", () => {
  const plan = [{ to: A, name: "A", ...target }];
  it("is null when the treasury covers the plan and its own gas", () => assert.equal(treasuryShortfall({ gas: parseEther("1.05"), mana: parseEther("10") }, plan, "POL"), null));
  it("names what is missing", () => assert.equal(treasuryShortfall({ gas: parseEther("0.05"), mana: parseEther("4") }, plan, "POL"), "1 POL and 6 MANA"));
  it("asks for nothing when nobody needs a top-up", () => assert.equal(treasuryShortfall({ gas: 0n, mana: 0n }, [], "POL"), null));
});

describe("topUp", () => {
  it("sends nothing through an RPC of another chain", async () => {
    const sent: Hex[] = [];
    const chain = { chain: sepolia, getChainId: async () => polygonAmoy.id } as unknown as ChainClient;
    await assert.rejects(topUp(chain, `0x${"1".repeat(64)}`, [], (hash) => { sent.push(hash); return () => sent.pop(); }), /the RPC is on chain 80002, not Sepolia/);
    assert.deepEqual(sent, []);
  });
});

it("reports each permission restoration once, including a lost reply and a missing receipt", async () => {
  const hash = ("0x" + "12".repeat(32)) as Hex, late = ("0x" + "34".repeat(32)) as Hex;
  for (const network of [AMOY, SEPOLIA]) {
    const chain = { chain: network.chain, getTransactionReceipt: async (req: { hash: Hex }) => {
      if (req.hash === late) throw new Error("not mined");
      return { transactionHash: req.hash, status: "success", gasUsed: 75000n, effectiveGasPrice: 3_000_000_000n };
    } } as unknown as ChainClient;
    assert.equal(await permissionFees(chain, "A", { sent: [], lost: 0 }), undefined);
    assert.deepEqual(await permissionFees(chain, "B", { sent: [hash, hash, late], lost: 1 }), {
      on: network.name, tx: [{ hash, by: "B", fee: 0.000225 }, { hash: late, by: "B", fee: null }], unresolved: ["B"],
    });
  }
});
