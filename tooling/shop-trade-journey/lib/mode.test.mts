import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEther } from "viem";
import { capAmoy, MAX_GWEI } from "./fees.mts";
import type { Hex } from "viem";
import { stuckAt } from "./direct.mts";
import { dearNow, lines, modeOf, tooDear, turns, whyStop } from "./mode.mts";
import { AMOY, SEPOLIA } from "./places.mts";

describe("modeOf", () => {
  it("sends nothing unless it is told to, in so many words", () => {
    for (const args of [["all"], ["UC-01", "UC-05b"], ["--preflight"], ["spend-gas"], []]) {
      const { gas, holds } = modeOf(args);
      assert.deepEqual([args.join(), gas, holds], [args.join(), false, true]);
    }
    for (const almost of ["--spend-gas=no", "--spend"]) assert.throws(() => modeOf([almost, "all"]), /there is no --spend/);
    const { gas, holds, names } = modeOf(["--spend-gas", "J-01"]);
    assert.deepEqual([gas, holds, names], [true, false, ["J-01"]]);
  });
  it("runs several at a time only when nothing is sent", () => {
    assert.deepEqual([modeOf(["all"]).atOnce, modeOf(["all", "--at-once=5"]).atOnce, modeOf(["--spend-gas", "all", "--at-once=5"]).atOnce], [3, 5, 1]);
    for (const wrong of ["0", "7", "2.5", "many", ""]) assert.throws(() => modeOf([`--at-once=${wrong}`]), /from 1 to 6/);
  });
});

describe("a plan", () => {
  it("never goes with a run that sends", () => {
    const { gas, holds, plan, picks, names } = modeOf(["--plan", "--flow", "sell", "--tier=happy"]);
    assert.deepEqual([gas, holds, plan, picks, names], [false, true, true, { flow: ["sell"], tier: ["happy"] }, []]);
    assert.throws(() => modeOf(["--plan", "--spend-gas", "all"]), /sends nothing/);
  });
});

describe("the options", () => {
  it("take the limit of the price of gas either way, 90 gwei by default", () =>
    assert.deepEqual(["all", "--max-gwei 60 UC-01", "UC-01 --max-gwei=60.5"].map((l) => modeOf(l.split(" "))).map((m) => [m.maxGwei, m.names]), [[90, ["all"]], [60, ["UC-01"]], [60.5, ["UC-01"]]]));
  it("refuses one that isn't there, that comes twice, or with no number", () => {
    for (const line of ["--max-gwei", "--max-gwei all", "--max-gwei=0", "--max-gwei=501", "all --max-gwei=", "all --max-gwei 90 --max-gwei 100", "--spend-gass all", "all --dry", "--preflight --flow sell"]) assert.throws(() => modeOf(line.split(" ")), Error, line);
  });
});

describe("tooDear", () => {
  it("starts nothing over the limit", () => {
    assert.equal(tooDear(89.9, 90), null);
    assert.match(tooDear(113.1, 90)!, /at 113\.1 gwei, over the limit of 90 gwei/);
  });
});

describe("dearNow", () => {
  const at = (gwei: string) => ({ getBlock: async () => ({ baseFeePerGas: parseEther(gwei, "gwei") }), estimateMaxPriorityFeePerGas: async () => parseEther("30", "gwei") });
  it("goes by the limit of the testnet that it asks", async (t) => {
    t.after(() => capAmoy(MAX_GWEI));
    capAmoy(100);
    assert.deepEqual([await dearNow(AMOY, at("70")), await dearNow(SEPOLIA, at("70"))], [null, "Sepolia's gas is at 100.0 gwei, over the limit of 10 gwei"]);
    assert.equal(await dearNow(AMOY, at("71")), "Amoy's gas is at 101.0 gwei, over the limit of 100 gwei");
  });
  it("starts nothing at a price that nobody could read", async () => {
    const silent = { ...at("1"), getBlock: () => Promise.reject(new Error("no answer")) };
    assert.equal(await dearNow(SEPOLIA, silent), "Sepolia's price of gas can't be read: no answer");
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

describe("turns, in a run that sends", () => {
  /** A batch whose use cases say in turn what `waits` and `stops` say here, and then the last of each. */
  const batch = () => {
    let now = 1_000_000;
    const at = turns<string>(30_000, () => {}, { now: () => now, sleep: async (ms) => void (now += ms) });
    let sent = 0;
    const next = (answers: (string | null)[], seen: { times: number }) => async () => answers[Math.min(seen.times++, answers.length - 1)]!;
    return async ({ on = "Sepolia", waits = [null], stops = [null], mayBeFreed = true, sends = 0 }: { on?: "Amoy" | "Sepolia"; waits?: (string | null)[]; stops?: (string | null)[]; mayBeFreed?: boolean; sends?: number }) => {
      const asked = { times: 0 };
      const said = await at(on, { waits: next(waits, asked), stops: next(stops, { times: 0 }), mayBeFreed, stuck: async () => null, ended: (why) => why, sent: () => sent, run: async () => ((sent += sends), "ran") });
      return [said, asked.times] as const;
    };
  };
  const LAND = "waits for a LAND";
  it("asks at its turn, and once more for what the one before may have freed", async () => {
    const turn = batch();
    assert.deepEqual(await turn({ waits: [LAND, null] }), [LAND, 1], "nothing was sent yet");
    assert.deepEqual(await turn({ sends: 1 }), ["ran", 1]);
    assert.deepEqual(await turn({ waits: [LAND, LAND, null] }), ["ran", 3]);
  });
  it("gives up once the Shop has had its time, and starts it when nothing was sent since", async () => {
    const turn = batch();
    await turn({ sends: 1 });
    assert.deepEqual(await turn({ waits: [LAND] }), [LAND, 7], "at once, and then every five seconds for thirty");
    await turn({ sends: 0 });
    assert.deepEqual(await turn({ waits: [LAND] }), [LAND, 1]);
  });
  it("asks once for what no other can free, on the other testnet, or in a batch that starts nothing else", async () => {
    const turn = batch();
    await turn({ sends: 1 });
    assert.deepEqual(await turn({ waits: ["a day has to pass", null], mayBeFreed: false }), ["a day has to pass", 1]);
    assert.deepEqual(await turn({ waits: [LAND, null], on: "Amoy" }), [LAND, 1]);
    assert.deepEqual(await turn({ waits: [LAND, null], stops: ["over its limit"] }), [LAND, 1]);
  });
  it("sends nothing else on a testnet for the rest of the batch once something sent there isn't known, and goes on on the other one", async () => {
    // Two use cases with windows of their own: all that is left of the first one is what it sent.
    const hash = `0x${"1".repeat(64)}` as Hex;
    const batchAfter = async (first: Hex | null, status: string | null) => {
      const chain = { waitForTransactionReceipt: async () => (status ? { status, transactionHash: hash, blockNumber: 9n } : Promise.reject(new Error("Timed out"))) } as never;
      const sent: Record<"Amoy" | "Sepolia", (Hex | null)[]> = { Amoy: [], Sepolia: [] };
      const at = turns<string>(30_000, () => {});
      const goes = (on: "Amoy" | "Sepolia", sends: (Hex | null)[]) =>
        at(on, { waits: async () => null, stops: async () => null, stuck: () => stuckAt(chain, sent[on]), ended: (why) => why, sent: () => sent[on].length, run: async () => (sent[on].push(...sends), "ran") });
      const said = [await goes("Amoy", [first]), await goes("Amoy", [hash]), await goes("Sepolia", [])];
      // It is mined at last: what this batch goes by was read before.
      status = "success";
      return [...said, await goes("Amoy", [hash]), sent.Amoy.length];
    };
    const over = "nobody knows what became of a transaction of an earlier one, so this batch sends nothing else there";
    assert.deepEqual(await batchAfter(hash, null), ["ran", over, "ran", over, 1]);
    assert.deepEqual(await batchAfter(null, "success"), ["ran", over, "ran", over, 1]);
    // One that failed for sure is known.
    assert.deepEqual(await batchAfter(hash, "reverted"), ["ran", "ran", "ran", "ran", 3]);
  });
  it("says that a testnet stopped as soon as it does, also after its last one, and whatever is mined later", async () => {
    const told: string[] = [];
    const at = turns<string>(30_000, (on, why) => void told.push(`${on}: ${why}`));
    let why: string | null = null;
    // Its windows sent nothing: it was the treasury, before its first step.
    const goes = (on: "Amoy" | "Sepolia", leaves: string | null) => at(on, { waits: async () => null, stops: async () => null, stuck: async () => why, ended: (x) => `blocked: ${x}`, sent: () => 0, run: async () => ((why = leaves), "passed") });
    assert.equal(await goes("Sepolia", null), "passed");
    assert.equal(await goes("Amoy", "no receipt"), "passed");
    assert.deepEqual(told, ["Amoy: no receipt"]);
    why = null;
    assert.deepEqual([await goes("Sepolia", null), await goes("Amoy", null), told], ["passed", "blocked: no receipt", ["Amoy: no receipt"]]);
  });
  it("reads the limits of the batch last, after the wait", async () => {
    const turn = batch();
    assert.deepEqual(await turn({ stops: ["over its limit"] }), ["over its limit", 1]);
    await turn({ sends: 1 });
    assert.deepEqual(await turn({ waits: [LAND, null], stops: [null, "too dear"] }), ["too dear", 2]);
  });
});

describe("what use cases share", () => {
  it("is used by one at a time, in order, also after one that fails", async () => {
    const inLine = lines();
    const did: string[] = [];
    const work = (name: string, ms: number, fails = false) => async () => {
      did.push(`${name} starts`);
      await new Promise((done) => setTimeout(done, ms));
      did.push(`${name} ends`);
      if (fails) throw new Error(name);
      return name;
    };
    const all = await Promise.allSettled([inLine("Credits", work("first", 20, true)), inLine("Credits", work("second", 1)), inLine(undefined, work("other", 1)), inLine("MANA", work("mana", 1))]);
    assert.deepEqual(all.map((r) => (r.status === "fulfilled" ? r.value : "failed")), ["failed", "second", "other", "mana"]);
    assert.ok(did.indexOf("second starts") > did.indexOf("first ends"), did.join(", "));
    assert.ok(did.indexOf("other ends") < did.indexOf("first ends") && did.indexOf("mana ends") < did.indexOf("first ends"), did.join(", "));
  });
});
