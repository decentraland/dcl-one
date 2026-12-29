import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseGwei } from "viem";
import { amoyFees, feesFor } from "./fees.mts";

const reader = (base: bigint | null, tip: () => Promise<bigint>) => ({ getBlock: async () => ({ baseFeePerGas: base }), estimateMaxPriorityFeePerGas: tip });

describe("amoyFees", () => {
  it("raises a tip Amoy would refuse to 30 gwei", () => assert.deepEqual(amoyFees(parseGwei("40"), 1n), { maxPriorityFeePerGas: parseGwei("30"), maxFeePerGas: parseGwei("110") }));
  it("keeps a higher suggestion", () => assert.deepEqual(amoyFees(parseGwei("30"), parseGwei("46")), { maxPriorityFeePerGas: parseGwei("46"), maxFeePerGas: parseGwei("106") }));
});

describe("feesFor", () => {
  it("falls back to the floor when the RPC suggests no tip", async () =>
    assert.deepEqual(await feesFor(80002, reader(parseGwei("30"), () => Promise.reject(new Error("no such method")))), { maxPriorityFeePerGas: parseGwei("30"), maxFeePerGas: parseGwei("90") }));
  it("refuses a block with no base fee", () => assert.rejects(feesFor(80002, reader(null, async () => 0n)), /no base fee/));
  it("leaves other chains to the library", async () => assert.deepEqual(await feesFor(11155111, reader(1n, async () => 1n)), {}));
});
