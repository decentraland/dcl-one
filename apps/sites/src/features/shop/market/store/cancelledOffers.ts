// The offers this page saw cancelled on the chain, until the node's list says so too: it learns it from the chain a little
// later, and lists them as open meanwhile. By trade, and only for as long as the page lives: after a reload, cancelling one
// again answers from the chain that it already is.
import { useSyncExternalStore } from "react";

let cancelled: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function markOfferCancelled(tradeId: string): void {
  if (cancelled.has(tradeId)) return;
  cancelled = new Set(cancelled).add(tradeId);
  for (const listener of listeners) listener();
}

/**
 * The key an offer is marked by: its trade, or a classic bid's id on the chain. A classic bid's row id is the same for every
 * bid one bidder places on one token, so a bid placed after a cancelled one would read as cancelled too.
 */
export function offerKey(bid: { tradeId?: string; id: string; chainId: number; blockchainId?: string }): string {
  return bid.tradeId || `${bid.chainId}:${bid.blockchainId ?? bid.id}`;
}

/** Whether the chain said that the offer of `tradeId` can't be accepted any more. */
export function isOfferCancelled(tradeId: string | undefined): boolean {
  return tradeId !== undefined && cancelled.has(tradeId);
}

export function resetCancelledOffersForTests(): void {
  cancelled = new Set();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => cancelled;

/** The trades known to be cancelled, whatever the node's list still says of them. */
export function useCancelledOffers(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
