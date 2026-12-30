// What this browser saw confirmed of a token (put on sale, taken off it, given away), for the token's page: its reads
// can answer from before the change, and the page shows the change until they no longer do.

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type { OwnedToken } from "@shop/detail/api";
import type { ManaWei } from "@shop/model/money";

type Change = { owner: string; at: number } & ({ kind: "listed"; wei: ManaWei; tradeId: string } | { kind: "gone" });
type Token = { contractAddress: string; tokenId: string };

/** How long a change is shown over reads that don't have it. Past it, what they say stands. */
export const CONFIRMED_FOR_MS = 10 * 60_000;
const FIRST_READ_MS = 3_000;
const LAST_READ_MS = 30_000;

const changes = new Map<string, Change>();
/** Listings taken down here: one never goes back on sale. */
const cancelled = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

/** What a listing is known by: a signed one by its trade, an on-chain order by its own id. The server gives an order's trade as null or empty. */
export const listingId = (tradeId: string | null | undefined, orderId: string | null | undefined): string | undefined => tradeId || orderId || undefined;

const keyOf = ({ contractAddress, tokenId }: Token) => `${contractAddress.toLowerCase()}-${tokenId}`;

function notify() {
  version++;
  for (const listener of listeners) listener();
}

export function confirmListed(token: Token, owner: string, wei: ManaWei, tradeId: string): void {
  changes.set(keyOf(token), { kind: "listed", owner: owner.toLowerCase(), wei, tradeId, at: Date.now() });
  notify();
}

export function confirmGone(token: Token, owner: string): void {
  changes.set(keyOf(token), { kind: "gone", owner: owner.toLowerCase(), at: Date.now() });
  notify();
}

/** `id`: a signed listing's trade, or an on-chain order's own id. */
export function confirmCancelled(id: string): void {
  cancelled.add(id.toLowerCase());
  for (const [key, change] of changes) if (change.kind === "listed" && change.tradeId.toLowerCase() === id.toLowerCase()) changes.delete(key);
  notify();
}

/** What was confirmed of the token no longer tells how it is: another change of it was. */
export function forgetConfirmed(token: Token): void {
  if (changes.delete(keyOf(token))) notify();
}

const offSale = (row: OwnedToken): OwnedToken => ({ ...row, isOnSale: false, orderPriceWei: undefined, tradeId: undefined, legacyOrder: undefined });

/** The token as `row` tells it and what was confirmed since: `row` itself when it already has it. One given away names no owner. */
export function withConfirmed(row: OwnedToken): OwnedToken {
  const listing = listingId(row.tradeId, row.legacyOrder?.id);
  const change = changes.get(keyOf(row));
  if (change && change.owner === row.owner.toLowerCase() && Date.now() - change.at < CONFIRMED_FOR_MS) {
    if (change.kind === "gone") return { ...offSale(row), owner: "" };
    if (row.tradeId?.toLowerCase() === change.tradeId.toLowerCase()) return row;
    return { ...offSale(row), isOnSale: true, orderPriceWei: change.wei.toString(), tradeId: change.tradeId };
  }
  return listing && cancelled.has(listing.toLowerCase()) ? offSale(row) : row;
}

/**
 * The token's row with what was confirmed of it. While they differ the token is read again, more and more apart, and
 * `onAgreed` gets the first answer that has the change: from there on, what the reads say stands.
 */
export function useConfirmed(row: OwnedToken | null, read: () => Promise<OwnedToken | null>, onAgreed: (row: OwnedToken) => void): { row: OwnedToken | null; changed: boolean } {
  const seen = useSyncExternalStore(subscribe, () => version, () => version);
  // `seen`: what was confirmed is read outside React.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shown = useMemo(() => (row ? withConfirmed(row) : null), [row, seen]);
  const changed = shown !== row;
  const calls = useRef({ row, read, onAgreed });
  calls.current = { row, read, onAgreed };
  useEffect(() => {
    if (row && !changed) forgetConfirmed(row);
  }, [row, changed]);
  useEffect(() => {
    if (!changed) return;
    const until = Date.now() + CONFIRMED_FOR_MS;
    let wait = FIRST_READ_MS;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const later = () => {
      timer = setTimeout(async () => {
        const next = await calls.current.read().catch(() => null);
        if (!live) return;
        if (next && withConfirmed(next) === next) {
          forgetConfirmed(next);
          return calls.current.onAgreed(next);
        }
        // Nothing was read that has it in all that time: what the reads say stands, but for a listing taken down here, off sale
        // for good.
        if (Date.now() >= until) return calls.current.row && forgetConfirmed(calls.current.row);
        wait = Math.min(wait * 2, LAST_READ_MS);
        later();
      }, wait);
    };
    later();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [changed, seen]);
  return { row: shown, changed };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function resetConfirmedForTests(): void {
  changes.clear();
  cancelled.clear();
  notify();
}
