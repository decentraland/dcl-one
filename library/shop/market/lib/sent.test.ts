import { beforeEach, describe, expect, it, vi } from "vitest";

import { learnNonce, nonceKnown, nonceUsed, noteSent, overBy, resetSentForTests, type Ask } from "./sent";

const HASH = `0x${"aB".repeat(32)}`;
const FROM = `0x${"1".repeat(40)}`;

/** A node that knows the transaction at nonce 7, with `mined` of its sender's mined as of each block; the newest is 100. */
const node = (over: Partial<Record<string, (params: unknown[]) => unknown>> = {}, mined = (_block: number) => 7) =>
  vi.fn<Ask>(async (method, params) => {
    if (over[method]) return over[method](params);
    if (method === "eth_getTransactionByHash") return { hash: HASH.toLowerCase(), from: FROM, nonce: "0x7" };
    if (method === "eth_blockNumber") return "0x64";
    if (method === "eth_getTransactionCount") return `0x${mined(Number(params[1])).toString(16)}`;
    throw new Error(method);
  });

describe("nonceUsed", () => {
  beforeEach(() => {
    resetSentForTests();
    noteSent(HASH, FROM);
  });

  it.each([
    ["a smart wallet's bundler", false, () => noteSent(HASH, `0x${"2".repeat(40)}`)],
    // Its wallet signed it and has nothing to cancel.
    ["a relayer", true, () => resetSentForTests()],
  ])("says no of one sent by %s, which may send the same again at another nonce", async (_who, known, asked) => {
    asked();
    expect(await nonceUsed(node({}, () => 8), HASH)).toBe(false);
    expect(nonceKnown(HASH)).toBe(known);
  });

  it("says by which block it was over, so that what it did is read there", async () => {
    expect(await overBy(node({}, (block) => (block >= 99 ? 8 : 7)), HASH)).toBe(99n);
    expect(await overBy(node(), HASH)).toBeNull();
  });

  it("is so once its sender mined that nonce, as of the block before the newest", async () => {
    expect(await nonceUsed(node(), HASH)).toBe(false);
    // Only in the newest block: a node a block behind wouldn't show what it did.
    expect(await nonceUsed(node({}, (block) => (block >= 100 ? 8 : 7)), HASH)).toBe(false);
    const ask = node({}, (block) => (block >= 99 ? 8 : 7));
    expect(await nonceUsed(ask, HASH)).toBe(true);
    expect(ask).toHaveBeenCalledWith("eth_getTransactionCount", [FROM, "0x63"]);
  });

  it("keeps the nonce once it was seen: a node forgets a transaction that was replaced", async () => {
    await learnNonce(node(), HASH);
    expect(nonceKnown(HASH)).toBe(true);
    const forgot = node({ eth_getTransactionByHash: () => null }, () => 8);
    expect(await nonceUsed(forgot, HASH)).toBe(true);
    expect(forgot).not.toHaveBeenCalledWith("eth_getTransactionByHash", expect.anything());
  });

  it.each([
    ["doesn't know it", () => null],
    ["answers another's", () => ({ hash: `0x${"2".repeat(64)}`, from: FROM, nonce: "0x7" })],
    ["answers no nonce", () => ({ hash: HASH, from: FROM })],
    ["fails", () => { throw new Error("down"); }],
  ])("says no while the node %s, and asks again the next time", async (_what, answer) => {
    expect(await nonceUsed(node({ eth_getTransactionByHash: answer }, () => 99), HASH)).toBe(false);
    expect(nonceKnown(HASH)).toBe(false);
    expect(await nonceUsed(node({}, () => 8), HASH)).toBe(true);
  });

  it.each(["eth_blockNumber", "eth_getTransactionCount"])("says no when %s can't be read", async (method) => {
    expect(await nonceUsed(node({ [method]: () => { throw new Error("down"); } }, () => 99), HASH)).toBe(false);
    expect(await nonceUsed(node({ [method]: () => null }, () => 99), HASH)).toBe(false);
  });
});
