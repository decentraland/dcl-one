// The listing an email account's dialog is about to replace or take down, prepared before its button can be pressed.

import { useCallback, useEffect, useRef, useState } from "react";

import { signedInAs } from "@/data/lib/auth/typed-data";

import type { SellerOrder } from "../../market/purchase/ownListing";
import { ListingNotShownError, prepareListing, sameSignedListing, type ListedToken, type ListingTerms, type PreparedListing } from "./emailResale";

/**
 * `off`: nothing to prepare. `ready`: the listing, and the sign-in it was read under. `unread`: the read failed. `changed`:
 * it isn't the row's, or isn't the one this dialog prepared first.
 */
export type Prepared = { kind: "off" } | { kind: "reading" } | { kind: "ready"; listing: PreparedListing; signedIn: () => boolean } | { kind: "unread" } | { kind: "changed" };

/**
 * Prepares `order`, `account`'s listing of `token` (null: nothing to prepare), again whenever the row's terms change or
 * `again` is called. The sign-in is taken before the read: a read answered under another one, even of the same account, is
 * read again under it, and a late answer for an earlier row is dropped. The first one prepared for a listing is the one the
 * dialog reviews: another signature under the same id later is a listing that changed, which a new dialog reviews.
 */
export function usePreparedListing(order: SellerOrder | null, token: ListedToken, account: string | null | undefined, { usdPegged = false }: ListingTerms = {}): { prepared: Prepared; again: () => void } {
  const [prepared, setPrepared] = useState<Prepared>({ kind: "off" });
  const [reads, setReads] = useState(0);
  const first = useRef(new Map<string, PreparedListing>());
  const again = useCallback(() => setReads((n) => n + 1), []);
  const on = order !== null && !!account;
  const latest = useRef({ order, token });
  latest.current = { order, token };
  // The row's terms, not its object: a list read again with the same listing keeps what was prepared.
  const terms = order && [order.tradeId, order.marketplaceAddress, order.price, order.expiresAt, order.owner, order.contractAddress, order.tokenId, order.chainId].join(":");
  useEffect(() => {
    const row = latest.current.order;
    if (!on || !row || !account) {
      setPrepared({ kind: "off" });
      return;
    }
    let current = true;
    const abort = new AbortController();
    const signedIn = signedInAs(account);
    setPrepared({ kind: "reading" });
    prepareListing(row, latest.current.token, account, abort.signal, { usdPegged }).then(
      (listing) => {
        if (!current) return;
        if (!signedIn()) return again();
        const before = first.current.get(listing.id);
        if (before && !sameSignedListing(before, listing)) return setPrepared({ kind: "changed" });
        first.current.set(listing.id, before ?? listing);
        setPrepared({ kind: "ready", listing: before ?? listing, signedIn });
      },
      (error: unknown) => {
        if (!current) return;
        if (!signedIn()) again();
        else setPrepared({ kind: error instanceof ListingNotShownError ? "changed" : "unread" });
      },
    );
    return () => {
      current = false;
      abort.abort();
    };
  }, [on, account, terms, usdPegged, reads, again]);
  return { prepared, again };
}
