// The claims and removals sent from this page that may still go through, by rental: leaving "Manage" and coming back keeps
// them, so none is sent twice. Only this page's memory: a reload forgets them, for one cancelled in the wallet to be sent again.
import type { RentalTxKind } from "./RentalTxModal";
import type { RentalListing } from "@shop/land/rentalTerms";

export type SentRental = { kind: RentalTxKind; rental: RentalListing; txHash: string };

export const sentRentals = new Map<string, SentRental>();
