// Whether an earlier relayed call on the same thing may still run (`@shop/checkout/chain/relayed-calls`), read from the chain.
import { encodeFunctionData, parseAbi } from "viem";

import { relayedMayRun } from "@shop/checkout/chain/relayed-calls";
import type { RefusedCall } from "@shop/checkout/lib/relay-refusal";
import type { ChainId } from "@shop/model/chain";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import { rpc } from "./rpc";

const NONCE_ABI = parseAbi(["function getNonce(address user) view returns (uint256 nonce)"]);

/** The contract's meta-transaction nonce for `from`: the one its next meta-transaction signs. */
export async function readNonce(contract: { chainId: ChainId; address: string }, from: string, block?: bigint): Promise<bigint> {
  const data = encodeFunctionData({ abi: NONCE_ABI, functionName: "getNonce", args: [from as `0x${string}`] });
  const raw = await rpc<string>(contract.chainId, "eth_call", [{ to: contract.address, data }, block === undefined ? "latest" : `0x${block.toString(16)}`]);
  return BigInt(raw);
}

export const mayStillRun = (call: RefusedCall): Promise<boolean> => relayedMayRun(call, () => bounded(readNonce({ chainId: call.chainId as ChainId, address: call.to }, call.from), READ_TIMEOUT_MS));
