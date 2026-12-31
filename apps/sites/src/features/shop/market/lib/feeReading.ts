// The rules of a reading of a network fee against what the wallet holds for it, on Ethereum (WalletFee.tsx) and on Polygon
// (callFee.ts): how long it stands, when it is read again, and what an unanswered one leaves of the last.
import type { ShopEthereumFunds } from "@dcl/one-ui";

/** How long a reading stands, and how often the fee and the ETH are read again while the ETH falls short. */
export const WALLET_FEE_RECHECK_MS = 15_000;

/** How long Buy waits for the fee and the ETH: a node that hasn't answered by then counts as unread, and Buy works as before. */
export const WALLET_FEE_DEADLINE_MS = 8_000;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const isShort = (eth: ShopEthereumFunds["eth"] | undefined): boolean => !!eth && eth.balance !== null && eth.balance < eth.likelyFee;

/** A reading that can't tell the ETH: no fee, or no balance. */
export const untold = (eth: ShopEthereumFunds["eth"]): boolean => eth === null || eth.balance === null;

/** When the fee and the ETH are read again by themselves: while the ETH falls short, so Buy comes back once more arrives. */
export const walletFeeRecheck = (eth: ShopEthereumFunds["eth"] | undefined): number | false => (isShort(eth) ? WALLET_FEE_RECHECK_MS : false);

/**
 * What a reading stands as, given the one it replaces and, when that one was short, the account's ETH read alone (`held`).
 * A reading again that can't tell the ETH sets what it could read against what the last one knew: the fee it read, or
 * else the last one's, against the ETH read alone, or else the last balance. So a node that didn't answer keeps Buy off,
 * and ETH that arrives lets it go even while the fee can't be told (the listing gone, say), which the purchase then finds
 * out. An account that now has code is told nothing, as on a first reading; and only a first reading that can't tell
 * leaves Buy as it was.
 */
export function keptReading(read: ShopEthereumFunds["eth"], known: ShopEthereumFunds["eth"] | undefined, held: bigint | null | "not-its-own" = null): ShopEthereumFunds["eth"] {
  if (!untold(read) || !isShort(known)) return read;
  if (held === "not-its-own") return null;
  const fee = read ?? known!;
  return { likelyFee: fee.likelyFee, maxFee: fee.maxFee, balance: held ?? known!.balance };
}
