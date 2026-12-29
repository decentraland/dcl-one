import { afterEach, expect, it } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { minedThrough } from "@web-core/shop-rpc";

import { rpc, setRpcTransport } from "./rpc";

let restore: () => void = () => {};
afterEach(() => restore());

it("keeps the block a receipt names, for the balances read after it, and nothing any other call answers", async () => {
  const answers: Record<string, unknown> = { eth_getTransactionReceipt: null, eth_getTransactionByHash: { blockNumber: "0x99" } };
  restore = setRpcTransport(async (_chainId, method) => answers[method]);
  expect(await rpc(CHAIN.POLYGON, "eth_getTransactionReceipt", ["0x01"])).toBeNull();
  await rpc(CHAIN.POLYGON, "eth_getTransactionByHash", ["0x01"]);
  expect(minedThrough(CHAIN.POLYGON)).toBeUndefined();
  answers.eth_getTransactionReceipt = { status: "0x1", blockNumber: "0x10" };
  await rpc(CHAIN.POLYGON, "eth_getTransactionReceipt", ["0x01"]);
  expect(minedThrough(CHAIN.POLYGON)).toBe(16n);
});
