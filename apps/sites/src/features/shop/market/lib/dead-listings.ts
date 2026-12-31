// from: shop@2d3bf62:app/src/lib/dead-listings.ts

import type { QueryClient } from "@tanstack/react-query";

import { confirmCancelled } from "./confirmed-sales";

const KEY = ["cancelled-listings"];

/** `id`: a signed listing's trade, or an on-chain order's own id. */
export function markListingCancelled(qc: QueryClient, id: string): void {
  if (!id) return;
  confirmCancelled(id);
  qc.setQueryData<string[]>(KEY, (prev) => (prev?.includes(id) ? prev : [...(prev ?? []), id]));
}

export function liveTradeId(qc: QueryClient, tradeId?: string | null): string | undefined {
  if (!tradeId) return undefined;
  return qc.getQueryData<string[]>(KEY)?.includes(tradeId) ? undefined : tradeId;
}

/** Whether the page saw this listing cancelled, however its id is written. */
export function listingCancelled(qc: QueryClient, id: string): boolean {
  return !!qc.getQueryData<string[]>(KEY)?.some((cancelled) => cancelled.toLowerCase() === id.toLowerCase());
}
