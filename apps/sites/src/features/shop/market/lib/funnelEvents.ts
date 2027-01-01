// The web Shop's events, sent to the Shop's Segment source with the names and properties the web Shop has always sent.
// The visitor's wallet goes only as `userId`, and no other wallet goes in a property. Reporting never throws and never changes what the buyer sees.
import { useCallback, useEffect, useRef } from "react";
import { useLocation } from "react-router";

import { creditsCeil, manaUsdCentsCeil, type ManaUsdRate, type ManaWei } from "@shop/model/money";
import { offerQuote, type CartLine } from "@shop/model/purchase";
import type { Quote } from "@shop/model/settlement";

import { lookupSession } from "@/core/lib/telemetry/page-view";
import { identify, track, type TrackContext } from "@/core/lib/telemetry/track";
import { trackedUserDropped } from "@/core/lib/telemetry/tracked-user";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";

import { shopFailureReason, stoppedOnPurpose } from "./failureReport";
import { declined } from "./tx";

type Session = () => Promise<{ sid: string; userId?: string } | null>;

/** Where the purchase was started: the cart's checkout or an item page's Buy now dialog. */
export type CheckoutSource = "cart" | "item_page";
export type FunnelPaymentType = "credits" | "mana" | "credits_and_mana";
/** What ended a payment: the server refused it, its transaction reverted, or anything else. */
export type PurchaseErrorCode = "refused" | "reverted" | "unknown";

/** What every Shop event carries: one id per page load, whether someone is signed in, and the network and environment. */
type Common = { session_id: string; is_signed_in: boolean; network: "amoy" | "polygon"; app_env: "dev" | "prod" };

let pageLoadId: string | undefined;

function freshId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `s-${Date.now()}-${Math.round(Math.random() * 1e9)}`;
  }
}

/** A new id for one confirmed payment: random, so that every purchase event of that checkout can carry the same one. */
export function newCheckoutId(): string {
  return freshId();
}

function sessionId(): string {
  pageLoadId ??= freshId();
  return pageLoadId;
}

function testnet(): boolean {
  try {
    return settlementChainId() === 80002;
  } catch {
    return false;
  }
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
async function shopContext(session: Session): Promise<{ ctx: TrackContext; common: Common } | null> {
  try {
    if (!onWebShop()) return null;
    const found = await session();
    if (!found) return null;
    const user = trackedUserDropped() ? "" : (found.userId ?? "");
    const dev = testnet();
    return {
      ctx: { sid: found.sid, source: "shop", ...(user ? { userId: user } : {}) },
      common: { session_id: sessionId(), is_signed_in: !!user, network: dev ? "amoy" : "polygon", app_env: dev ? "dev" : "prod" },
    };
  } catch {
    return null;
  }
}

/** Runs `emit` with the Shop-source context; a report never throws. */
/** Runs what builds and sends an event; whatever it throws is dropped, so no purchase stops on its report. */
export function reportSafely(report: () => unknown): void {
  try {
    const sent = report();
    if (sent instanceof Promise) sent.catch(() => {});
  } catch {
    // Dropped.
  }
}

async function send(session: Session, emit: (ctx: TrackContext, common: Common) => void): Promise<void> {
  try {
    const found = await shopContext(session);
    if (found) emit(found.ctx, found.common);
  } catch {
    // Dropped.
  }
}

/** 1 Credit is $0.10. */
export function creditsToUsd(credits: number): number {
  return Math.round(credits * 10) / 100;
}

export function paymentTypeOf(methods: Iterable<"credits" | "mana">): FunnelPaymentType {
  const used = new Set(methods);
  if (used.has("credits") && used.has("mana")) return "credits_and_mana";
  return used.has("mana") ? "mana" : "credits";
}

type FunnelCartLine = Pick<CartLine, "asset" | "listing" | "display" | "provenance" | "quantity" | "seen">;

/** A cart line as the events name it: its ids, its unit price in Credits when one is known, and where it was added from. */
export type FunnelLine = { contract: string; itemId: string | null; tokenId: string | null; tradeId: string | null; category: string | null; isSmart: boolean | null; priceCredits: number | null; quantity: number; source: string | null; outfitId: string | null };

export function funnelLineOf(line: FunnelCartLine): FunnelLine {
  const shown = line.display.priceCredits;
  const quote = typeof shown === "number" || !line.seen ? null : offerQuote(line.seen, "credits");
  return {
    contract: line.asset.contract.toLowerCase(),
    itemId: line.asset.token.kind === "item" ? line.asset.token.itemId : null,
    tokenId: line.asset.token.kind === "token" ? line.asset.token.tokenId : null,
    tradeId: line.listing.tradeId ?? null,
    category: line.display.category ?? null,
    isSmart: line.display.isSmart ?? null,
    priceCredits: typeof shown === "number" ? shown : quote?.method === "credits" ? creditsCeil(quote.quoted) : null,
    quantity: line.quantity,
    source: line.provenance.source ?? null,
    outfitId: line.provenance.outfitId ?? null,
  };
}

/** The lines' value in Credits, each unit counted; a line with no known Credits price counts as nothing. */
function valueCredits(lines: readonly FunnelLine[]): number {
  return lines.reduce((sum, line) => sum + (line.priceCredits ?? 0) * line.quantity, 0);
}

/** The sum, or null when any part of it is not known: an unknown amount is never sent as 0. */
function sumOrNull(values: ReadonlyArray<number | null>): number | null {
  let sum = 0;
  for (const value of values) {
    if (value === null) return null;
    sum += value;
  }
  return sum;
}

const toCents = (usd: number | null): number | null => (usd === null ? null : Math.round(usd * 100) / 100);

/** Wei as MANA, or null when it is not an amount. */
export function manaAmount(wei: bigint | string | null | undefined): number | null {
  try {
    return wei === null || wei === undefined ? null : Number(BigInt(wei) / 10n ** 12n) / 1e6;
  } catch {
    return null;
  }
}

/** MANA wei in dollars at `rate`, or null without a rate. */
export function manaUsd(wei: bigint | string | null | undefined, rate: ManaUsdRate | null | undefined): number | null {
  try {
    if (wei === null || wei === undefined || !rate) return null;
    const cents = manaUsdCentsCeil(BigInt(wei) as ManaWei, rate);
    return cents === null ? null : cents / 100;
  } catch {
    return null;
  }
}

/** A unit as its purchase paid for it: its MANA when MANA paid it, and its dollars when they differ from its Credits price. */
export type SoldLine = FunnelLine & { priceMana?: number | null; priceUsd?: number | null };

/** A cart line at the quote its payment settled; a MANA quote with no dollars takes the Credits price's, when one is known. */
export function soldLineOf(line: FunnelCartLine, quote: Quote | null | undefined): SoldLine {
  const base = funnelLineOf(line);
  if (quote?.method === "credits") return { ...base, priceCredits: creditsCeil(quote.quoted) };
  if (quote?.method !== "mana") return base;
  const usd = typeof quote.usdCents === "number" ? quote.usdCents / 100 : base.priceCredits === null ? null : creditsToUsd(base.priceCredits);
  return { ...base, priceMana: manaAmount(quote.amount), priceUsd: usd };
}

/** A token bought on its own page with MANA: its price there, and its dollars when the page knows them. */
export function tokenLine(token: { contract: string; tokenId: string; category: string | null; priceWei: bigint | string | null; usd?: number | null }): SoldLine {
  return { contract: token.contract.toLowerCase(), itemId: null, tokenId: token.tokenId, tradeId: null, category: token.category, isSmart: null, priceCredits: null, quantity: 1, source: null, outfitId: null, priceMana: manaAmount(token.priceWei), priceUsd: token.usd ?? null };
}

const PAGE_NAMES: Record<string, string> = {
  "/overview": "overview",
  "/items": "assets",
  "/my-items": "my_assets",
  "/my-store": "my_store",
  "/my-favorites": "favorites",
  "/activity": "activity",
  "/event": "event",
  "/import": "import",
  "/store-settings": "store_settings",
  "/cart": "cart",
  "/credits": "credits",
  "/success": "success",
  "/authorizations": "authorizations",
  "/outfits/manage": "outfit_studio",
  "/outfits/new": "outfit_studio",
  "/studio": "studio",
};
const PAGE_PREFIXES: Array<[string, string]> = [
  ["/item/", "item"],
  ["/token/", "item"],
  ["/collection/", "collection"],
  ["/items/creator/", "creator"],
  ["/items/outfits/", "outfit"],
  ["/outfits/", "outfit_studio"],
];

/** The page's name as the web Shop has always sent it: one per kind of page, never its address. */
export function shopPageName(pathname: string): string {
  const path = pathname.replace(/^\/shop(?=\/|$)/i, "").replace(/\/+$/, "");
  return PAGE_NAMES[path] ?? PAGE_PREFIXES.find(([prefix]) => path.startsWith(prefix))?.[1] ?? "other";
}

export function reportShopPageViewed(path: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Viewed Page", { ...common, page: shopPageName(path) }, ctx));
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

/** What an item's page shows once its reads settled. Its creator's wallet is not sent. */
export type ItemView = { contract: string; itemId?: string; tokenId?: string; tradeId?: string; priceCredits: number; rarity?: string; category?: string; isSmart: boolean; forSale: boolean; isPrimary: boolean };

export function reportItemViewed(item: ItemView, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track(
      "Shop Viewed Item",
      {
        ...common,
        item_id: item.itemId ?? null,
        contract_address: item.contract.toLowerCase(),
        token_id: item.tokenId ?? null,
        trade_id: item.tradeId ?? null,
        price_credits: item.priceCredits,
        price_usd: creditsToUsd(item.priceCredits),
        rarity: item.rarity ?? "",
        category: item.category ?? "",
        is_smart: item.isSmart,
        is_primary: item.isPrimary,
        for_sale: item.forSale,
      },
      ctx,
    ),
  );
}

/** `cart`: every line the cart holds after the add. */
export function reportAddedToCart(line: FunnelLine, cart: readonly FunnelLine[], source: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track(
      "Shop Added To Cart",
      {
        ...common,
        item_id: line.itemId,
        contract_address: line.contract,
        price_credits: line.priceCredits,
        price_usd: line.priceCredits === null ? null : creditsToUsd(line.priceCredits),
        category: line.category,
        is_smart: line.isSmart,
        is_primary: line.tokenId === null,
        source,
        cart_size: cart.length,
        cart_value_usd: creditsToUsd(valueCredits(cart)),
      },
      ctx,
    ),
  );
}

type CartReader = { getSnapshot(): { lines: readonly FunnelCartLine[] } };

/** Sends `Shop Added To Cart` for a line the cart just took a unit of, from where the line was first added. */
export function reportCartAdd(cart: CartReader, held: FunnelCartLine, fallbackSource: string): void {
  try {
    void reportAddedToCart(funnelLineOf(held), cart.getSnapshot().lines.map(funnelLineOf), held.provenance.source ?? fallbackSource);
  } catch {
    // Dropped.
  }
}

export function reportRemovedFromCart(line: FunnelLine, cartSize: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Removed From Cart", { ...common, item_id: line.itemId, cart_size: cartSize }, ctx));
}

/**
 * `balanceCredits`: the buyer's Credits when the cart's checkout starts; an item page's buy window sends none.
 * `creditsShort`: Checkout was pressed on a cart the Credits do not cover, so nothing is charged and the top-up opens.
 */
export type CheckoutStart = { lines: readonly FunnelLine[]; checkoutSource: CheckoutSource; balanceCredits?: number | null; creditsShort?: boolean };

export function reportCheckoutStarted(start: CheckoutStart, session: Session = lookupSession): Promise<void> {
  const credits = valueCredits(start.lines);
  // An item page's window may open before its price is known: that is sent empty, never as 0.
  const value = start.checkoutSource === "item_page" && start.lines.some((line) => line.priceCredits === null) ? null : credits;
  const base = { checkout_source: start.checkoutSource, cart_size: start.lines.length, cart_value_credits: value, cart_value_usd: value === null ? null : creditsToUsd(value) };
  const balance = start.checkoutSource === "cart" ? start.balanceCredits : null;
  return send(session, (ctx, common) => {
    if (start.creditsShort) track("Shop Started Checkout", { ...common, ...base, has_sufficient_credits: false }, ctx);
    else if (typeof balance === "number") track("Shop Started Checkout", { ...common, ...base, has_sufficient_credits: balance >= credits }, ctx);
    else track("Shop Started Checkout", { ...common, ...base }, ctx);
  });
}

/** Sends `Shop Started Checkout` once each time a buy window opens with something to buy. */
export function useBuyWindowOpened(line: FunnelLine | null, open = true): void {
  const sent = useRef(false);
  useEffect(() => {
    if (!open) sent.current = false;
    if (!open || !line || sent.current) return;
    sent.current = true;
    void reportCheckoutStarted({ lines: [line], checkoutSource: "item_page" });
  }, [line, open]);
}

/**
 * What one transaction bought, each unit as one item. `partial`: other payments of the same checkout did not go through.
 * `checkoutId`: the confirmation it was paid under, the same on each transaction of it. `settlement`: a NAME's.
 */
export type PurchaseReport = {
  checkoutId: string;
  lines: readonly SoldLine[];
  paymentType: FunnelPaymentType;
  transactionHash: string | null;
  partial?: boolean;
  purchaseType?: "name";
  valueCredits?: number | null;
  valueUsd?: number | null;
  settlement?: "registered" | "pending";
  /** A Credits payment the relay sent, so the buyer sent no transaction: false when their wallet sent it, null when not known. */
  noCryptoStep?: boolean | null;
};

export function reportPurchaseCompleted(report: PurchaseReport, session: Session = lookupSession): Promise<void> {
  const units = report.lines.flatMap((line) => Array.from({ length: Math.max(1, line.quantity) }, () => line));
  const usdOf = (unit: SoldLine) => (unit.priceUsd !== undefined ? unit.priceUsd : unit.priceCredits === null ? null : creditsToUsd(unit.priceCredits));
  const paidInMana = report.paymentType !== "credits";
  const isName = report.purchaseType === "name";
  const anyPrimary = isName || units.some((unit) => unit.tokenId === null);
  const outfitIds = [...new Set(units.flatMap((unit) => (unit.outfitId ? [unit.outfitId] : [])))].sort();
  return send(session, (ctx, common) =>
    track(
      "Shop Completed Purchase",
      {
        ...common,
        checkout_id: report.checkoutId,
        items: units.map((unit): Record<string, unknown> => ({
          item_id: unit.itemId,
          contract_address: isName ? null : unit.contract,
          token_id: unit.tokenId,
          price_usd: toCents(usdOf(unit)),
          price_mana: paidInMana ? (unit.priceMana ?? null) : null,
          category: unit.category,
          is_smart: unit.isSmart,
          source: unit.source,
          outfit_id: unit.outfitId,
        })),
        value_credits: report.valueCredits !== undefined ? report.valueCredits : sumOrNull(units.map((unit) => unit.priceCredits)),
        value_usd: toCents(report.valueUsd !== undefined ? report.valueUsd : sumOrNull(units.map(usdOf))),
        value_mana: paidInMana ? sumOrNull(units.map((unit) => unit.priceMana ?? null)) : null,
        purchase_type: isName ? "name" : anyPrimary ? "item" : "nft_resale",
        is_primary: anyPrimary,
        outfit_ids: outfitIds.length ? outfitIds : null,
        units_from_outfit: units.filter((unit) => !!unit.outfitId).length,
        payment_type: report.paymentType,
        ...(report.paymentType === "credits" ? { no_crypto_step: report.noCryptoStep ?? null } : {}),
        transaction_hash: report.transactionHash,
        partial: !!report.partial,
        settlement: report.settlement ?? null,
      },
      ctx,
    ),
  );
}

/** A run of payments that did not all go through: what was not bought, and whether some of it was. */
export type PurchaseStop = { valueCredits: number; cartSize: number; partial: boolean; checkoutId?: string | null };

export function reportPurchaseFailed(stop: PurchaseStop & { errorCode: PurchaseErrorCode }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Purchase Failed", { ...common, checkout_id: stop.checkoutId ?? null, step: "submit", error_code: stop.errorCode, value_usd: creditsToUsd(stop.valueCredits), cart_size: stop.cartSize, partial: stop.partial }, ctx));
}

export function reportPurchaseCancelled(stop: PurchaseStop, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Purchase Cancelled", { ...common, checkout_id: stop.checkoutId ?? null, step: "submit", error_code: "user_rejected", value_usd: creditsToUsd(stop.valueCredits), cart_size: stop.cartSize, partial: stop.partial }, ctx));
}

/** A purchase of one token on its own page that ended without buying: cancelled when the buyer declined it, failed otherwise. */
export function reportPurchaseStopped(error: unknown, session: Session = lookupSession, checkoutId: string | null = null): Promise<void> {
  if (stoppedOnPurpose(error)) return Promise.resolve();
  const rest = { checkout_id: checkoutId, step: "submit", value_usd: null, cart_size: 1, partial: false };
  return send(session, (ctx, common) => {
    if (declined(error)) track("Shop Purchase Cancelled", { ...common, ...rest, error_code: "user_rejected" }, ctx);
    else track("Shop Purchase Failed", { ...common, ...rest, error_code: shopFailureReason(error) }, ctx);
  });
}

/** A purchase of one token that ended with nothing bought: its transaction failed (`reverted`), was replaced (`dropped`) or was not sent (`refused`). */
export function reportPurchaseEnded(errorCode: "reverted" | "dropped" | "refused", session: Session = lookupSession, checkoutId: string | null = null): Promise<void> {
  return send(session, (ctx, common) => track("Shop Purchase Failed", { ...common, checkout_id: checkoutId, step: "submit", value_usd: null, cart_size: 1, partial: false, error_code: errorCode }, ctx));
}

/** The MANA rate the page already holds for `chainId`, if it read one: nothing is fetched for a report. */
export function heldManaRate(qc: { getQueryData(key: readonly unknown[]): unknown }, chainId: number): ManaUsdRate | null {
  try {
    const rate = qc.getQueryData(["shop-mana-rate", chainId]) as ManaUsdRate | undefined;
    return rate && typeof rate.rate === "bigint" ? rate : null;
  } catch {
    return null;
  }
}

type Outcome = { status: string; failure?: { kind: string }; topUp?: unknown };
type RunGroup = { keyId: string; units: number; lineIds: readonly string[] };

/**
 * One event for a run of payments that did not all go through: failed when any ended on a refusal, a revert or an error,
 * else cancelled when any ended unspent with nothing sent. A short Credits balance opens the packs and is neither.
 */
export function reportPurchaseOutcome(groups: readonly RunGroup[], results: Record<string, Outcome | undefined>, lines: ReadonlyMap<string, FunnelLine>, checkoutId: string | null = null): void {
  try {
    const failed = groups.flatMap((g) => {
      const r = results[g.keyId];
      return r?.status === "failed" && !r.topUp && r.failure ? [{ group: g, kind: r.failure.kind }] : [];
    });
    if (failed.length === 0) return;
    const unbought = groups.filter((g) => results[g.keyId]?.status !== "confirmed");
    const stop: PurchaseStop = {
      valueCredits: valueCredits(unbought.flatMap((g) => g.lineIds.flatMap((id) => lines.get(id) ?? []))),
      cartSize: groups.reduce((n, g) => n + g.units, 0),
      partial: unbought.length < groups.length,
      checkoutId,
    };
    const hard = failed.find((f) => f.kind !== "rejected");
    if (hard) void reportPurchaseFailed({ ...stop, errorCode: hard.kind === "refused" || hard.kind === "reverted" ? hard.kind : "unknown" });
    else void reportPurchaseCancelled(stop);
    if (failed.some((f) => f.kind === "reverted")) void reportTransactionFailed();
  } catch {
    // Dropped.
  }
}

/** A card clicked: the list it is in, its place there and the price it showed. */
export type CardClick = { contract: string; itemId?: string; tokenId?: string; source: string; position?: number; priceCredits: number };
/** The list a card is in and its place there. */
export type CardPlace = Pick<CardClick, "source" | "position">;

export function reportItemClicked(card: CardClick, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track("Shop Clicked Item", { ...common, item_id: card.itemId ?? card.tokenId ?? null, contract_address: card.contract.toLowerCase(), source: card.source, position: card.position ?? null, price_credits: card.priceCredits }, ctx),
  );
}

/** The Credits a purchase found short: where it was, what the buyer holds and the difference. */
export type CreditsPrompt = { from: "item_checkout" | "cart_checkout"; shortfall: number; balanceCredits: number | null };

export function reportBuyCreditsPrompted(prompt: CreditsPrompt, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track(
      "Shop Buy Credits Prompted",
      { ...common, from: prompt.from, credits_needed: prompt.balanceCredits === null ? null : prompt.balanceCredits + prompt.shortfall, credits_balance: prompt.balanceCredits, shortfall: prompt.shortfall },
      ctx,
    ),
  );
}

/** A Credits pack as the events name it: its price in dollars and the Credits it adds. */
export type PackReport = { usd: number; credits: number };

export function reportBuyCreditsStarted(pack: PackReport, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Started Buy Credits", { ...common, pack_usd: pack.usd, credits: pack.credits, provider: "stripe" }, ctx));
}

export function reportRedirectedToStripe(orderId: string, pack: PackReport, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Redirected To Stripe", { ...common, order_id: orderId, pack_usd: pack.usd, credits: pack.credits }, ctx));
}

/** How long leaving the page waits for a report before going on without it. */
const LEAVE_WAIT_MS = 1_000;

/** Resolves once `report` has left for Segment, or after a moment if it has not: awaited right before the page is left. */
export function sentBeforeLeaving(report: Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, LEAVE_WAIT_MS);
    void report.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Read on the return from the payment page, where the pack is no longer known: its price is sent empty. */
export function reportBuyCreditsCompleted(orderId: string, creditsGranted: number | null, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Completed Buy Credits", { ...common, order_id: orderId, pack_usd: null, credits: creditsGranted, provider: "stripe" }, ctx));
}

/** `atGrant`: the order was read as left unpaid, instead of the buyer coming back without paying. */
export function reportBuyCreditsCancelled(orderId: string | null, atGrant = false, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    if (atGrant) track("Shop Buy Credits Cancelled", { ...common, order_id: orderId, provider: "stripe", step: "grant" }, ctx);
    else track("Shop Buy Credits Cancelled", { ...common, order_id: orderId, provider: "stripe" }, ctx);
  });
}

export function reportBuyCreditsPending(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Buy Credits Pending", { ...common, step: "grant", pack_usd: null }, ctx));
}

export function reportItemListed(item: { contract: string; itemId: string; priceCredits: number }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track(
      "Shop Listed Item",
      { ...common, item_id: item.itemId, contract_address: item.contract.toLowerCase(), price_credits: item.priceCredits, price_usd: creditsToUsd(item.priceCredits), listing_type: "primary", is_primary: true },
      ctx,
    ),
  );
}

/** Sends the failure's category from a fixed list, never the error's own text; a write stopped on purpose is no failure. */
export function reportListingFailed(error: unknown, session: Session = lookupSession): Promise<void> {
  if (stoppedOnPurpose(error)) return Promise.resolve();
  return send(session, (ctx, common) => track("Shop Listing Failed", { ...common, listing_type: "primary", error_code: shopFailureReason(error) }, ctx));
}

/** `itemId`: the item's id, or the old listing's when the item has none. */
export function reportListingMigrated(item: { contract: string; itemId: string | null; priceCredits: number }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track("Shop Migrated Listing", { ...common, item_id: item.itemId, contract_address: item.contract.toLowerCase(), new_price_credits: item.priceCredits, new_price_usd: creditsToUsd(item.priceCredits) }, ctx),
  );
}

/** A creator discount's terms as reviewed: its percentage, its length in hours and whether its uses are capped. */
export type SaleTerms = { discountPct: number; durationH: number; capped: boolean };

export function reportSaleStarted(start: { collectionsAvailable: number; preselected: boolean }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Started Sale", { ...common, source: "my_store", collections_available: start.collectionsAvailable, preselected: start.preselected }, ctx));
}

export function reportSaleReviewed(terms: SaleTerms, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Reviewed Sale", { ...common, source: "my_store", discount_pct: terms.discountPct, duration_h: terms.durationH, scheduled: false, capped: terms.capped }, ctx));
}

export function reportSaleCreated(sale: SaleTerms & { saleId: string }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track("Shop Created Sale", { ...common, source: "my_store", sale_id: sale.saleId, collections: 1, discount_pct: sale.discountPct, duration_h: sale.durationH, scheduled: false, capped: sale.capped }, ctx),
  );
}

export function reportSaleAbandoned(lastStep: "pick" | "form" | "review", session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Abandoned Sale", { ...common, source: "my_store", last_step: lastStep, reason: "closed" }, ctx));
}

/** The recipient is not sent. */
export function reportItemTransferred(token: { contract: string; tokenId: string }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Transferred Item", { ...common, contract_address: token.contract.toLowerCase(), token_id: token.tokenId }, ctx));
}

export function reportSearched(query: string, resultCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Searched", { ...common, query, result_count: resultCount }, ctx));
}

/** A search suggestion picked: what was typed, where the row was and how it was picked. A creator's wallet is not sent. */
export type SuggestionClick = { query: string; position: number; via: "click" | "keyboard" } & (
  | { type: "item"; itemId: string }
  | { type: "collection"; contract: string }
  | { type: "facet"; facetKind: string; facetKey: string }
  | { type: "creator" }
);

export function reportSuggestionClicked(click: SuggestionClick, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    const row = { ...common, query: click.query.trim(), position: click.position, via: click.via };
    if (click.type === "item") track("Shop Search Suggestion Clicked", { ...row, type: "item", item_id: click.itemId, section: "items" }, ctx);
    else if (click.type === "collection") track("Shop Search Suggestion Clicked", { ...row, type: "collection", contract_address: click.contract.toLowerCase(), section: "collections" }, ctx);
    else if (click.type === "facet") track("Shop Search Suggestion Clicked", { ...row, type: "facet", facet_kind: click.facetKind, facet_key: click.facetKey, section: "facets" }, ctx);
    else track("Shop Search Suggestion Clicked", { ...row, type: "creator", section: "creators" }, ctx);
  });
}

/** An item list's filters as the address holds them; the price range in Credits, when the list is priced in them. */
export type ListFilters = { category: string; subCategory: string | null; rarities: readonly string[]; minPriceCredits: number | null; maxPriceCredits: number | null; status: string; smart: boolean; sort: string };

export function reportFilterApplied(filters: ListFilters, resultCount: number, session: Session = lookupSession): Promise<void> {
  const applied: Record<string, unknown> = { category: filters.category, sub_category: filters.subCategory, rarities: [...filters.rarities], min_price_credits: filters.minPriceCredits, max_price_credits: filters.maxPriceCredits, status: filters.status, smart: filters.smart, sort: filters.sort };
  return send(session, (ctx, common) =>
    track(
      "Shop Applied Filter",
      {
        ...common,
        filters: applied,
        result_count: resultCount,
      },
      ctx,
    ),
  );
}

/**
 * Sends `Shop Searched` and `Catalog Search` once per search, and `Shop Applied Filter` once per change of filters, each once the list
 * has settled. `itemIds`: the results shown. `priceMin`, `priceMax`: the range as typed, whose changes send the price events.
 */
export function useListReports(list: { query: string; settled: boolean; resultCount: number; filters: ListFilters; itemIds?: readonly string[]; priceMin?: string; priceMax?: string }): void {
  const { query, settled, resultCount, filters, priceMin = "", priceMax = "" } = list;
  const searched = useRef<string | null>(null);
  const applied = useRef<string | null>(null);
  const bounds = useRef<{ min: string; max: string } | null>(null);
  const shown = useRef(list.itemIds);
  shown.current = list.itemIds;
  const signature = JSON.stringify(filters);
  useEffect(() => {
    if (!settled) return;
    if (query && searched.current !== query) {
      void reportSearched(query, resultCount);
      void reportCatalogSearch(query, shown.current ?? []);
    }
    searched.current = query;
    // The filters the list opened with are not a change.
    if (applied.current !== null && applied.current !== signature) void reportFilterApplied(JSON.parse(signature) as ListFilters, resultCount);
    applied.current = signature;
    if (bounds.current && bounds.current.min !== priceMin) void reportPriceBoundChanged("min", priceMin);
    if (bounds.current && bounds.current.max !== priceMax) void reportPriceBoundChanged("max", priceMax);
    bounds.current = { min: priceMin, max: priceMax };
  }, [query, settled, resultCount, signature, priceMin, priceMax]);
}

export function reportOutfitViewed(outfitId: string, itemCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Outfit Viewed", { ...common, outfit_id: outfitId, item_count: itemCount }, ctx));
}

/** How many of an outfit's items went to the cart, what they cost together, and how many did not go and why. */
export type OutfitAdd = { outfitId: string; added: number; skippedInCart: number; skippedOwn: number; skippedUnavailable: number; totalCredits: number };

export function reportOutfitAddedToCart(add: OutfitAdd, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track(
      "Shop Outfit Added To Cart",
      { ...common, outfit_id: add.outfitId, items_added: add.added, items_skipped_unavailable: Math.max(0, add.skippedUnavailable), items_skipped_in_cart: add.skippedInCart, items_skipped_own: add.skippedOwn, total_credits: add.totalCredits },
      ctx,
    ),
  );
}

export function reportOutfitPublished(outfitId: string, itemCount: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Outfit Published", { ...common, outfit_id: outfitId, item_count: itemCount }, ctx));
}

/** The fitting room opened: how many items it holds, by kind, and what they cost together. */
export function reportTriedOn(room: { cartSize: number; wearables: number; emotes: number; valueCredits: number }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Tried On Outfit", { ...common, cart_size: room.cartSize, wearables: room.wearables, emotes: room.emotes, cart_value_credits: room.valueCredits }, ctx));
}

/** Sent when the switch is asked for, whatever the wallet answers. */
export function reportNetworkSwitchRequested(fromChainId: number, toChainId: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    track("Shop Network Switch Requested", { ...common, from_chain_id: fromChainId, to_chain_id: toChainId }, ctx);
    track("Change Network", { ...common, from_chain_id: fromChainId, to_chain_id: toChainId }, ctx);
  });
}

/** How the account signed in, as the web Shop has always named it: through Magic, or any other way. */
export type SignInMethod = "magic" | "wallet";

const SIGNING_IN = "shop:signing_in";

/** Marks that the visitor left the Shop to sign in, so the return can be told from a session that was already there. */
export function markShopSignIn(): void {
  try {
    if (onWebShop()) sessionStorage.setItem(SIGNING_IN, "1");
  } catch {
    // No storage: the sign-in is not reported.
  }
}

function signInMarked(): boolean {
  try {
    return sessionStorage.getItem(SIGNING_IN) === "1";
  } catch {
    return false;
  }
}

/** Whether this browser sees `account` sign in to the Shop for the first time; it is remembered from then on. */
function firstSignInHere(account: string): boolean {
  const key = `shop:seen:${account.toLowerCase()}`;
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, "1");
    return true;
  } catch {
    return false;
  }
}

/** Sends `Shop Signed In` for a marked sign-in, once the session names the account; the mark goes with it. */
export function reportSignedIn(method: SignInMethod, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    if (!ctx.userId || !signInMarked()) return;
    sessionStorage.removeItem(SIGNING_IN);
    track("Shop Signed In", { ...common, method, is_new_user: firstSignInHere(ctx.userId) }, ctx);
  });
}

let identified: string | undefined;

/** The Shop source's identify call for the signed-in account, once per page load and account. */
export function reportShopIdentity(method: SignInMethod, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx) => {
    if (!ctx.userId || identified === ctx.userId) return;
    identified = ctx.userId;
    identify(ctx.userId, { sign_in_method: method }, ctx);
  });
}

let connected: string | undefined;

/** `Connect Wallet` for the signed-in account, once per page load and account. Its address and network are not sent. */
export function reportWalletConnected(method: SignInMethod, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    if (!ctx.userId || connected === ctx.userId) return;
    connected = ctx.userId;
    if (method === "magic") track("Connect Wallet", { ...common, providerType: "magic" }, ctx);
    else track("Connect Wallet", { ...common }, ctx);
  });
}

/** Forgets which account was identified (tests). */
export function resetShopIdentityForTests(): void {
  identified = undefined;
  connected = undefined;
}

/** Identifies the account the Shop is signed in as, and reports the sign-in it came back from. `method`: null while signed out. */
export function useShopSignInReports(method: SignInMethod | null): void {
  useEffect(() => {
    if (!method) return;
    void reportShopIdentity(method)
      .then(() => reportWalletConnected(method))
      .then(() => reportSignedIn(method));
  }, [method]);
}

/** How long a sign-out waits for its report before going on without it. */
const SIGN_OUT_WAIT_MS = 1_000;

/** Sends `Shop Signed Out` while the account is still known, then runs `signOut`, which never waits long for it. */
export function reportSignedOutThen(signOut: () => void, session: Session = lookupSession): void {
  let gone = false;
  const go = () => {
    if (gone) return;
    gone = true;
    signOut();
  };
  setTimeout(go, SIGN_OUT_WAIT_MS);
  void send(session, (ctx, common) => {
    track("Shop Signed Out", { ...common }, ctx);
    track("Unified Dropdown Menu Sign Out", { ...common }, ctx);
  }).finally(go);
}

/** A NAME bought: how it was paid, whether the payment was made on another network than the NAME's, and its transaction. */
export function reportNameBought(bought: { name: string; rail: "credits" | "mana" | "mixed"; txHash: string | null }, session: Session = lookupSession): Promise<void> {
  const paymentMethod = bought.rail === "mana" ? "crypto" : bought.rail === "credits" ? "credits" : "credits_and_mana";
  return send(session, (ctx, common) => track("Buy Name Success", { ...common, name: bought.name, payment_method: paymentMethod, crossChain: bought.rail !== "mana", txHash: bought.txHash }, ctx));
}

/**
 * A NAME paid for, as a purchase: `credits` the Credits charged and `manaWei` the MANA, each null when its rail was not
 * used; `usd` what that came to. `settlement`: whether the NAME is registered yet.
 */
export function reportNamePurchased(paid: { checkoutId: string; rail: "credits" | "mana" | "mixed"; credits: number | null; manaWei: bigint | string | null; usd: number | null; txHash: string | null; settlement: "registered" | "pending" }, session: Session = lookupSession): Promise<void> {
  const line: SoldLine = { contract: "", itemId: null, tokenId: null, tradeId: null, category: "name", isSmart: false, priceCredits: paid.credits, quantity: 1, source: null, outfitId: null, priceMana: manaAmount(paid.manaWei), priceUsd: paid.usd };
  const paymentType = paid.rail === "mixed" ? "credits_and_mana" : paid.rail;
  return reportPurchaseCompleted({ checkoutId: paid.checkoutId, lines: [line], paymentType, transactionHash: paid.txHash, purchaseType: "name", valueCredits: paid.credits, valueUsd: paid.usd, settlement: paid.settlement }, session);
}

const reportedCardOrders = new Set<string>();

/** MANA bought by card and delivered, once per order. `network`: where it landed. */
export function reportManaCardPurchase(order: { id: string; amount: number | null; network: "ethereum" | "polygon"; txHash: string | null }, session: Session = lookupSession): Promise<void> {
  if (reportedCardOrders.has(order.id)) return Promise.resolve();
  reportedCardOrders.add(order.id);
  return send(session, (ctx, common) =>
    track("Purchase Complete", { ...common, id: order.id, amount: order.amount, network: order.network === "polygon" ? "MATIC" : "ETHEREUM", status: "complete", gateway: "transak", txHash: order.txHash }, ctx),
  );
}

/** Why a 3D preview stopped drawing with its first renderer: the device has no WebGL, or a renderer failed. */
export type PreviewFallbackReason = "no-webgl" | "bevy-failed" | "unity-failed";

export function reportPreviewFallback(reason: PreviewFallbackReason, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Shop Preview Renderer Fallback", { ...common, reason, preview_id: null }, ctx));
}

/** A preview's fallback report: each reason once for as long as the preview is mounted. */
export function usePreviewFallbackReport(): (reason: PreviewFallbackReason) => void {
  const told = useRef(new Set<PreviewFallbackReason>());
  return useCallback((reason) => {
    if (told.current.has(reason)) return;
    told.current.add(reason);
    void reportPreviewFallback(reason);
  }, []);
}

// The old Marketplace's events, under the names and properties it sent them with. A wallet that was one of them is left out.

/** The id an offer or a listing is on: a token's, or an item's. */
type AssetRef = { tokenId?: string | null; itemId?: string | null };

function assetRef(on: AssetRef): { tokenId: string } | { itemId: string } | Record<string, never> {
  return on.tokenId ? { tokenId: on.tokenId } : on.itemId ? { itemId: on.itemId } : {};
}

/** Wei as whole MANA, as the old events sent a price typed in a form. */
export function manaNumber(wei: bigint | string): number {
  try {
    return Number(BigInt(wei) / 10n ** 12n) / 1e6;
  } catch {
    return 0;
  }
}

/** A token put up for resale; a category the old Marketplace had no name for sends nothing. */
export function reportResalePublished(listing: { category: string; tokenId: string; priceWei: bigint | string }, session: Session = lookupSession): Promise<void> {
  const props = { category: listing.category, tokenId: listing.tokenId, price: manaNumber(listing.priceWei) };
  return send(session, (ctx, common) => {
    if (listing.category === "wearable") track("Publish Wearable", { ...common, ...props }, ctx);
    else if (listing.category === "emote") track("Publish Emote", { ...common, ...props }, ctx);
    else if (listing.category === "ens") track("Publish Ens", { ...common, ...props }, ctx);
    else if (listing.category === "estate") track("Publish Estate", { ...common, ...props }, ctx);
    else if (listing.category === "parcel") track("Publish Parcel", { ...common, ...props }, ctx);
  });
}

/** A resale listing taken down. `priceWei`: what it asked, when the page knows it. */
export function reportSaleCancelled(listing: { category: string; tokenId: string; priceWei: string | null }, session: Session = lookupSession): Promise<void> {
  const props = { category: listing.category, tokenId: listing.tokenId, price: listing.priceWei };
  return send(session, (ctx, common) => {
    if (listing.category === "wearable") track("Cancel Sale Wearable", { ...common, ...props }, ctx);
    else if (listing.category === "emote") track("Cancel Sale Emote", { ...common, ...props }, ctx);
    else if (listing.category === "ens") track("Cancel Sale Ens", { ...common, ...props }, ctx);
    else if (listing.category === "estate") track("Cancel Sale Estate", { ...common, ...props }, ctx);
    else if (listing.category === "parcel") track("Cancel Sale Parcel", { ...common, ...props }, ctx);
  });
}

/** An offer published. The bidder is not sent. */
export function reportBidPlaced(bid: AssetRef & { category: string; priceWei: bigint | string }, session: Session = lookupSession): Promise<void> {
  const props = { category: bid.category, ...assetRef(bid), price: manaNumber(bid.priceWei) };
  return send(session, (ctx, common) => {
    if (bid.category === "wearable") track("Bid Wearable", { ...common, ...props }, ctx);
    else if (bid.category === "emote") track("Bid Emote", { ...common, ...props }, ctx);
    else if (bid.category === "ens") track("Bid Ens", { ...common, ...props }, ctx);
    else if (bid.category === "estate") track("Bid Estate", { ...common, ...props }, ctx);
    else if (bid.category === "parcel") track("Bid Parcel", { ...common, ...props }, ctx);
  });
}

/** An offer as the old events named it. Its bidder and seller are not sent. */
type BidRef = AssetRef & { id: string };

export function reportBidAccepted(bid: BidRef, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Accept bid", { ...common, ...assetRef(bid), bidId: bid.id }, ctx));
}

export function reportBidCancelled(bid: BidRef, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Cancel bid", { ...common, ...assetRef(bid), bidId: bid.id }, ctx));
}

/** `price`: the offer's amount in wei, as the bid holds it. */
export function reportBidArchived(bid: BidRef & { price: string }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Archive Bid", { ...common, ...assetRef(bid), bidId: bid.id, price: bid.price }, ctx));
}

/** A wearable, emote or NAME sent to another account. The recipient is not sent. */
export function reportNftTransferred(token: { category: string; tokenId: string }, session: Session = lookupSession): Promise<void> {
  const props = { category: token.category, tokenId: token.tokenId };
  return send(session, (ctx, common) => {
    if (token.category === "wearable") track("Transfer NFT Wearable", { ...common, ...props }, ctx);
    else if (token.category === "emote") track("Transfer NFT Emote", { ...common, ...props }, ctx);
    else if (token.category === "ens") track("Transfer NFT Ens", { ...common, ...props }, ctx);
  });
}

/** A wearable's 3D preview started, on the avatar as every preview opens. */
export function reportPreviewInit(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Init Preview", { ...common, mode: "avatar" }, ctx));
}

/** `page`: the page of results asked for, the first being 1. */
export function reportLoadMore(page: number, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Load more", { ...common, page }, ctx));
}

/** A card of one of the home's rows clicked. `section`: the row. */
export function reportAssetClicked(card: { id: string; section: string }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Asset click", { ...common, id: card.id, section: card.section }, ctx));
}

export function reportPriceBoundChanged(bound: "min" | "max", value: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    if (bound === "min") track("Min Price Changed", { ...common, value }, ctx);
    else track("Max Price Changed", { ...common, value }, ctx);
  });
}

export function reportEstateSizeBoundChanged(bound: "min" | "max", value: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    if (bound === "min") track("Min Estate Size Changed", { ...common, value }, ctx);
    else track("Max Estate Size Changed", { ...common, value }, ctx);
  });
}

/** The search box's suggestions arrived. The creators found are wallets, and are not sent. */
export function reportSearchResult(found: { searchTerm: string; items: readonly string[]; collections: readonly string[] }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Search Result", { ...common, searchTerm: found.searchTerm, items: [...found.items], collections: found.collections.map((c) => c.toLowerCase()) }, ctx));
}

/** A suggestion picked: an item, a collection, or a creator, whose wallet is not sent. */
export type SearchResultClick = { searchTerm: string; position: number; itemId?: string; collection?: string };

export function reportSearchResultClicked(click: SearchResultClick, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    const row = { ...common, searchTerm: click.searchTerm, item_position: click.position };
    if (click.itemId) track("Search Result Clicked", { ...row, item_id: click.itemId }, ctx);
    else if (click.collection) track("Search Result Clicked", { ...row, collection_id: click.collection.toLowerCase() }, ctx);
    else track("Search Result Clicked", row, ctx);
  });
}

export function reportSearchAll(searchTerm: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Search all results", { ...common, searchTerm }, ctx));
}

/** A catalogue search answered: the term and the items of the page of results shown. */
export function reportCatalogSearch(search: string, itemIds: readonly string[], session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Catalog Search", { ...common, search, results: itemIds.map((id): Record<string, unknown> => ({ item_id: id })) }, ctx));
}

/** "View all" of the home's trending row. */
export function reportTrendingExplored(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Explore all trending wearables", { ...common }, ctx));
}

/** An item saved to the account's favorites, or taken out of them. `id`: the item's key, its contract and its number. */
export function reportFavoriteChanged(id: string, saved: boolean, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    const item: Record<string, unknown> = { id };
    if (saved) track("Pick Item", { ...common, item }, ctx);
    else track("Unpick Item", { ...common, item }, ctx);
  });
}

/** A favorite as its events name it. `size`: how many the list holds after the press. `source`: where it was pressed, when known. */
export type FavoritePress = { itemId: string | null; contract: string; priceCredits: number | null; category: string | null; isSmart: boolean | null; isPrimary: boolean; size: number; source?: string | null };

/** The heart pressed, signed in or not: `Shop Added To Favorites` or `Shop Removed From Favorites`, whatever the service answers. */
export function reportFavoritePressed(press: FavoritePress, saved: boolean, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    if (!saved) track("Shop Removed From Favorites", { ...common, item_id: press.itemId, source: press.source ?? null, favorites_size: press.size }, ctx);
    else
      track(
        "Shop Added To Favorites",
        {
          ...common,
          item_id: press.itemId,
          contract_address: press.contract.toLowerCase(),
          price_credits: press.priceCredits,
          price_usd: press.priceCredits === null ? null : creditsToUsd(press.priceCredits),
          category: press.category,
          is_smart: press.isSmart,
          is_primary: press.isPrimary,
          source: press.source ?? null,
          favorites_size: press.size,
        },
        ctx,
      );
  });
}

/** A list of saved items created or edited. Its owner is not sent. */
export function reportListSaved(change: "create" | "update", saved: { id: string; name: string; description?: string | null; isPrivate?: boolean }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    const list: Record<string, unknown> = { id: saved.id, name: saved.name, description: saved.description ?? null, isPrivate: saved.isPrivate ?? null };
    if (change === "create") track("Create List", { ...common, list }, ctx);
    else track("Update List", { ...common, list }, ctx);
  });
}

/** The top bar's account menu opened; `track_uuid` is one id per opening. */
export function reportAccountMenuOpened(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Unified Dropdown Menu Display", { ...common, track_uuid: freshId() }, ctx));
}

/** A MANA balance of the top bar clicked. `network`: the one that balance is on. */
export function reportBalanceClicked(network: "ethereum" | "polygon", session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Unified Dropdown Menu Balance Click", { ...common, network: network === "polygon" ? "MATIC" : "ETHEREUM" }, ctx));
}

export function reportTopBarSignIn(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Unified Dropdown Menu Sign In", { ...common }, ctx));
}

/** Buy pressed with MANA chosen, on an item (a mint) or on a token (a resale). */
export function reportPayWithManaClicked(asset: { contract: string; itemId: string | null; tokenId: string | null; category: string | null }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    track("Click on buy with crypto", { ...common, transaction_type: asset.itemId ? "mint" : "secondary", contract_address: asset.contract.toLowerCase(), token_id: asset.itemId ?? asset.tokenId, category: asset.category }, ctx);
    track("Click on Buy NFT With Crypto", { ...common }, ctx);
  });
}

export function reportBuyManaOpened(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Open BUY MANA modal", { ...common }, ctx));
}

const startedCardOrders = new Set<string>();

/** A card purchase of MANA named its order, once per order. `network`: the one it was opened on. */
export function reportManaCardPurchaseStarted(order: { id: string; network: "ethereum" | "polygon" }, session: Session = lookupSession): Promise<void> {
  if (startedCardOrders.has(order.id)) return Promise.resolve();
  startedCardOrders.add(order.id);
  return send(session, (ctx, common) => track("Purchase Started", { ...common, id: order.id, network: order.network === "polygon" ? "MATIC" : "ETHEREUM", status: "pending", gateway: "transak" }, ctx));
}

/** The NAME's purchase confirmed in its dialog. `useCredits`: Credits pay all or part of it. */
export function reportNameCheckoutClicked(name: string, useCredits: boolean, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Click checkout name", { ...common, name, payment_method: "crypto", use_credits: useCredits }, ctx));
}

export function reportAvatarNameSet(alias: string, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Set Avatar Name", { ...common, alias }, ctx));
}

/** A transaction the Shop sent was reverted. */
export function reportTransactionFailed(session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Transaction Failed", { ...common }, ctx));
}

/** A permission turned off. `type`: over MANA (`allowance`) or over items (`approval`). The account is not sent. */
export function reportUnauthorized(permission: { type: "allowance" | "approval"; contractAddress: string; authorizedAddress: string; chainId: number }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => {
    const authorization: Record<string, unknown> = { type: permission.type, contractAddress: permission.contractAddress.toLowerCase(), authorizedAddress: permission.authorizedAddress.toLowerCase(), chainId: permission.chainId };
    track("Unauthorize", { ...common, authorization }, ctx);
  });
}

/** A rental listing published or edited. `periods`: each period's days, joined by commas. `expiresAt`: epoch ms. */
export type RentalUpsert = { nftId: string; assetType: "parcel" | "estate"; rentalId: string; pricePerDay: string; operation: "create" | "edit"; periods: string; expiresAt: number };

export function reportRentalUpserted(rental: RentalUpsert, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) =>
    track("Upsert Land Rental", { ...common, nftId: rental.nftId, assetType: rental.assetType, rentalId: rental.rentalId, pricePerDay: rental.pricePerDay, operation: rental.operation, periods: rental.periods, experiesAt: rental.expiresAt }, ctx),
  );
}

export function reportRentalClaimed(rental: { nftId: string; rentalId: string }, session: Session = lookupSession): Promise<void> {
  return send(session, (ctx, common) => track("Claim Land Rental", { ...common, nftId: rental.nftId, rentalId: rental.rentalId }, ctx));
}
