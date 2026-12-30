import { encodeFunctionData, parseAbi } from "viem";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { callSubject, holdRelayed, relayedMayRun } from "./relayed-calls";

const ABI = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function cancelOrder(address nft, uint256 assetId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function setMinters(address[] minters, bool[] values)",
]);
const [A, B, NFT] = ["a1", "b2", "c3"].map((byte) => `0x${byte.repeat(20)}` as const) as [`0x${string}`, `0x${string}`, `0x${string}`];
const approve = (spender: `0x${string}`, amount: bigint) => encodeFunctionData({ abi: ABI, functionName: "approve", args: [spender, amount] });
const call = (data: `0x${string}`, from = A) => ({ chainId: 137, from, to: NFT, data });
const at = (nonce: bigint) => async () => nonce;

const kept = new Map<string, string>();
let full = false;
vi.stubGlobal("localStorage", {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem(key: string, value: string) {
    if (full) throw new Error("full");
    kept.set(key, value);
  },
  removeItem: (key: string) => kept.delete(key),
});
afterAll(() => void vi.unstubAllGlobals());

beforeEach(() => {
  kept.clear();
  full = false;
});

describe("what a call acts on", () => {
  it("is the same for an approval of another amount, and another for another spender", () => {
    expect(callSubject(approve(B, 1n))).toBe(callSubject(approve(B, 2n)));
    expect(callSubject(approve(B, 1n))).not.toBe(callSubject(approve(A, 1n)));
  });

  it("is the token a transfer or a cancellation names, and the collection for its sellers", () => {
    const transfer = (to: `0x${string}`, id: bigint) => callSubject(encodeFunctionData({ abi: ABI, functionName: "safeTransferFrom", args: [A, to, id] }));
    const cancel = (id: bigint) => callSubject(encodeFunctionData({ abi: ABI, functionName: "cancelOrder", args: [NFT, id] }));
    const minters = (on: boolean) => callSubject(encodeFunctionData({ abi: ABI, functionName: "setMinters", args: [[B], [on]] }));
    expect(transfer(A, 1n)).toBe(transfer(B, 1n));
    expect(transfer(A, 1n)).not.toBe(transfer(A, 2n));
    expect(cancel(1n)).not.toBe(cancel(2n));
    expect(minters(true)).toBe(minters(false));
  });

  it("is a call of another kind itself", () => expect(callSubject("0x12345678AA")).toBe("0x12345678aa"));
});

describe("a relayed call", () => {
  it("may run until its nonce is past, and nothing is read when none was handed over", async () => {
    const read = vi.fn(at(4n));
    expect(await relayedMayRun(call(approve(B, 1n)), read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    holdRelayed(call(approve(B, 1n)), 4n);
    expect(await relayedMayRun(call(approve(B, 9n)), read)).toBe(true);
    expect(await relayedMayRun(call(approve(A, 1n)), read)).toBe(false);
    expect(await relayedMayRun(call(approve(B, 1n), B), read)).toBe(false);
    expect(await relayedMayRun(call(approve(B, 9n)), at(5n))).toBe(false);
    // Past once is past for good.
    expect(await relayedMayRun(call(approve(B, 9n)), at(4n))).toBe(false);
  });

  it("may run while its nonce can't be read", async () => {
    holdRelayed(call(approve(B, 1n)), 4n);
    expect(await relayedMayRun(call(approve(B, 1n)), () => Promise.reject(new Error("busy")))).toBe(true);
  });

  it("is let go when the relay sent nothing, and the one before it is kept", async () => {
    holdRelayed(call(approve(B, 1n)), 4n);
    holdRelayed(call(approve(B, 2n)), 4n)();
    expect(await relayedMayRun(call(approve(B, 2n)), at(4n))).toBe(true);
  });

  it("isn't let go by an older one's answer", async () => {
    const first = holdRelayed(call(approve(B, 1n)), 4n);
    holdRelayed(call(approve(B, 2n)), 4n);
    first();
    expect(await relayedMayRun(call(approve(B, 2n)), at(4n))).toBe(true);
  });

  it("is known in this page when there is no storage", async () => {
    full = true;
    const letGo = holdRelayed(call(approve(A, 1n)), 4n);
    expect(await relayedMayRun(call(approve(A, 1n)), at(4n))).toBe(true);
    letGo();
    expect(await relayedMayRun(call(approve(A, 1n)), at(4n))).toBe(false);
  });
});
