import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { parseEther, type Hex } from "viem";
import { polygonAmoy, sepolia } from "viem/chains";
import { planTopUps, targetFunds, topUp, treasuryShortfall, Unconfirmed, type ChainClient } from "./funding.mts";
import { turns } from "./mode.mts";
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
    await assert.rejects(topUp(chain, `0x${"1".repeat(64)}`, [], (hash) => sent.push(hash)), /the RPC is on chain 80002, not Sepolia/);
    assert.deepEqual(sent, []);
  });
  /** Two use cases of a batch, one after the other, whose windows send nothing: each one's start needs the same top-up. `ends`: what
   * becomes of the first transfer. It gives how each ended, how many transfers the node got, and what the batch was told. */
  async function twice(t: TestContext, ends: "mined" | "times out" | "lost" | "refused as known" | "reverts" | "can't be prepared") {
    const got: Hex[] = [];
    const told: string[] = [];
    const sent: Hex[] = [];
    let late = false;
    t.mock.method(globalThis, "fetch", async (_: string, { body }: { body: string }) => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: Hex[] };
      const says = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      const fails = (message: string, code = 3) => Response.json({ jsonrpc: "2.0", id, error: { code, message } });
      if (method === "eth_fillTransaction") return fails("the method does not exist", -32601);
      if (method === "eth_chainId") return says("0x13882");
      if (method === "eth_getTransactionCount") return says("0x0");
      if (method === "eth_estimateGas") return ends === "can't be prepared" ? fails("execution reverted") : says("0x5208");
      if (method !== "eth_sendRawTransaction") return fails(`not expected: ${method}`);
      got.push(params[0]!);
      if (ends === "lost") return new Response("gone", { status: 400 });
      return ends === "refused as known" ? fails("already known") : says(`0x${"9".repeat(64)}`);
    });
    const chain = {
      chain: polygonAmoy, getChainId: async () => polygonAmoy.id, getTransactionCount: async () => 0, getBalance: async () => parseEther("9"), readContract: async () => parseEther("9"),
      getBlock: async () => ({ baseFeePerGas: 1n }), estimateMaxPriorityFeePerGas: async () => 1n,
      waitForTransactionReceipt: async () => (ends === "times out" && !late ? Promise.reject(new Error("Timed out")) : { status: ends === "reverts" ? "reverted" : "success" }),
    } as unknown as ChainClient;
    const at = turns<string>(0, (on, why) => void told.push(`${on}: ${why.replace(/0x\w+/, "0x")}`));
    let unconfirmed: string | null = null;
    const goes = () => at("Amoy", {
      waits: async () => null, stops: async () => null, stuck: async () => unconfirmed, ended: () => "blocked", sent: () => 0,
      run: () => topUp(chain, `0x${"1".repeat(64)}`, [{ to: A, name: "A", gas: 0n, mana: 1n }], (hash) => sent.push(hash), "https://rpc.example.com").then(() => "passed", (e: Error) => {
        if (e instanceof Unconfirmed) unconfirmed = e.message;
        return "failed";
      }),
    });
    const first = await goes();
    // The first one is mined at last.
    late = true;
    const second = await goes();
    t.mock.restoreAll();
    return { ended: [first, second], got: got.length, kept: sent.length, stopped: told.length };
  }
  it("is never sent again by the next use case once one has no receipt, even if it is mined later", async (t) => {
    for (const ends of ["times out", "lost", "refused as known"] as const) assert.deepEqual(await twice(t, ends), { ended: ["failed", "blocked"], got: 1, kept: 1, stopped: 1 }, ends);
  });
  it("goes on after one that is known to have ended, or that never went out", async (t) => {
    assert.deepEqual(await twice(t, "mined"), { ended: ["passed", "passed"], got: 2, kept: 2, stopped: 0 });
    assert.deepEqual(await twice(t, "reverts"), { ended: ["failed", "failed"], got: 2, kept: 2, stopped: 0 });
    assert.deepEqual(await twice(t, "can't be prepared"), { ended: ["failed", "failed"], got: 0, kept: 0, stopped: 0 });
  });
});
