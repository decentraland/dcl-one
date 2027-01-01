import { settleAttempt } from "./attempts";
import type { ChainId } from "@shop/model/chain";
import { createRpcReader as createReader, getDocumentShopChainReader, setDocumentShopChainReader, waitForReceipt as receiptOf, type ChainReader as WebChainReader } from "../../../../../web-core/shop-rpc";
import { rpcUrl } from "./config";

export { defaultSleep, minedThrough, RpcError, type TxLog, type TxReceipt, type WaitOptions } from "../../../../../web-core/shop-rpc";

export type ChainReader = WebChainReader<ChainId>;

/** The shared wait, which also ends what this page keeps of the request once its receipt is in. */
export async function waitForReceipt(...wait: Parameters<typeof receiptOf>): ReturnType<typeof receiptOf> {
  const receipt = await receiptOf(...wait);
  if (receipt) await settleAttempt(wait[2]);
  return receipt;
}

export function createRpcReader(opts: { url?: (chainId: ChainId) => string | null; fetchImpl?: typeof fetch } = {}): ChainReader {
  return createReader({ url: opts.url ?? rpcUrl, fetchImpl: opts.fetchImpl });
}

/** The document's reader: each chain's configured read-only RPC. */
export function shopChainReader(): ChainReader {
  return getDocumentShopChainReader(createRpcReader);
}

/** Tests, stories and hosts with their own RPC install a reader here. */
export const setShopChainReader = setDocumentShopChainReader;
