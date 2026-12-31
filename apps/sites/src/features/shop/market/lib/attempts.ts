// How the site reads whether an earlier request is over (`@shop/checkout/chain/attempts`), from the chain.
import { encodeFunctionData, parseAbi } from "viem";

import { AttemptOpenError, type AttemptReads } from "@shop/checkout/chain/attempts";
import type { RefusedCall } from "@shop/checkout/lib/relay-refusal";
import { keepNonce, nonceUsed } from "@shop/market/lib/sent";
import type { ChainId } from "@shop/model/chain";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import { receiptOf } from "@web-core/shop-rpc";
import { rpc } from "./rpc";
import { EarlierMayRunError } from "./tx";

const NONCE_ABI = parseAbi(["function getNonce(address user) view returns (uint256 nonce)"]);

/** The contract's meta-transaction nonce for `from`: the one its next meta-transaction signs. */
export async function readNonce(contract: { chainId: ChainId; address: string }, from: string, block?: bigint): Promise<bigint> {
  const data = encodeFunctionData({ abi: NONCE_ABI, functionName: "getNonce", args: [from as `0x${string}`] });
  const raw = await rpc<string>(contract.chainId, "eth_call", [{ to: contract.address, data }, block === undefined ? "latest" : `0x${block.toString(16)}`]);
  return BigInt(raw);
}

export function attemptReads(call: RefusedCall): AttemptReads {
  const chainId = call.chainId as ChainId;
  return {
    nonce: () => bounded(readNonce({ chainId, address: call.to }, call.from), READ_TIMEOUT_MS),
    over: (hash, nonce) => {
      if (nonce !== null) keepNonce(hash, call.from, nonce);
      const ask = (method: string, params: unknown[]) => rpc<unknown>(chainId, method, params);
      const mined = async () => receiptOf(await ask("eth_getTransactionReceipt", [hash]), hash) !== null;
      return bounded(mined().catch(() => false).then((is) => is || nonceUsed(ask, hash)), READ_TIMEOUT_MS);
    },
    block: () => bounded(rpc<string>(chainId, "eth_blockNumber", []).then(BigInt), READ_TIMEOUT_MS),
  };
}

/** An earlier request that may still run, as the site's writes say it. */
export function asEarlier(e: unknown): never {
  throw e instanceof AttemptOpenError ? new EarlierMayRunError(undefined, !e.routes.includes("wallet"), e.check, e.exit) : e;
}
