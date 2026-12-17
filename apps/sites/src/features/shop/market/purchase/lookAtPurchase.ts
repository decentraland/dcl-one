import type { ChainId } from "@shop/model/chain";
import { sameAddress } from "@shop/model/address";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { readManaAllowance } from "../lib/mana";
import { readContract } from "../lib/rpc";
import { bounded, READ_TIMEOUT_MS } from "../lib/tx";
import { lookAtReceipt, type TxLook } from "../components/useTxWatch";

/**
 * How the purchase of a token went, by its hash or by its result: the token is the buyer's, also when the wallet sent the
 * purchase again under another hash.
 */
export async function lookAtSale(chainId: ChainId, hash: string, token: { contractAddress: string; tokenId: string }, buyer: string): Promise<TxLook> {
  const [receipt, owner] = await Promise.all([
    lookAtReceipt(chainId, hash).catch((): TxLook => "waiting"),
    bounded(readContract({ chainId, address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)] }), READ_TIMEOUT_MS).catch(() => null),
  ]);
  return typeof owner === "string" && sameAddress(owner, buyer) ? "confirmed" : receipt;
}

/** How a MANA approval went, by its hash or by its result: the spender may take the amount. */
export async function lookAtApproval(chainId: ChainId, hash: string, buyer: string, spender: string, amount: bigint): Promise<TxLook> {
  const [receipt, allowed] = await Promise.all([
    lookAtReceipt(chainId, hash).catch((): TxLook => "waiting"),
    bounded(readManaAllowance(chainId, buyer, spender), READ_TIMEOUT_MS).catch(() => 0n),
  ]);
  return allowed >= amount ? "confirmed" : receipt;
}

/** How the clearing of an earlier MANA allowance went, by its hash or by its result: the spender may take nothing. */
export async function lookAtClearing(chainId: ChainId, hash: string, buyer: string, spender: string): Promise<TxLook> {
  const [receipt, allowed] = await Promise.all([
    lookAtReceipt(chainId, hash).catch((): TxLook => "waiting"),
    bounded(readManaAllowance(chainId, buyer, spender), READ_TIMEOUT_MS).catch(() => null),
  ]);
  return allowed === 0n ? "confirmed" : receipt;
}
