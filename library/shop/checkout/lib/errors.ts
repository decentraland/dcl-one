// from: shop@94584a5c:app/src/lib/errors.ts
// One safe mapping from a thrown error to what the buyer reads. Raw backend or wallet text is never
// shown: every path returns curated copy or the caller's own fallback. Wallet-state failures (wrong
// network, an unauthorized wallet) are named on every screen, because "try again" is false for them.

import { isShopApiError } from "../../api/client";
import { isWalletUnauthorizedError, isWrongNetworkError } from "../chain/wallet-network";
import { chainLabel } from "../../model/chain";
import { CURRENCY } from "./currency";

type ErrLike = { code?: unknown; status?: number; message?: string; name?: string };

type Refused = { refusal?: { error?: unknown; retryAt?: unknown; quota?: unknown } };

/** The relay's window: a quota slot frees up at most a day after the transaction that took it. */
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When a limit frees up (`retryAt`, unix seconds), as the buyer reads it: "at HH:MM", "tomorrow at HH:MM" or "on {date} at HH:MM", rounded up
 * to the minute. Null when the time is unusable: checked on the number before any date is made.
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
 * The relay's limits as the buyer reads them, each over a rolling 24 hours: the account's fee-free quota, or the relay's shared limit on
 * non-sale operations. Null for any other refusal. Never throws, since it runs while a failed purchase is wound down.
 */
export function relayLimitText(e: unknown, now: Date = new Date()): string | null {
  const refusal = e && typeof e === "object" ? (e as Refused).refusal : undefined;
  if (!refusal) return null;
  const when = retryWhen(refusal.retryAt, now);
  if (refusal.error === "quota_reached") {
    if (refusal.quota === 0) return "Fee-free transactions are currently unavailable for this account.";
    const used = typeof refusal.quota === "number" ? `all ${refusal.quota} fee-free transactions` : "all the fee-free transactions";
    // "Try again at": the relay's time estimates the next opening, which another request can take first.
    return `You've used ${used} this account gets in 24 hours. ${when ? `Try again ${when}.` : "Try again later."}`;
  }
  if (refusal.error === "relay_budget_spent") return `The shared fee-free limit for this operation has been reached. ${when ? `Try again ${when}.` : "Try again later."}`;
  return null;
}

export function isRejection(e: unknown): boolean {
  const err = (e ?? {}) as ErrLike;
  return err.code === 4001 || err.code === "ACTION_REJECTED" || err.name === "AbortError" || /reject|denied|cancel/i.test(err.message ?? "");
}

export function isInsufficient(e: unknown): boolean {
  if (isShopApiError(e) && e.status === 402) return true;
  const err = (e ?? {}) as ErrLike;
  return err.code === 402 || err.status === 402 || (err.message ?? "").toLowerCase().includes("insufficient");
}

export const ERROR_COPY = {
  rejected: "You cancelled the request in your wallet.",
  walletUnauthorized: "Your wallet did not allow this request. Unlock it, reconnect this site and try again.",
  insufficient: `You don't have enough ${CURRENCY.name} for this purchase.`,
  soldOrRemoved: "This listing was sold or removed.",
  cantBuyOwn: "You can't buy your own listing.",
} as const;

export function wrongNetworkText(current: number, required: number): string {
  return `Your wallet is on ${chainLabel(current)}, but this runs on ${chainLabel(required)}. Switch networks in your wallet and try again.`;
}

/**
 * Maps a thrown error to a safe string. Purchase flows pass `sale: true` to also map funds and availability failures.
 */
export function friendlyError(e: unknown, fallback: string, opts: { sale?: boolean } = {}): string {
  if (isRejection(e)) return ERROR_COPY.rejected;
  const limit = relayLimitText(e);
  if (limit) return limit;
  if (isWrongNetworkError(e)) return wrongNetworkText(e.current, e.required);
  if (isWalletUnauthorizedError(e)) return ERROR_COPY.walletUnauthorized;
  if (opts.sale) {
    if (isInsufficient(e)) return ERROR_COPY.insufficient;
    const msg = ((e as ErrLike | null)?.message ?? "").toLowerCase();
    if (/not for sale|not found|no active listing|404/.test(msg) || (isShopApiError(e) && e.status === 404)) return ERROR_COPY.soldOrRemoved;
    if (msg.includes("your own listing")) return ERROR_COPY.cantBuyOwn;
  }
  return fallback;
}
