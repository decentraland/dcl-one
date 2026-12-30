// @vitest-environment jsdom
// What ends a wallet's earlier transaction, as the site's own reads tell it.
import { afterEach, describe, expect, it } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { attemptReads } from "./attempts";
import { setRpcTransport } from "./rpc";

const HASH = `0x${"a1".repeat(32)}`;
const OWNER = `0x${"b".repeat(40)}`;
const own = { transactionHash: HASH, status: "0x1", blockNumber: "0x10", blockHash: `0x${"b".repeat(64)}`, transactionIndex: "0x0", logs: [] };
let restore = () => {};
afterEach(() => restore());

/** Whether it is over, with `receipt` for its receipt and `count` transactions mined from its owner. */
function over(receipt: unknown, count = "0x7") {
  restore = setRpcTransport(async (_chain, method) => ({ eth_getTransactionReceipt: receipt, eth_getTransactionCount: count, eth_blockNumber: "0x20" })[method] ?? null);
  return attemptReads({ chainId: CHAIN.POLYGON, from: OWNER, to: `0x${"c".repeat(40)}`, data: "0x12" }).over(HASH, 7n);
}

describe("a wallet's transaction", () => {
  it.each<[string, unknown]>([
    ["no receipt", null],
    ["an empty answer", {}],
    ["another transaction's receipt", { ...own, transactionHash: `0x${"2".repeat(64)}` }],
    ["a receipt without its block", { ...own, blockNumber: null }],
    ["a receipt with no result", { ...own, status: null }],
    ["a receipt whose logs can't be read", { ...own, logs: null }],
  ])("isn't over with %s", async (_, receipt) => expect(await over(receipt)).toBe(false));

  it.each<[string, unknown, string?]>([
    ["it went through", own],
    ["it was reverted", { ...own, status: "0x0" }],
    ["another one took its nonce", {}, "0x8"],
  ])("is over once %s", async (_, receipt, count) => expect(await over(receipt, count)).toBe(true));
});
