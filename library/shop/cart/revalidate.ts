// from: shop@94584a5c:app/src/lib/cart-availability.ts, app/src/hooks/useCartAvailability.ts
// Live price/stock review before confirmation. Upstream judged availability from the live trade and
// stayed optimistic on errors; here every line is re-quoted by the server (the PurchaseOffer is the
// one authority for price, stock and payment eligibility) and compared with the offer the buyer was
// shown. Confirmation is allowed only when the review is `current`: a changed price, a sold or
// withdrawn listing, a method the rule no longer offers or a quote outage must be seen and accepted.
// A failed review blocks confirmation instead of assuming the old answer still holds.

import type { CartLine, PurchaseOffer } from "../model/purchase";
import { offerQuote } from "../model/purchase";
import type { MissingFact, PaymentMethod, Quote, Session } from "../model/settlement";
import { presentPayment } from "../payment/present";
import { lineUnits } from "./partition";

export type LineChange =
  | { lineId: string; kind: "unavailable" }
  | { lineId: string; kind: "priceChanged"; method: PaymentMethod; before: Quote; after: Quote }
  | { lineId: string; kind: "quoteUnavailable"; method: PaymentMethod; missing: MissingFact | null }
  | { lineId: string; kind: "methodWithdrawn"; method: PaymentMethod; allowed: PaymentMethod[] }
  | { lineId: string; kind: "insufficientStock"; available: number; wanted: number };

function sameQuote(a: Quote, b: Quote): boolean {
  if (a.method === "credits" && b.method === "credits") return a.quoted === b.quoted;
  if (a.method === "mana" && b.method === "mana") return a.amount === b.amount;
  return false;
}

export function diffLine(line: CartLine, next: PurchaseOffer | null, session: Session): LineChange[] {
  if (!next) return [{ lineId: line.id, kind: "unavailable" }];
  const changes: LineChange[] = [];
  const view = presentPayment(next, session, { report: () => {} });
  const method = line.method ?? view.primary;
  const option = view.options.find((o) => o.method === method);
  if (!option) {
    changes.push({ lineId: line.id, kind: "methodWithdrawn", method, allowed: view.options.map((o) => o.method) });
  } else if (!option.quote) {
    changes.push({
      lineId: line.id,
      kind: "quoteUnavailable",
      method,
      missing: option.state.kind === "unavailable" ? option.state.missing : null,
    });
  } else {
    const before = line.seen ? offerQuote(line.seen, method) : null;
    if (before && !sameQuote(before, option.quote)) {
      changes.push({ lineId: line.id, kind: "priceChanged", method, before, after: option.quote });
    }
  }
  const wanted = lineUnits(line);
  if (next.available !== null && wanted > next.available) {
    changes.push({ lineId: line.id, kind: "insufficientStock", available: next.available, wanted });
  }
  return changes;
}

export type OfferFetcher = (lines: CartLine[], signal: AbortSignal) => Promise<Record<string, PurchaseOffer | null>>;

export type RevalidationResult = { offers: Record<string, PurchaseOffer | null>; changes: LineChange[] };

export function diffOffers(lines: readonly CartLine[], offers: Record<string, PurchaseOffer | null>, session: Session): LineChange[] {
  return lines.flatMap((line) => diffLine(line, offers[line.id] ?? null, session));
}

export async function revalidateCart(
  lines: CartLine[],
  session: Session,
  fetchOffers: OfferFetcher,
  signal: AbortSignal,
): Promise<RevalidationResult> {
  const answered = await fetchOffers(lines, signal);
  const offers: Record<string, PurchaseOffer | null> = {};
  for (const line of lines) {
    offers[line.id] = Object.prototype.hasOwnProperty.call(answered, line.id) ? (answered[line.id] ?? null) : null;
  }
  return { offers, changes: diffOffers(lines, offers, session) };
}

export type RevalidationStatus = "idle" | "checking" | "current" | "changed" | "failed";

/** How old an offer the buyer was shown can be and still stand on screen while the server prices the line again. */
export const SEEN_RECENT_MS = 20_000;

export function seenRecently(line: CartLine, now: number = Date.now()): boolean {
  return !!line.seen && Math.abs(now - line.seen.quotedAt) <= SEEN_RECENT_MS;
}

export function revalidationIdentity(lines: readonly CartLine[]): string {
  return lines.map((l) => `${l.id}x${l.quantity}:${l.method ?? "-"}`).join(",");
}
