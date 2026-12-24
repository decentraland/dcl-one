// The claims and removals sent from this page that may still go through, by rental: leaving "Manage" and coming back keeps
// them, so none is sent twice. Only this page's memory: a reload forgets them, for one cancelled in the wallet to be sent again.
import { useSyncExternalStore } from "react";
import type { RentalTxKind } from "./RentalTxModal";
import type { RentalListing } from "@shop/land/rentalTerms";

/** `from`: the dialog that sent it. Another one open for the same rental would send it again. */
export type SentRental = { kind: RentalTxKind; rental: RentalListing; txHash: string; from: object };

const sent = new Map<string, SentRental>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function keepSentRental(entry: SentRental): void {
  sent.set(entry.rental.id, entry);
  changed();
}

/** Lets `txHash` go, and only it: another one may have been sent for the rental since. */
export function dropSentRental(rentalId: string, txHash: string): void {
  if (sent.get(rentalId)?.txHash !== txHash) return;
  sent.delete(rentalId);
  changed();
}

/** What was sent for a rental, also when the wallet sends it after the page that asked for it was left. */
export function useSentRental(rentalId: string | undefined): SentRental | undefined {
  const read = () => (rentalId === undefined ? undefined : sent.get(rentalId));
  return useSyncExternalStore(subscribe, read, () => undefined);
}

export function resetSentRentalsForTests(): void {
  sent.clear();
  changed();
}
