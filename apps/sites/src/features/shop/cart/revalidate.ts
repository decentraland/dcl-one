// from: shop@94584a5c:app/src/lib/cart-availability.ts, app/src/hooks/useCartAvailability.ts
// Live price/stock review before confirmation. Upstream judged availability from the live trade and
// stayed optimistic on errors; here every line is re-quoted by the server (the PurchaseOffer is the
// one authority for price, stock and payment eligibility) and compared with the offer the buyer was
// shown. Confirmation is allowed only when the review is `current`: a changed price, a sold or
// withdrawn listing, a method the rule no longer offers or a quote outage must be seen and accepted.
// A failed review blocks confirmation instead of assuming the old answer still holds.

import { diffOffers, revalidateCart, revalidationIdentity, seenRecently, type LineChange, type OfferFetcher, type RevalidationResult, type RevalidationStatus } from "@shop/cart/revalidate";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { CartLine, PurchaseOffer } from "@shop/model/purchase";
import type { Session } from "@shop/model/settlement";

export type CartRevalidation = {
  status: RevalidationStatus;
  seenRecently: boolean;
  offers: Record<string, PurchaseOffer | null>;
  changes: LineChange[];
  error: unknown;
  pricedFor: string | null;
  revalidate(): void;
  accept(): void;
  canConfirm: boolean;
};

export function useCartRevalidation(
  lines: CartLine[],
  session: Session,
  fetchOffers: OfferFetcher,
  opts: { enabled?: boolean; revision?: string | number; onSeen?: (lineId: string, offer: PurchaseOffer | null) => void } = {},
): CartRevalidation {
  const enabled = opts.enabled ?? true;
  const [state, setState] = useState<{ status: RevalidationStatus; firstCheck: boolean; result: RevalidationResult; error: unknown; pricedFor: string | null }>({
    status: "idle",
    firstCheck: false,
    result: { offers: {}, changes: [] },
    error: null,
    pricedFor: null,
  });
  const [tick, setTick] = useState(0);
  const latest = useRef({ lines, session, fetchOffers, onSeen: opts.onSeen });
  latest.current = { lines, session, fetchOffers, onSeen: opts.onSeen };

  const identity = useMemo(() => revalidationIdentity(lines), [lines]);
  const sessionKey = session.kind === "signedOut" ? "out" : `${session.kind}:${session.kind === "web2" ? session.account : session.wallet}`;
  const firstAsked = useRef(`${sessionKey}|${opts.revision ?? ""}`);

  useEffect(() => {
    if (!enabled || latest.current.lines.length === 0) {
      setState({ status: "idle", firstCheck: false, result: { offers: {}, changes: [] }, error: null, pricedFor: null });
      return;
    }
    const controller = new AbortController();
    const { lines: current, session: who, fetchOffers: fetcher } = latest.current;
    const firstCheck = tick === 0 && firstAsked.current === `${sessionKey}|${opts.revision ?? ""}`;
    setState((s) => ({ ...s, status: "checking", firstCheck, error: null }));
    const asked = revalidationIdentity(current);
    revalidateCart(current, who, fetcher, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return;
        // The new offers are compared with the ones on screen now, not with those the check started from: a line handed
        // a fresher offer meanwhile (Buy now holds its line in an effect that runs after this one) showed that offer.
        // The lines, quantities and methods are the same, or this check would have been aborted for a new one.
        const shown = new Map(latest.current.lines.map((l) => [l.id, l]));
        const result = { offers: answer.offers, changes: diffOffers(current.map((l) => shown.get(l.id) ?? l), answer.offers, who) };
        setState({ status: result.changes.length === 0 ? "current" : "changed", firstCheck: false, result, error: null, pricedFor: asked });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setState((s) => ({ ...s, status: "failed", firstCheck: false, error }));
      },
    );
    return () => controller.abort();
  }, [enabled, identity, sessionKey, opts.revision, tick]);

  const revalidate = useCallback(() => setTick((n) => n + 1), []);
  const seenState = useRef(state);
  seenState.current = state;
  const accept = useCallback(() => {
    const s = seenState.current;
    if (s.status !== "changed" && s.status !== "current") return;
    for (const [lineId, offer] of Object.entries(s.result.offers)) latest.current.onSeen?.(lineId, offer);
    const blocking = s.result.changes.filter((c) => c.kind !== "priceChanged");
    setState({ ...s, status: blocking.length === 0 ? "current" : "changed", result: { ...s.result, changes: blocking } });
  }, []);

  const recent = state.status === "checking" && state.firstCheck && lines.length > 0 && lines.every((l) => seenRecently(l));
  return {
    status: state.status,
    seenRecently: recent,
    offers: state.result.offers,
    changes: state.result.changes,
    error: state.error,
    pricedFor: state.pricedFor,
    revalidate,
    accept,
    canConfirm: state.status === "current",
  };
}
