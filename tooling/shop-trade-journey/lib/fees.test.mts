import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseGwei } from "viem";
import { capGas, capMaskFees, feesFor, gweiLimit, gweiNow, MAX_GWEI, offer, SEPOLIA_MAX_GWEI } from "./fees.mts";

const gwei = (n: number) => parseGwei(String(n));
const reader = (base: number | null, tip: number | Error = 0) => ({
  getBlock: async () => ({ baseFeePerGas: base === null ? null : gwei(base) }),
  estimateMaxPriorityFeePerGas: async () => {
    if (tip instanceof Error) throw tip;
    return gwei(tip);
  },
});
const [AMOY, SEPOLIA] = [80002, 11155111];

describe("offer", () => {
  it("leaves room for the base fee to double, up to the limit", () => {
    assert.deepEqual(offer({ base: gwei(40), tip: gwei(30) }, gwei(200)), { maxPriorityFeePerGas: gwei(30), maxFeePerGas: gwei(110) });
    assert.equal(offer({ base: gwei(40), tip: gwei(30) }, gwei(90)).maxFeePerGas, gwei(90));
    assert.equal(offer({ base: gwei(10), tip: gwei(30) }, gwei(90)).maxFeePerGas, gwei(50));
  });
});

describe("feesFor", () => {
  afterEach(() => capGas(MAX_GWEI));
  it("raises a tip Amoy would refuse to 30 gwei, and keeps a higher one", async () => {
    assert.equal((await feesFor(AMOY, reader(40, 0.1))).maxPriorityFeePerGas, gwei(30));
    assert.equal((await feesFor(AMOY, reader(40, new Error("no such method")))).maxPriorityFeePerGas, gwei(30));
    assert.deepEqual(await feesFor(AMOY, reader(20, 46)), { maxPriorityFeePerGas: gwei(46), maxFeePerGas: gwei(86) });
  });
  it("refuses a block with no base fee, and a chain that isn't one of the testnets", async () => {
    await assert.rejects(feesFor(AMOY, reader(null)), /no base fee/);
    await assert.rejects(feesFor(137, reader(30)), /137 is not a testnet/);
  });
  it("offers no more than the run's limit, which is there without asking for it", async () => {
    assert.equal((await feesFor(AMOY, reader(40, 30))).maxFeePerGas, gwei(90));
    capGas(100);
    assert.equal((await feesFor(AMOY, reader(40, 30))).maxFeePerGas, gwei(100));
    assert.equal((await feesFor(SEPOLIA, reader(6, 1))).maxFeePerGas, gwei(SEPOLIA_MAX_GWEI));
    assert.deepEqual([gweiLimit(AMOY), gweiLimit(SEPOLIA)], [100, SEPOLIA_MAX_GWEI]);
  });
  it("lowers Sepolia's limit with the run's, and sends nothing over it", async () => {
    capGas(1);
    assert.equal((await feesFor(SEPOLIA, reader(0.8, 0.1))).maxFeePerGas, gwei(1));
    await assert.rejects(feesFor(SEPOLIA, reader(2, 0), async () => {}), /over the limit of 1, and nothing was sent/);
    capGas(0.5);
    capMaskFees();
    assert.equal(gweiLimit(SEPOLIA), 0.5);
  });
  it("waits while gas is over the limit, and then sends nothing", async () => {
    const waited: number[] = [];
    await assert.rejects(feesFor(AMOY, reader(60, 31), async (ms) => void waited.push(ms)), /at 91\.0 gwei, over the limit of 90, and nothing was sent/);
    assert.equal(waited.reduce((a, b) => a + b, 0), 120_000);
    let base = 61;
    const falls = { ...reader(0, 30), getBlock: async () => ({ baseFeePerGas: gwei(base--) }) };
    assert.equal((await feesFor(AMOY, falls, async () => {})).maxFeePerGas, gwei(90));
    assert.equal(base, 59);
  });
});

it("gweiNow is the base fee and the tip", async () => assert.deepEqual([await gweiNow(AMOY, reader(30, 83.1)), await gweiNow(SEPOLIA, reader(0.5, 0.1))], [113.1, 0.6]));
