// The offer an email account's dialog is about to accept, prepared before its button can be pressed: its in-app wallet asks
// nobody, so what the account confirms is that one signed offer.

import { useCallback, useEffect, useRef, useState } from "react";

import type { Bid } from "@shop/market/lib/api";
import { signedInAs } from "@/data/lib/auth/typed-data";

import { OfferChangedError, OfferClosedError, OfferConditionsError, OfferUnsupportedError, prepareOfferAccept, sameSignedOffer, type PreparedOffer } from "../purchase/bids";

/**
 * `off`: nothing to prepare. `ready`: the offer, and the sign-in it was read under. `unread`: the read failed, or the offer
 * starts in a moment. `refused`: it can't be accepted, for `error`'s reason.
 */
export type PreparedAccept =
  | { kind: "off" }
  | { kind: "reading" }
  | { kind: "ready"; offer: PreparedOffer; signedIn: () => boolean }
  | { kind: "unread" }
  | { kind: "refused"; error: Error };

const refuses = (error: unknown): error is Error =>
  error instanceof OfferChangedError || error instanceof OfferClosedError || error instanceof OfferConditionsError || error instanceof OfferUnsupportedError;

/**
 * Prepares `bid` for `account` while `on`, again whenever `again` is called. The sign-in is taken before the read: a read
 * answered under another one, even of the same account, is read again under it. The first one prepared is the one the
 * dialog reviews: another signature under the same id later is an offer that changed.
 */
export function usePreparedOffer(on: boolean, bid: Bid, account: string | null | undefined): { prepared: PreparedAccept; again: () => void } {
  const [prepared, setPrepared] = useState<PreparedAccept>(on ? { kind: "reading" } : { kind: "off" });
  const [reads, setReads] = useState(0);
  const again = useCallback(() => setReads((n) => n + 1), []);
  const first = useRef<PreparedOffer | null>(null);
  // The offer the dialog opened with, which a list read again never replaces.
  const [opened] = useState(bid);
  useEffect(() => {
    if (!on || !account) {
      setPrepared({ kind: "off" });
      return;
    }
    let current = true;
    const signedIn = signedInAs(account);
    setPrepared({ kind: "reading" });
    prepareOfferAccept(opened, account).then(
      (offer) => {
        if (!current) return;
        if (!signedIn()) return again();
        first.current ??= offer;
        if (!sameSignedOffer(first.current, offer)) return setPrepared({ kind: "refused", error: new OfferChangedError() });
        setPrepared({ kind: "ready", offer: first.current, signedIn });
      },
      (error: unknown) => {
        if (!current) return;
        if (!signedIn()) again();
        else setPrepared(refuses(error) ? { kind: "refused", error } : { kind: "unread" });
      },
    );
    return () => {
      current = false;
    };
  }, [on, account, opened, reads, again]);
  return { prepared, again };
}
