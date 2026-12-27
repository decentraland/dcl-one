// A MANA allowance on Ethereum can't go from one amount to another: MANA's `approve` there reverts unless the allowance or
// the new amount is zero (zeppelin-solidity 1.2.0's StandardToken). One that is set but short is cleared first, with a
// transaction of its own, and only then approved. Polygon's MANA takes the new amount as it is.
import { reportedText } from "../../checkout/lib/errors";
import { isPolygon, type ChainId } from "../../model/chain";

/** Whether an allowance that falls short has to be cleared before another amount is approved. */
export const clearsFirst = (chainId: number, allowance: bigint): boolean => allowance > 0n && !isPolygon(chainId as ChainId);

/**
 * Whether an approval that was sent, or a clearing, took effect, by what is allowed now: the wallet may have sent it again
 * with another fee, and then its first hash never gets a receipt. On Ethereum an approval goes out once nothing is
 * allowed, so anything allowed since is its doing. On Polygon it takes the place of another amount, and the allowance doesn't tell.
 */
export const tookEffect = (chainId: number, clears: boolean, allowance: bigint): boolean => (clears ? allowance === 0n : allowance > 0n && !isPolygon(chainId as ChainId));

/**
 * The allowance couldn't be read, or no node answering it had the newest approval this page saw confirmed: nothing is asked.
 * `earlier`: this page already sent an approval or a clearing for that spender, so only the rest went unsent. It keeps
 * `Error`'s name, which is how a failure report names it.
 */
export class AuthorizationUnreadError extends Error {
  constructor(earlier: boolean) {
    super(`We couldn't read your MANA authorization${earlier ? ", so nothing else was sent" : ". Nothing was sent"}. Try again in a moment.`);
  }
}

/** What a wallet is asked first, while that step is asked for and confirms. */
export const CLEARING_FIRST = "First, clear your earlier MANA authorization in your wallet, and wait for it to confirm…";

/**
 * The earlier allowance was cleared and the new one didn't follow: the wallet declined it, it reverted, or what it was for
 * ended meanwhile. The spender can take nothing until the owner approves again, which takes one step from here.
 */
export class AllowanceClearedError extends Error {
  override name = "AllowanceClearedError";
  /** `offers`: the spender is the one that settles the account's open offers, which need the allowance. */
  constructor(cause: unknown, offers = false) {
    // Said here, so that every screen that shows it says why.
    const reported = reportedText(cause);
    super(
      `Your earlier MANA authorization was cleared, and the new one didn't go through. Nothing else was sent.${reported ? ` ${reported}` : ""}${offers ? " If you have open offers on Ethereum, they can't be accepted until you authorize MANA again." : ""}`,
      { cause },
    );
  }
}
