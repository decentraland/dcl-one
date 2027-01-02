// Whether a wallet may pay for a call itself once the relay turned it down, and what the buyer reads of why.

import type { Exit } from "../chain/attempts";

export type RelayTurnedDown = {
  /** The relay's word that it sent nothing. Any other answer, or none, may have sent the call. */
  notSent: boolean;
  /** The relay's code of the refusal, and its detail. */
  code?: string;
  reason?: string;
};

/** The call the relay turned down: what the wallet sends instead, once its owner chooses to pay for it. `signIn`: the one that asked for it.
 * `revision`: its thing's as it was refused (`@shop/checkout/chain/attempts`): once it moves, paying for it isn't offered any more. `exit`: the retry that paying for it is, over earlier ones. */
export type RefusedCall = { chainId: number; from: string; to: string; data: `0x${string}`; signIn?: number; revision?: string | null; exit?: Exit };

/** Why the relay didn't take a call that the wallet may send instead. */
export type PayInstead = "high-fees" | "too-low" | "too-large" | "unavailable";

/**
 * Null when paying for it is never offered: the relay may have sent it, it only asked to wait, or it says the call itself
 * would fail, which would lose the fee.
 */
export function payInstead({ notSent, code, reason }: RelayTurnedDown): PayInstead | null {
  if (!notSent || code === "rate_limited") return null;
  if (code === "invalid_transaction" && reason !== "stale_meta_transaction_nonce") return null;
  if (code === "high_congestion") return "high-fees";
  if (code === "relay_call_too_large") return "too-large";
  return code === "sale_price_too_low" ? "too-low" : "unavailable";
}

export const HIGH_FEES_TEXT = "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent.";
export const TOO_LOW_TEXT = "This is priced too low for us to cover the network fee.";
export const TOO_LARGE_TEXT = "This is too large for us to cover the network fee.";
