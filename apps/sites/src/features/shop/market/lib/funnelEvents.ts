// The web Shop's buying-funnel events, sent to the Shop's Segment source under the names the in-world Shop sends
// (library/explorer-core/features/shop/commerceWire.json); `Shop Viewed Item` keeps the web Shop's own name. Reporting never throws and never changes what the buyer sees.
import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

import { lookupSession } from "@/core/lib/telemetry/page-view";
import { track, withoutSensitivePath, type TrackContext } from "@/core/lib/telemetry/track";
import { trackedUserDropped } from "@/core/lib/telemetry/tracked-user";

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
