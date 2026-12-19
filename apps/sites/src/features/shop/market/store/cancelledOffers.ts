// What this page sent for offers, until the node's lists say so too: they learn it from the chain a little later, and list
// the offers as open meanwhile. Only for as long as the page lives: after a reload the chain answers for itself.
// - Cancelled: the chain said that the offer can't be accepted any more. By `offerKey`.
// - Cancel sent: a cancellation went out, or may have, and how it ended isn't known yet. By `offerKey`. It is never sent
//   again from this page: a second one would pay a second fee for nothing.
// - Accept sent: an acceptance of an offer on a token went out, or may have. By `tokenKey`. No offer on that token is
//   accepted again from this page: a second acceptance reverts once the first lands, and costs its fee.
import { useSyncExternalStore } from "react";

type Offers = { cancelled: ReadonlySet<string>; cancelSent: ReadonlySet<string>; acceptSent: ReadonlySet<string> };

const EMPTY: Offers = { cancelled: new Set(), cancelSent: new Set(), acceptSent: new Set() };
let offers: Offers = EMPTY;
const listeners = new Set<() => void>();

function add(kind: keyof Offers, key: string): void {
  if (offers[kind].has(key)) return;
  offers = { ...offers, [kind]: new Set(offers[kind]).add(key) };
  for (const listener of listeners) listener();
}

/**
 * The key an offer is marked by: its trade, or a classic bid's id on the chain. A classic bid's row id is the same for every
 * bid one bidder places on one token, so a bid placed after a cancelled one would read as cancelled too.
 */
export function offerKey(bid: { tradeId?: string; id: string; chainId: number; blockchainId?: string }): string {
  return bid.tradeId || `${bid.chainId}:${bid.blockchainId ?? bid.id}`;
}

/** The key a token is marked by: its chain, contract and id. */
export function tokenKey(token: { chainId: number; contractAddress: string; tokenId: string }): string {
  return `${token.chainId}:${token.contractAddress.toLowerCase()}:${token.tokenId}`;
}

export function markOfferCancelled(key: string): void {
  add("cancelled", key);
}

/** A cancellation of the offer of `key` (its `offerKey`) went out, or may have, and isn't known to have ended. */
export function markOfferCancelSent(key: string): void {
  add("cancelSent", key);
}

/** An acceptance of an offer on the token of `key` (its `tokenKey`) went out, or may have. */
export function markOfferAcceptSent(key: string): void {
  add("acceptSent", key);
}

/** Whether the chain said that the offer of `key` (its `offerKey`) can't be accepted any more. */
export function isOfferCancelled(key: string | undefined): boolean {
  return key !== undefined && offers.cancelled.has(key);
}

/** Whether a cancellation of the offer of `key` (its `offerKey`) went out from this page, or may have. */
export function isOfferCancelSent(key: string): boolean {
  return offers.cancelSent.has(key);
}

/** Whether an acceptance of an offer on the token of `key` (its `tokenKey`) went out from this page, or may have. */
export function isOfferAcceptSent(key: string): boolean {
  return offers.acceptSent.has(key);
}

export function resetCancelledOffersForTests(): void {
  offers = EMPTY;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => offers;

function useOffers(): Offers {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The offers known to be cancelled, whatever the node's list still says of them. */
export function useCancelledOffers(): ReadonlySet<string> {
  return useOffers().cancelled;
}

/** The offers whose cancellation went out, or may have, and isn't known to have ended. */
export function useCancelSentOffers(): ReadonlySet<string> {
  return useOffers().cancelSent;
}

/** Whether an acceptance of an offer on the token of `key` (its `tokenKey`) went out from this page, or may have. */
export function useOfferAcceptSent(key: string): boolean {
  return useOffers().acceptSent.has(key);
}
