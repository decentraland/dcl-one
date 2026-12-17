import type { ChainId } from "@shop/model/chain";
import { sameAddress } from "@shop/model/address";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { overBy } from "@shop/market/lib/sent";
import { readManaAllowance } from "../lib/mana";
import { readContract, rpc } from "../lib/rpc";
import { bounded, READ_TIMEOUT_MS, type PurchaseFailure } from "../lib/tx";
import { lookAtReceipt, type TxLook } from "../components/useTxWatch";

/**
 * How a transaction went, by its receipt or by what it would have done: one the wallet sent again with another fee has
 * another hash, and the first never gets a receipt. `happened` reads that as of `block`, or the latest without one, and
 * throws when it can't. `dropped` takes both: it can't run any more, and what it would have done isn't there. Both are read
 * at one block, so nodes at different blocks can't make a purchase that went through look cancelled.
 */
export async function lookAt(chainId: ChainId, hash: string, happened: (block?: bigint) => Promise<boolean>): Promise<TxLook> {
  const over = await bounded(overBy((method, params) => rpc(chainId, method, params), hash), READ_TIMEOUT_MS).catch(() => null);
  const [receipt, done] = await Promise.all([lookAtReceipt(chainId, hash).catch(() => null), bounded(happened(over ?? undefined), READ_TIMEOUT_MS).catch(() => null)]);
  if (done) return "confirmed";
  return over !== null && receipt === "waiting" && done === false ? "dropped" : (receipt ?? "waiting");
}

/** How the purchase of a token went: the token is the buyer's. */
export const lookAtSale = (chainId: ChainId, hash: string, token: { contractAddress: string; tokenId: string }, buyer: string): Promise<TxLook> =>
  lookAt(chainId, hash, async (block) => sameAddress((await readContract({ chainId, address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)], block })) as string, buyer));

/** How a MANA approval went: the spender may take the amount. */
export const lookAtApproval = (chainId: ChainId, hash: string, buyer: string, spender: string, amount: bigint): Promise<TxLook> =>
  lookAt(chainId, hash, async (block) => (await readManaAllowance(chainId, buyer, spender, block)) >= amount);

/** How the clearing of an earlier MANA allowance went: the spender may take nothing. */
export const lookAtClearing = (chainId: ChainId, hash: string, buyer: string, spender: string): Promise<TxLook> =>
  lookAt(chainId, hash, async (block) => (await readManaAllowance(chainId, buyer, spender, block)) === 0n);

/** What a buy dialog sent, as it was when the buyer pressed Buy: the listing or the account on screen may change while it confirms. */
export type SentPurchase = { chainId: ChainId; buyer: string; price: bigint; token: { contractAddress: string; tokenId: string } | null; spender: string | null };

/** How a purchase still confirming goes: the sale itself, or the approval or the clearing before it. */
export function lookAtPurchase(still: Exclude<PurchaseFailure, { kind: "error" }>, { chainId, buyer, price, token, spender }: SentPurchase): Promise<TxLook> {
  if (still.kind === "pending") return token ? lookAtSale(chainId, still.txHash, token, buyer) : lookAtReceipt(chainId, still.txHash);
  if (!spender) return lookAtReceipt(chainId, still.txHash);
  return still.clears ? lookAtClearing(chainId, still.txHash, buyer, spender) : lookAtApproval(chainId, still.txHash, buyer, spender, still.allows ?? price);
}
