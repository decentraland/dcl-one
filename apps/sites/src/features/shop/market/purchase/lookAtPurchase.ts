import type { ChainId } from "@shop/model/chain";
import { sameAddress } from "@shop/model/address";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { nonceUsed } from "@shop/market/lib/sent";
import { readManaAllowance } from "../lib/mana";
import { readContract, rpc } from "../lib/rpc";
import { bounded, READ_TIMEOUT_MS } from "../lib/tx";
import { lookAtReceipt, type TxLook } from "../components/useTxWatch";

/**
 * How a transaction went, by its receipt or by what it would have done: one the wallet sent again with another fee has
 * another hash, and the first never gets a receipt. `happened` reads that, and throws when it can't. `dropped` takes both: it
 * can't run any more, and what it would have done isn't there.
 */
export async function lookAt(chainId: ChainId, hash: string, happened: () => Promise<boolean>): Promise<TxLook> {
  // First, so that what is read after it is at least as recent.
  const over = await bounded(nonceUsed((method, params) => rpc(chainId, method, params), hash), READ_TIMEOUT_MS).catch(() => false);
  const [receipt, done] = await Promise.all([lookAtReceipt(chainId, hash).catch(() => null), bounded(happened(), READ_TIMEOUT_MS).catch(() => null)]);
  if (done) return "confirmed";
  return over && receipt === "waiting" && done === false ? "dropped" : (receipt ?? "waiting");
}

/** How the purchase of a token went: the token is the buyer's. */
export const lookAtSale = (chainId: ChainId, hash: string, token: { contractAddress: string; tokenId: string }, buyer: string): Promise<TxLook> =>
  lookAt(chainId, hash, async () => sameAddress((await readContract({ chainId, address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)] })) as string, buyer));

/** How a MANA approval went: the spender may take the amount. */
export const lookAtApproval = (chainId: ChainId, hash: string, buyer: string, spender: string, amount: bigint): Promise<TxLook> =>
  lookAt(chainId, hash, async () => (await readManaAllowance(chainId, buyer, spender)) >= amount);

/** How the clearing of an earlier MANA allowance went: the spender may take nothing. */
export const lookAtClearing = (chainId: ChainId, hash: string, buyer: string, spender: string): Promise<TxLook> =>
  lookAt(chainId, hash, async () => (await readManaAllowance(chainId, buyer, spender)) === 0n);
