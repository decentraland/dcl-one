// from: shop@94584a5c:app/src/lib/errors.ts
// One safe mapping from a thrown error to what the buyer reads. Raw backend or wallet text is never
// shown: every path returns curated copy or the caller's own fallback. Wallet-state failures (wrong
// network, an unauthorized wallet) are named on every screen, because "try again" is false for them.

import { AttemptError } from "../chain/attempts";
import { isShopApiError } from "../../api/client";
import { isRelayError, isWalletUnauthorizedError, isWrongNetworkError, noFundsForFee } from "../chain/wallet-network";
import { chainLabel } from "../../model/chain";
import { CURRENCY } from "./currency";
import { TOO_LARGE_TEXT } from "./relay-refusal";

type ErrLike = { code?: unknown; status?: number; message?: string; name?: string };

/** A relay refusal's own word, as both relay clients keep it (GaslessUnavailableError, MetaTransactionError). */
type Refused = { refusal?: { error?: unknown; retryAt?: unknown; quota?: unknown } };

/** The relay's window: a quota slot frees up at most a day after the transaction that took it. */
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When a limit frees up (`retryAt`, unix seconds), as the buyer reads it: "at HH:MM", "tomorrow at HH:MM", or "on
 * {date} at HH:MM" when the rounded time lands two days out (a refusal just before midnight), the minute rounded up so
 * the time shown is never too early; null when there's no usable time. The bounds are checked on the number before
 * any date is made: a time already past, or past the window, says nothing reliable.
 */
function retryWhen(retryAt: unknown, now: Date): string | null {
  if (typeof retryAt !== "number" || !Number.isSafeInteger(retryAt)) return null;
  const ms = retryAt * 1000;
  if (!(ms > now.getTime() && ms - now.getTime() <= QUOTA_WINDOW_MS + 60_000)) return null;
  const at = new Date(Math.ceil(ms / 60_000) * 60_000);
  try {
    const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(at);
    if (at.toDateString() === now.toDateString()) return `at ${time}`;
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (at.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`;
    return `on ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at)} at ${time}`;
  } catch {
    return null;
  }
}

/**
 * The relay's own limits, as the buyer reads them, each over a rolling 24 hours (nothing resets at midnight): the
 * account's fee-free quota is spent, or the relay's shared limit on fee-free operations that aren't sales (approvals,
 * ...) is, which is no limit of the account's. Each says when it frees up when the relay said so. A call over the relay's
 * gas limit says just that: waiting doesn't change it. Null for any other refusal. Never throws: it runs while a failed
 * purchase is still being wound down.
 */
export function relayLimitText(e: unknown, now: Date = new Date()): string | null {
  const refusal = e && typeof e === "object" ? (e as Refused).refusal : undefined;
  if (!refusal) return null;
  const when = retryWhen(refusal.retryAt, now);
  if (refusal.error === "rate_limited") {
    return `Too many fee-free requests. ${when ? `Try again ${when}.` : "Try again later."}`;
  }
  if (refusal.error === "quota_reached") {
    if (refusal.quota === 0) return "Fee-free transactions are currently unavailable for this account.";
    const used = typeof refusal.quota === "number" ? `all ${refusal.quota} fee-free transactions` : "all the fee-free transactions";
    // "Try again at": the relay's time estimates the next opening, which another request can take first.
    return `You've used ${used} this account gets in 24 hours. ${when ? `Try again ${when}.` : "Try again later."}`;
  }
  if (refusal.error === "relay_budget_spent") return `The shared fee-free limit for this operation has been reached. ${when ? `Try again ${when}.` : "Try again later."}`;
  return refusal.error === "relay_call_too_large" ? TOO_LARGE_TEXT : null;
}

/** A temporary throttle never opens a paid fallback, even after a definite refusal. */
export function relayThrottleText(e: unknown): string | null {
  return (e as Refused | null)?.refusal?.error === "rate_limited" ? relayLimitText(e) : null;
}

/** A rate limit gives a time for another attempt, never evidence about a previous send. */
export function relayWaitText(e: unknown): string | undefined {
  const refusal = (e as Refused | null)?.refusal;
  if (refusal?.error !== "rate_limited") return undefined;
  const when = retryWhen(refusal.retryAt, new Date());
  return `Too many fee-free requests. ${when ? `Wait until ${when.replace(/^at /, "")} before trying again.` : "Wait before trying again."}`;
}

/**
 * A refusal of a token reported as stolen, of an Estate whose parcels can't be checked now, or of an item the node's
 * operator took off sale. Each of the node's routes answers it in an envelope of its own, with the same sentence
 * (services/catalyst/shop/src/reported.rs and market/moderation.rs).
 */
export function reportedText(e: unknown): string | null {
  const err = e as (ErrLike & { body?: unknown }) | null;
  const said = [err?.message, (err?.body as { message?: unknown } | null | undefined)?.message];
  return [ERROR_COPY.reported, ERROR_COPY.reportedUnknown, ERROR_COPY.unavailable, ERROR_COPY.unavailableUnknown].find((line) => said.includes(line)) ?? null;
}

/**
 * The buyer bailed out: a wallet rejection (4001), an aborted fetch, or a reject/deny/cancel message. Never a relay's failure,
 * whose words are the relay's own (a listing "cancelled"): a decline there comes as its own type.
 */
export function isRejection(e: unknown): boolean {
  const err = (e ?? {}) as ErrLike;
  if (err.name === "GaslessUnavailableError") return false;
  return err.code === 4001 || err.code === "ACTION_REJECTED" || err.name === "AbortError" || /reject|denied|cancel/i.test(err.message ?? "");
}

/** Not enough credits (a 402 or an "insufficient" refusal): a top-up prompt, not an error screen. */
export function isInsufficient(e: unknown): boolean {
  if (isShopApiError(e) && e.status === 402) return true;
  const err = (e ?? {}) as ErrLike;
  return err.code === 402 || err.status === 402 || (err.message ?? "").toLowerCase().includes("insufficient");
}

export const ERROR_COPY = {
  rejected: "The request was cancelled.",
  otherAccount: "Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.",
  walletUnauthorized: "Your wallet did not allow this request. Unlock it, reconnect this site and try again.",
  insufficient: `You don't have enough ${CURRENCY.name} for this purchase.`,
  noFundsForFee: "You don't have enough for the network fee: POL on Polygon, ETH on Ethereum. Add some and try again.",
  soldOrRemoved: "This listing was sold or removed.",
  cantBuyOwn: "You can't buy your own listing.",
  reported: "This item was reported as stolen, so this can't be completed.",
  reportedUnknown: "This Estate's parcels can't be checked right now. Try again in a few minutes.",
  tooLowToRelay: "An item here is priced too low to pay in MANA with no network fee, so nothing was bought.",
  tooLargeToRelay: "This purchase is too large for us to cover the network fee, so nothing was bought. Try fewer items at a time.",
  unavailable: "This item is not available for purchase.",
  unavailableUnknown: "This item can't be checked right now. Try again in a few minutes.",
} as const;

export function wrongNetworkText(current: number, required: number): string {
  return `Your wallet is on ${chainLabel(current)}, but this runs on ${chainLabel(required)}. Switch networks in your wallet and try again.`;
}

/**
 * Map a thrown error to a safe string. Purchase flows pass `sale: true` to also map funds and
 * availability failures, and an in-app signer's (`inApp`) name no wallet to unlock or to switch, as there is none; anything
 * unrecognised returns `fallback`.
 */
export function friendlyError(e: unknown, fallback: string, opts: { sale?: boolean; inApp?: boolean } = {}): string {
  const refused = (e as Refused | null)?.refusal?.error;
  if (refused === "sale_price_too_low") return ERROR_COPY.tooLowToRelay;
  if (opts.sale && refused === "relay_call_too_large") return ERROR_COPY.tooLargeToRelay;
  if (e instanceof AttemptError) return e.message;
  if (isRejection(e)) return ERROR_COPY.rejected;
  const limit = relayLimitText(e);
  if (limit) return limit;
  const reported = reportedText(e);
  if (reported) return reported;
  if (isWrongNetworkError(e)) return wrongNetworkText(e.current, e.required);
  if ((e as ErrLike | null)?.name === "WalletAccountChangedError") return opts.inApp ? fallback : ERROR_COPY.otherAccount;
  if (isWalletUnauthorizedError(e)) return opts.inApp ? fallback : ERROR_COPY.walletUnauthorized;
  if (opts.sale) {
    const msg = ((e as ErrLike | null)?.message ?? "").toLowerCase();
    // A wallet's or an RPC's words for a transaction whose fee it can't pay: not about the price.
    if (!isShopApiError(e) && noFundsForFee(e)) return ERROR_COPY.noFundsForFee;
    if (!isRelayError(e) && isInsufficient(e)) return ERROR_COPY.insufficient;
    if (/not for sale|not found|no active listing|404/.test(msg) || (isShopApiError(e) && e.status === 404)) return ERROR_COPY.soldOrRemoved;
    if (msg.includes("your own listing")) return ERROR_COPY.cantBuyOwn;
  }
  return fallback;
}
