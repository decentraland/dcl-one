import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { fakeChain } from "../testing";
import { POL_USD_FEED, readPolUsdRate } from "../ethereum/usd";
import { readCallFee } from "./callFee";
import { RpcError, setRpcTransport } from "./rpc";

const FROM = `0x${"b0".repeat(20)}`;
const CALL = { chainId: CHAIN.POLYGON, from: FROM, to: `0x${"c0".repeat(20)}`, data: "0x1234" as const };
const noSleep = async () => {};
let restore: () => void = () => {};
afterEach(() => restore());

describe("readCallFee", () => {
  type Chain = NonNullable<Parameters<typeof fakeChain>[0]["calls"]>;
  let calls: Chain;
  beforeEach(() => void (calls = []));

  it("prices the very call at the base fee and the whole tip the node suggests, against what its account holds", async () => {
    restore = fakeChain({ calls, fee: { gas: 200_000n, balance: 5n } });
    expect(await readCallFee(CALL, noSleep)).toEqual({ likelyFee: 200_000n * 100n * 10n ** 9n, maxFee: 200_000n * 100n * 10n ** 9n, balance: 5n });
    expect(calls.find(({ method }) => method === "eth_estimateGas")).toMatchObject({ chainId: CHAIN.POLYGON, params: [{ from: FROM, to: CALL.to, data: "0x1234" }, "0x64"] });
  });

  it("tells a call that would fail only once it fails again on newer blocks", async () => {
    restore = fakeChain({ calls, fee: { fails: true } });
    expect(await readCallFee(CALL, noSleep)).toBe("fails");
    expect(calls.filter(({ method }) => method === "eth_estimateGas")).toHaveLength(3);
  });

  // A revert is told whatever the reads it doesn't need do.
  it.each<[string, string, () => unknown]>([
    ["the fee history fails", "eth_feeHistory", () => Promise.reject(new RpcError("busy", -32005))],
    ["the tip fails", "eth_maxPriorityFeePerGas", () => Promise.reject(new RpcError("busy", -32005))],
    ["the fee history never answers", "eth_feeHistory", () => new Promise(() => {})],
    ["the balance never answers", "eth_getBalance", () => new Promise(() => {})],
  ])("tells a call that would fail though %s", async (_, down, answer) => {
    restore = setRpcTransport(async (_chain, method) => {
      if (method === down) return answer();
      if (method === "eth_estimateGas") throw new RpcError("execution reverted", 3);
      return { eth_blockNumber: "0x64", eth_getCode: "0x", eth_getBalance: "0x1", eth_feeHistory: { baseFeePerGas: ["0x1"] }, eth_maxPriorityFeePerGas: "0x1" }[method];
    });
    expect(await readCallFee(CALL, noSleep)).toBe("fails");
  });

  it("tells a call that would fail when the reads after the first rejection aren't answered", async () => {
    let estimates = 0;
    restore = setRpcTransport(async (_chain, method) => {
      if (method === "eth_estimateGas") throw ++estimates > 1 ? new RpcError("busy", -32005) : new RpcError("execution reverted", 3);
      return { eth_blockNumber: "0x64", eth_getCode: "0x", eth_getBalance: "0x1", eth_feeHistory: { baseFeePerGas: ["0x1"] }, eth_maxPriorityFeePerGas: "0x1" }[method];
    });
    expect(await readCallFee(CALL, noSleep)).toBe("fails");
  });

  it("takes the estimate of a node that catches up with the step before", async () => {
    const fee: { fails?: boolean } = { fails: true };
    restore = fakeChain({ calls, fee });
    expect(await readCallFee(CALL, async () => void (fee.fails = false))).toMatchObject({ balance: 10n ** 18n });
  });

  it("tells nothing of an account with code, whose fee another may pay, even when the call fails from it", async () => {
    restore = fakeChain({ fee: { fails: true }, code: { [FROM]: "0xef0100" } });
    expect(await readCallFee(CALL, noSleep)).toBeNull();
  });

  it.each(["eth_blockNumber", "eth_getCode", "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_estimateGas"])("tells nothing when %s isn't answered", async (down) => {
    restore = setRpcTransport(async (_chain, method) => {
      if (method === down) throw new RpcError("busy", -32005);
      return { eth_blockNumber: "0x64", eth_getCode: "0x", eth_getBalance: "0x1", eth_feeHistory: { baseFeePerGas: ["0x1"] }, eth_maxPriorityFeePerGas: "0x1", eth_estimateGas: "0x1" }[method];
    });
    expect(await readCallFee(CALL, noSleep)).toBeNull();
  });

  it("tells the fee without a balance when only that isn't answered", async () => {
    restore = setRpcTransport(async (_chain, method) => {
      if (method === "eth_getBalance") throw new RpcError("busy", -32005);
      return { eth_blockNumber: "0x64", eth_getCode: "0x", eth_feeHistory: { baseFeePerGas: ["0x2"] }, eth_maxPriorityFeePerGas: "0x1", eth_estimateGas: "0x5" }[method];
    });
    expect(await readCallFee(CALL, noSleep)).toEqual({ likelyFee: 15n, maxFee: 15n, balance: null });
  });
});

describe("readPolUsdRate", () => {
  const word = (value: bigint) => value.toString(16).padStart(64, "0");
  const NOW = 1_800_000_000;
  const feed = (age: number) => {
    restore = setRpcTransport(async (chainId, method, params) => {
      const [{ to, data }] = params as [{ to: string; data: string }];
      if (chainId !== CHAIN.POLYGON || method !== "eth_call" || to !== POL_USD_FEED) throw new Error("another feed");
      return `0x${data.startsWith("0x313ce567") ? word(8n) : [7n, 5_600_000n, BigInt(NOW - age), BigInt(NOW - age), 7n].map(word).join("")}`;
    });
  };

  it("reads Polygon's own feed, whose rounds come a little past its heartbeat", async () => {
    feed(35);
    expect(await readPolUsdRate(NOW * 1000)).toEqual({ rate: 5_600_000n, decimals: 8 });
  });

  it("tells no price once several rounds are missing", async () => {
    feed(301);
    expect(await readPolUsdRate(NOW * 1000)).toBeNull();
  });
});
