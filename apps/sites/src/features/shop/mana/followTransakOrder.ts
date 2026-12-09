// Following one Transak order to its end with the node's signed read: the Buy MANA dialog follows the order it opened,
// and the pending notice follows it after the dialog closed. Both read the same way, end on the same outcomes and stop
// at the same time, so the loop and its rules live here once.

import type { ShopBuyManaOutcome } from "@dcl/one-ui";
import { isShopApiError } from "@shop/api/client";
import { fetchTransakOrder, type TransakOrderStatus } from "@shop/checkout/lib/api";
import { isTransakAwaitingPayment, transakOrderReadRetry, transakOutcome } from "@shop/checkout/lib/transak";

import { sitesShopClient } from "@/data/lib/auth/shop-client";

/** What the widget's message said when it named the order: a failure or a cancellation, or null (success, a close). */
export type TransakFollowHint = "failed" | "cancelled" | null;

/** What the node's signed order reads have said so far: a dialog shows only this. */
export type TransakOrderRead = Pick<TransakOrderStatus, "cryptoAmount" | "network" | "transactionHash">;

/** A later read's known fields over the earlier ones; a field it omits is kept. */
export function mergeRead(known: TransakOrderRead, next: TransakOrderStatus): TransakOrderRead {
  return {
    cryptoAmount: next.cryptoAmount ?? known.cryptoAmount,
    network: next.network ?? known.network,
    transactionHash: next.transactionHash ?? known.transactionHash,
  };
}

/**
 * The outcome one node read means. The widget said the payment failed or was cancelled, and the node's order still
 * awaits a payment: nothing was paid, so the order ends as the widget said, with another try. Any other status is read
 * as usual: a failure message with a PROCESSING read may still deliver.
 */
export function followOutcome(status: string | null | undefined, hint: TransakFollowHint): ShopBuyManaOutcome {
  const outcome = transakOutcome(status);
  return outcome === "pending" && hint && isTransakAwaitingPayment(status) ? hint : outcome;
}

/**
 * One order's failed reads in a row, and when the backoff lets the next read go out. A caller that stops and starts
 * the same order's follow (the notice, while the tab is hidden) keeps it, so a restart neither forgets the failures nor
 * reads before their retry.
 */
export type FollowBackoff = { failures: number; retryAt: number };

export type FollowTransakOrderOptions = {
  orderId: string;
  /** When the follow gives up (epoch ms). The first read is made even past it; no read is scheduled past it. */
  until: number;
  /** The wait between two reads that answered. */
  pollMs: number;
  /** The widget's hint for this order, read at each answer. */
  hint: () => TransakFollowHint;
  /** Each read that answered, with what it means. The follow ends after a read whose outcome isn't `pending`. */
  onRead: (order: TransakOrderStatus, outcome: ShopBuyManaOutcome) => void;
  /** The follow stopped without an end: the node refused the read for good, or `until` came. */
  onStop: (why: "refused" | "window") => void;
  /** The signed order read (tests replace it). */
  read?: (orderId: string) => Promise<TransakOrderStatus>;
  /** Carried across restarts of this order's follow; a fresh one when omitted. */
  backoff?: FollowBackoff;
};

/**
 * Reads the order now, then again every `pollMs` until it ends, the node refuses to read it, or `until` passes. A read
 * that fails is tried again after a backoff (`transakOrderReadRetry`); a restart within a `backoff` it carries reads
 * first at that backoff's retry, not now. Returns the function that stops it; after a stop no callback runs.
 */
export function followTransakOrder({
  orderId,
  until,
  pollMs,
  hint,
  onRead,
  onStop,
  read = (id) => fetchTransakOrder(id, sitesShopClient()),
  backoff = { failures: 0, retryAt: 0 },
}: FollowTransakOrderOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = async () => {
    let delay = pollMs;
    try {
      const order = await read(orderId);
      if (stopped) return;
      backoff.failures = 0;
      backoff.retryAt = 0;
      const outcome = followOutcome(order.status, hint());
      onRead(order, outcome);
      if (outcome !== "pending") return;
    } catch (error) {
      if (stopped) return;
      backoff.failures += 1;
      const retry = transakOrderReadRetry(isShopApiError(error) ? error.status : null, backoff.failures, pollMs);
      if (retry.kind === "stop") {
        onStop("refused");
        return;
      }
      delay = retry.delayMs;
      backoff.retryAt = Date.now() + delay;
    }
    if (stopped) return;
    if (Date.now() + delay > until) {
      onStop("window");
      return;
    }
    timer = setTimeout(() => void next(), delay);
  };
  const wait = backoff.retryAt - Date.now();
  if (wait > 0) timer = setTimeout(() => void next(), wait);
  else void next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
