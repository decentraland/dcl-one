// The web Shop's events, sent to the Shop's Segment source: the buying funnel under the names the in-world Shop sends
// (library/explorer-core/features/shop/commerceWire.json); the rest (browsing, Credits packs, selling, outfits) under the web Shop's own names. No price, wallet or token id goes in a property. Reporting never throws and never changes what the buyer sees.
import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

import { lookupSession } from "@/core/lib/telemetry/page-view";
import { track, withoutSensitivePath, type TrackContext } from "@/core/lib/telemetry/track";
import { trackedUserDropped } from "@/core/lib/telemetry/tracked-user";

import { shopFailureReason, stoppedOnPurpose } from "./failureReport";

type Session = () => Promise<{ sid: string; userId?: string } | null>;

/** Where the purchase was started: the cart's checkout or a page's Buy now dialog. */
export type CheckoutSource = "cart" | "buy_now";
export type FunnelPaymentType = "credits" | "mana" | "credits_and_mana";
/** What ended a payment: the server refused it, its transaction reverted, or anything else. */
export type PurchaseErrorCode = "refused" | "reverted" | "error";

/** The line's public catalogue ids. A resale's token id is not sent. */
export type FunnelLine = { contract: string; itemId?: string; category?: string };

export function funnelLineOf(line: { asset: { contract: string; token: { kind: string; itemId?: string } }; display: { category?: string | null } }): FunnelLine {
  return { contract: line.asset.contract, ...(line.asset.token.kind === "item" && line.asset.token.itemId ? { itemId: line.asset.token.itemId } : {}), ...(line.display.category ? { category: line.display.category } : {}) };
}

/** The browser is on the website's Shop: the in-world Shop mounts these pages too, and reports its own events. */
function onWebShop(): boolean {
  try {
    const pathname = window.location.pathname.toLowerCase();
    return pathname === "/shop" || pathname.startsWith("/shop/");
  } catch {
    return false;
  }
}

/** The Shop-source context once the session is known, or null when nothing may be sent. */
async function shopContext(session: Session): Promise<TrackContext | null> {
  try {
    if (!onWebShop()) return null;
    const found = await session();
    if (!found) return null;
    const user = trackedUserDropped() ? "" : (found.userId ?? "");
    return { sid: found.sid, source: "shop", ...(user ? { userId: user } : {}) };
  } catch {
    return null;
  }
}

export function paymentTypeOf(methods: Iterable<"credits" | "mana">): FunnelPaymentType {
  const used = new Set(methods);
  if (used.has("credits") && used.has("mana")) return "credits_and_mana";
  return used.has("mana") ? "mana" : "credits";
}

export async function reportShopPageViewed(path: string, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (ctx) track("Shop Viewed Page", { page: withoutSensitivePath(path) }, ctx);
  } catch {
    // Dropped: a report never reaches the page.
  }
}

/** Sends `Shop Viewed Page` once per Shop pathname; a search-only change or a re-render sends nothing. */
export function useShopPageViewed(): void {
  const { pathname } = useLocation();
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (sent.current === pathname) return;
    sent.current = pathname;
    void reportShopPageViewed(pathname);
  }, [pathname]);
}

/** What an item's page shows once its reads settled. No price and no token id are sent. */
export type ItemView = FunnelLine & { rarity?: string; forSale: boolean; isPrimary: boolean };

export async function reportItemViewed(item: ItemView, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Viewed Item", { contract_address: item.contract.toLowerCase(), item_id: item.itemId ?? "", category: item.category ?? "", rarity: item.rarity ?? "", for_sale: item.forSale, is_primary: item.isPrimary }, ctx);
  } catch {
    // Dropped.
  }
}

export async function reportAddedToCart(line: FunnelLine, cartSize: number, source: "add_to_cart" | "buy_now", session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Added To Cart", { contract_address: line.contract.toLowerCase(), item_id: line.itemId ?? "", category: line.category ?? "", cart_size: cartSize, source }, ctx);
  } catch {
    // Dropped.
  }
}

export async function reportRemovedFromCart(line: FunnelLine, cartSize: number, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Removed From Cart", { contract_address: line.contract.toLowerCase(), item_id: line.itemId ?? "", cart_size: cartSize }, ctx);
  } catch {
    // Dropped.
  }
}

export type CheckoutReport = { cartSize: number; paymentType: FunnelPaymentType; checkoutSource: CheckoutSource };

export async function reportCheckoutStarted(report: CheckoutReport, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Started Checkout", { cart_size: report.cartSize, payment_type: report.paymentType, checkout_source: report.checkoutSource }, ctx);
  } catch {
    // Dropped.
  }
}

export async function reportPurchaseCompleted(report: { itemsCount: number; paymentType: FunnelPaymentType; checkoutSource: CheckoutSource }, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Completed Purchase", { items_count: report.itemsCount, payment_type: report.paymentType, checkout_source: report.checkoutSource }, ctx);
  } catch {
    // Dropped.
  }
}

export async function reportPurchaseFailed(report: CheckoutReport & { errorCode: PurchaseErrorCode }, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Purchase Failed", { error_code: report.errorCode, step: "purchase", cart_size: report.cartSize, payment_type: report.paymentType, checkout_source: report.checkoutSource }, ctx);
  } catch {
    // Dropped.
  }
}

export async function reportPurchaseCancelled(report: CheckoutReport, session: Session = lookupSession): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (!ctx) return;
    track("Shop Purchase Cancelled", { step: "purchase", cart_size: report.cartSize, payment_type: report.paymentType, checkout_source: report.checkoutSource }, ctx);
  } catch {
    // Dropped.
  }
}

type Outcome = { status: string; failure?: { kind: string }; topUp?: unknown };
type RunGroup = { keyId: string; units: number; key: { method: "credits" | "mana" } };

/**
 * One event for a run of payments that did not all go through: failed when any ended on a refusal, a revert or an error,
 * else cancelled when any ended unspent with nothing sent. A short Credits balance opens the packs and is neither.
 */
export function reportPurchaseOutcome(groups: readonly RunGroup[], results: Record<string, Outcome | undefined>, checkoutSource: CheckoutSource): void {
  try {
    const failed = groups.flatMap((g) => {
      const r = results[g.keyId];
      return r?.status === "failed" && !r.topUp && r.failure ? [{ group: g, kind: r.failure.kind }] : [];
    });
    if (failed.length === 0) return;
    const report: CheckoutReport = { cartSize: groups.reduce((n, g) => n + g.units, 0), paymentType: paymentTypeOf(groups.map((g) => g.key.method)), checkoutSource };
    const hard = failed.find((f) => f.kind !== "rejected");
    if (hard) void reportPurchaseFailed({ ...report, errorCode: hard.kind === "refused" || hard.kind === "reverted" ? hard.kind : "error" });
    else void reportPurchaseCancelled(report);
  } catch {
    // Dropped.
  }
}

/** Runs `emit` with the Shop-source context; a report never throws. */
async function send(session: Session, emit: (ctx: TrackContext) => void): Promise<void> {
  try {
    const ctx = await shopContext(session);
    if (ctx) emit(ctx);
  } catch {
    // Dropped.
  }
}

/** The list a card was clicked in and its place there; a resale's token id is not sent. */
export type CardPlace = { source: string; position?: number };

export function reportItemClicked(card: FunnelLine & CardPlace, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Clicked Item", { contract_address: card.contract.toLowerCase(), item_id: card.itemId ?? "", source: card.source, position: card.position ?? null }, ctx));
}

/** Which purchase found the Credits short: a page's Buy now dialog or the cart's checkout. */
export type CreditsPromptFrom = "checkout" | "cart_checkout";

export function reportBuyCreditsPrompted(from: CreditsPromptFrom, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Buy Credits Prompted", { from }, ctx));
}

/** A pack purchase's steps. No pack price, Credits amount or order id is sent. */
export function reportBuyCreditsStarted(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Started Buy Credits", { provider: "stripe" }, ctx));
}

export function reportRedirectedToStripe(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Redirected To Stripe", {}, ctx));
}

export function reportBuyCreditsCompleted(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Completed Buy Credits", { provider: "stripe" }, ctx));
}

/** `atGrant`: the order was read as left unpaid, instead of the buyer coming back without paying. */
export function reportBuyCreditsCancelled(atGrant = false, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Buy Credits Cancelled", atGrant ? { provider: "stripe", step: "grant" } : { provider: "stripe" }, ctx));
}

export function reportBuyCreditsPending(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Buy Credits Pending", { step: "grant" }, ctx));
}

export function reportItemListed(item: FunnelLine, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Listed Item", { contract_address: item.contract.toLowerCase(), item_id: item.itemId ?? "", listing_type: "primary", is_primary: true }, ctx));
}

/** Sends the failure's category from a fixed list, never the error's own text; a write stopped on purpose is no failure. */
export function reportListingFailed(error: unknown, session: Session = lookupSession): Promise<void> {
  if (stoppedOnPurpose(error)) return Promise.resolve();
  return send(session, (ctx) => track("Shop Listing Failed", { listing_type: "primary", error_code: shopFailureReason(error) }, ctx));
}

export function reportListingMigrated(item: FunnelLine, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Migrated Listing", { contract_address: item.contract.toLowerCase(), item_id: item.itemId ?? "" }, ctx));
}

/** A creator discount's terms as reviewed: its percentage, its length in hours and whether its uses are capped. */
export type SaleTerms = { discountPct: number; durationH: number; capped: boolean };

export function reportSaleStarted(preselected: boolean, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Started Sale", { source: "my_store", preselected }, ctx));
}

export function reportSaleReviewed(terms: SaleTerms, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Reviewed Sale", { source: "my_store", discount_pct: terms.discountPct, duration_h: terms.durationH, scheduled: false, capped: terms.capped }, ctx));
}

export function reportSaleCreated(sale: SaleTerms & { saleId: string }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) =>
    track("Shop Created Sale", { source: "my_store", sale_id: sale.saleId, collections: 1, discount_pct: sale.discountPct, duration_h: sale.durationH, scheduled: false, capped: sale.capped }, ctx),
  );
}

export function reportSaleAbandoned(lastStep: "pick" | "form" | "review", session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Abandoned Sale", { source: "my_store", last_step: lastStep, reason: "closed" }, ctx));
}

/** The token id and the recipient are not sent. */
export function reportItemTransferred(contract: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Transferred Item", { contract_address: contract.toLowerCase() }, ctx));
}

/** The typed text is not sent. */
export function reportSearched(resultCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Searched", { result_count: resultCount }, ctx));
}

/** A search suggestion picked: what kind, where in its section and how. The typed text and a creator's address are not sent. */
export type SuggestionClick = { type: "item" | "collection" | "creator" | "facet"; position: number; via: "click" | "keyboard"; contract?: string; itemId?: string; facetKind?: string; facetKey?: string };

const SUGGESTION_SECTION = { item: "items", collection: "collections", creator: "creators", facet: "facets" } as const;

export function reportSuggestionClicked(click: SuggestionClick, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) =>
    track(
      "Shop Search Suggestion Clicked",
      { type: click.type, section: SUGGESTION_SECTION[click.type], position: click.position, via: click.via, contract_address: (click.contract ?? "").toLowerCase(), item_id: click.itemId ?? "", facet_kind: click.facetKind ?? "", facet_key: click.facetKey ?? "" },
      ctx,
    ),
  );
}

/** An item list's filters as the address holds them. No price range is sent. */
export type ListFilters = { category: string; subCategory: string | null; rarities: readonly string[]; status: string; smart: boolean; sort: string };

export function reportFilterApplied(filters: ListFilters, resultCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) =>
    track("Shop Applied Filter", { filters: { category: filters.category, sub_category: filters.subCategory ?? "", rarities: [...filters.rarities], status: filters.status, smart: filters.smart, sort: filters.sort }, result_count: resultCount }, ctx),
  );
}

/** Sends `Shop Searched` once per search and `Shop Applied Filter` once per change of filters, each once the list has settled. */
export function useListReports(list: { query: string; settled: boolean; resultCount: number; filters: ListFilters }): void {
  const { query, settled, resultCount, filters } = list;
  const searched = useRef<string | null>(null);
  const applied = useRef<string | null>(null);
  const signature = JSON.stringify(filters);
  useEffect(() => {
    if (!settled) return;
    if (query && searched.current !== query) void reportSearched(resultCount);
    searched.current = query;
    // The filters the list opened with are not a change.
    if (applied.current !== null && applied.current !== signature) void reportFilterApplied(JSON.parse(signature) as ListFilters, resultCount);
    applied.current = signature;
  }, [query, settled, resultCount, signature]);
}

export function reportOutfitViewed(outfitId: string, itemCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Outfit Viewed", { outfit_id: outfitId, item_count: itemCount }, ctx));
}

/** How many of an outfit's items went to the cart, and how many did not and why. No total is sent. */
export type OutfitAdd = { outfitId: string; added: number; skippedInCart: number; skippedOwn: number; skippedUnavailable: number };

export function reportOutfitAddedToCart(add: OutfitAdd, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) =>
    track("Shop Outfit Added To Cart", { outfit_id: add.outfitId, items_added: add.added, items_skipped_in_cart: add.skippedInCart, items_skipped_own: add.skippedOwn, items_skipped_unavailable: Math.max(0, add.skippedUnavailable) }, ctx),
  );
}

export function reportOutfitPublished(outfitId: string, itemCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Outfit Published", { outfit_id: outfitId, item_count: itemCount }, ctx));
}

/** The fitting room opened: how many items it holds, by kind. No cart value is sent. */
export function reportTriedOn(room: { cartSize: number; wearables: number; emotes: number }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Tried On Outfit", { cart_size: room.cartSize, wearables: room.wearables, emotes: room.emotes }, ctx));
}

/** Sent when the switch is asked for, whatever the wallet answers. */
export function reportNetworkSwitchRequested(fromChainId: number, toChainId: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => track("Shop Network Switch Requested", { from_chain_id: fromChainId, to_chain_id: toChainId }, ctx));
}
