// What this page sent for offers, until the node's lists say so too: they learn it from the chain a little later, and list
// the offers as open meanwhile. Only for as long as the page lives: after a reload the chain answers for itself.
// - Cancelled: the chain said that the offer can't be accepted any more. By `offerKey`.
// - Cancel locked: a cancellation of the offer is being sent, or went out, or may have, and how it ended isn't known. By
//   `offerKey`. It is never sent again from this page meanwhile: a second one would pay a second fee for nothing.
// - Accept locked: an acceptance of an offer on a token is being sent, or went out, or may have. By `tokenKey`. No offer on
//   that token is accepted again from this page: a second acceptance reverts once the first lands, and costs its fee.
// A write takes its lock when it is confirmed (`reserveOfferAccept`, `reserveOfferCancel`), before anything is asked of the
// wallet, and keeps it when its dialog closes. It ends in one of two ways: `sent`, which keeps the lock for the page's life,
// or `release`, when nothing went out.
import { useSyncExternalStore } from "react";

type Offers = { cancelled: ReadonlySet<string>; cancelLocked: ReadonlySet<string>; acceptLocked: ReadonlySet<string>; /** The offer each token is being accepted for, by `tokenKey`, when its lock names it. */ accepting: ReadonlyMap<string, string> };
type Lane = "accept" | "cancel";

const EMPTY: Offers = { cancelled: new Set(), cancelLocked: new Set(), acceptLocked: new Set(), accepting: new Map() };
let offers: Offers = EMPTY;
const listeners = new Set<() => void>();
/** Writes that went out, or may have. */
const sent: Record<Lane, Set<string>> = { accept: new Set(), cancel: new Set() };
/** An acceptance as this browser's records keep it: its `purchase` key, and `since` when, as one that failed before may have the same key. */
export type AcceptanceSend = { purchase: string; since: number };
/** Writes being sent now, each by the attempt that holds it, with the offer and the send it is for when it said so. */
const held: Record<Lane, Map<string, { hold: OfferReservation; offer?: string; send?: AcceptanceSend }>> = { accept: new Map(), cancel: new Map() };

function publish(next: Offers): void {
  offers = next;
  for (const listener of listeners) listener();
}

function publishLocks(): void {
  const locked = (lane: Lane) => new Set([...sent[lane], ...held[lane].keys()]);
  const accepting = new Map([...held.accept].flatMap(([key, { offer }]) => (offer === undefined ? [] : [[key, offer] as const])));
  publish({ ...offers, acceptLocked: locked("accept"), cancelLocked: locked("cancel"), accepting });
}

/** A write's lock: `sent` keeps it for the page's life; `release` ends it, and only while this attempt holds it. */
export type OfferReservation = { sent(): void; release(): void };

function reserve(lane: Lane, key: string, offer?: string, send?: AcceptanceSend): OfferReservation | null {
  if (sent[lane].has(key) || held[lane].has(key)) return null;
  const drop = () => held[lane].get(key)?.hold === hold && held[lane].delete(key);
  const hold: OfferReservation = {
    sent: () => {
      const dropped = drop();
      if (!dropped && sent[lane].has(key)) return;
      sent[lane].add(key);
      publishLocks();
    },
    release: () => {
      if (drop()) publishLocks();
    },
  };
  held[lane].set(key, { hold, offer, send });
  publishLocks();
  return hold;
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
  if (offers.cancelled.has(key)) return;
  publish({ ...offers, cancelled: new Set(offers.cancelled).add(key) });
}

/**
 * Locks the acceptance of an offer on the token of `key` (its `tokenKey`); null when one is being sent, or went out, or may
 * have. `offer` (its `offerKey`): whose it is, when its dialog can be opened again to see how it ends. `purchase`: the key its
 * records are kept under, which say how it ended when that dialog can't be opened any more.
 */
export function reserveOfferAccept(key: string, by?: { offer: string; purchase?: string }): OfferReservation | null {
  return reserve("accept", key, by?.offer, by?.purchase === undefined ? undefined : { purchase: by.purchase, since: Date.now() });
}

/** The lock on the token of `key` with the send it is for; null when it holds none, or didn't say. */
export function heldAcceptance(key: string): { hold: OfferReservation; send: AcceptanceSend } | null {
  const now = held.accept.get(key);
  return now?.send ? { hold: now.hold, send: now.send } : null;
}

/** The lock `offer`'s own acceptance still holds on the token of `key`, for its dialog opened again; null when it holds none. */
export function heldOfferAccept(key: string, offer: string): OfferReservation | null {
  const now = held.accept.get(key);
  return now?.offer === offer ? now.hold : null;
}

/** Locks the cancellation of the offer of `key` (its `offerKey`); null when one is being sent, or went out, or may have. */
export function reserveOfferCancel(key: string): OfferReservation | null {
  return reserve("cancel", key);
}

/** Whether the chain said that the offer of `key` (its `offerKey`) can't be accepted any more. */
export function isOfferCancelled(key: string | undefined): boolean {
  return key !== undefined && offers.cancelled.has(key);
}

/** Whether a cancellation of the offer of `key` (its `offerKey`) is being sent from this page, or went out, or may have. */
export function isOfferCancelLocked(key: string): boolean {
  return offers.cancelLocked.has(key);
}

/** Whether an acceptance of an offer on the token of `key` (its `tokenKey`) is being sent from this page, or went out, or may have. */
export function isOfferAcceptLocked(key: string): boolean {
  return offers.acceptLocked.has(key);
}

export function resetCancelledOffersForTests(): void {
  for (const lane of ["accept", "cancel"] as const) {
    sent[lane].clear();
    held[lane].clear();
  }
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

/** The offers whose cancellation is being sent, or went out, or may have, and isn't known to have ended. */
export function useCancelLockedOffers(): ReadonlySet<string> {
  return useOffers().cancelLocked;
}

/** Whether an acceptance of an offer on the token of `key` (its `tokenKey`) is being sent from this page, or went out, or may have. */
export function useOfferAcceptLocked(key: string): boolean {
  return useOffers().acceptLocked.has(key);
}

/** The offer (its `offerKey`) whose acceptance holds the token of `key`, when its dialog can be opened again; null otherwise. */
export function useAcceptingOffer(key: string): string | null {
  return useOffers().accepting.get(key) ?? null;
}
