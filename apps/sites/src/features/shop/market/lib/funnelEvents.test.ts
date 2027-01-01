import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCartStore } from "@shop/cart/store";
import { toFavoriteItem } from "@shop/market/lib/catalog";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { dropTrackedUser, restoreTrackedUser } from "@/core/lib/telemetry/tracked-user";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { cartLauncher } from "../../detail/purchase";
import { createFavoritesStore } from "../store/favorites";
import * as events from "./funnelEvents";
import type { FunnelLine } from "./funnelEvents";

const WALLET = `0x${"ab".repeat(20)}`;
const CONTRACT = `0x${"Cd".repeat(20)}`;
const session = async () => ({ sid: "sid-example", userId: WALLET });
const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));

function stubBrowser(path = "/shop/cart", publicEnv: Record<string, string> = { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" }) {
  const location = { href: `https://sites.example${path}`, pathname: path, search: "" };
  vi.stubGlobal("performance", { getEntriesByType: () => [] });
  vi.stubGlobal("window", { location, __DCL_PUBLIC__: publicEnv });
  vi.stubGlobal("document", { referrer: "", title: "Shop" });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0 Safari/537.36", language: "en" });
}

/** The requests that left for Segment, parsed. */
function sent(): Array<Record<string, any>> {
  return fetchMock.mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
}

/** Answers the page's own session lookup, and collects what leaves for Segment. */
function stubSessionFetch(): Array<Record<string, any>> {
  const calls: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url === "/internal/session") return Promise.resolve(Response.json({ sid: "sid-example" }));
    calls.push(JSON.parse(init.body as string));
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  return calls;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A storage that lasts one test. */
function storage() {
  const kept = new Map<string, string>();
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
}

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("localStorage", storage());
});
afterEach(() => {
  restoreTrackedUser();
  vi.unstubAllGlobals();
});

const COMMON = { is_signed_in: true, network: "polygon", app_env: "prod" };
const line = (over: Partial<FunnelLine> = {}): FunnelLine => ({ contract: CONTRACT.toLowerCase(), itemId: "7", tokenId: null, tradeId: "trade-7", category: "wearable", isSmart: false, priceCredits: 50, quantity: 1, source: "grid", outfitId: null, ...over });
const FILTERS = { category: "wearables", subCategory: null, rarities: ["epic"], minPriceCredits: 10, maxPriceCredits: null, status: "on_sale", smart: false, sort: "newest" };
const cartStart = { lines: [line({ quantity: 2 }), line({ itemId: "8", priceCredits: 30 })], checkoutSource: "cart" as const, balanceCredits: 100 };

describe("when the web Shop reports a step of a purchase", () => {
  it("should send it to the Shop's source with the wallet only as userId and what every Shop event carries", async () => {
    stubBrowser("/shop/cart");
    await events.reportCheckoutStarted(cartStart, session);
    await events.reportShopPageViewed("/shop/cart", session);
    const [body, next] = sent();
    expect(body).toMatchObject({
      type: "track",
      event: "Shop Started Checkout",
      writeKey: "shop-key-example",
      anonymousId: "sid-example",
      userId: WALLET,
      properties: { ...COMMON, checkout_source: "cart", cart_size: 2, cart_value_credits: 130, cart_value_usd: 13, has_sufficient_credits: false },
    });
    expect(body.properties.session_id).toMatch(/\S+/);
    expect(next.properties.session_id).toBe(body.properties.session_id);
    expect(JSON.stringify(body.properties)).not.toContain(WALLET);
  });

  it.each([
    ["Shop Viewed Page", () => events.reportShopPageViewed("/shop/overview", session), { page: "overview" }],
    ["Shop Viewed Item", () => events.reportItemViewed({ contract: CONTRACT, itemId: "7", tradeId: "trade-7", priceCredits: 50, category: "wearable", rarity: "epic", isSmart: false, forSale: true, isPrimary: true }, session), { item_id: "7", contract_address: CONTRACT.toLowerCase(), token_id: null, trade_id: "trade-7", price_credits: 50, price_usd: 5, rarity: "epic", category: "wearable", is_smart: false, is_primary: true, for_sale: true }],
    ["Shop Added To Cart", () => events.reportAddedToCart(line(), [line(), line({ itemId: "8", priceCredits: 30, quantity: 2 })], "grid", session), { item_id: "7", contract_address: CONTRACT.toLowerCase(), price_credits: 50, price_usd: 5, category: "wearable", is_smart: false, is_primary: true, source: "grid", cart_size: 2, cart_value_usd: 11 }],
    ["Shop Removed From Cart", () => events.reportRemovedFromCart(line(), 1, session), { item_id: "7", cart_size: 1 }],
    ["Shop Started Checkout", () => events.reportCheckoutStarted({ lines: [line()], checkoutSource: "item_page" }, session), { checkout_source: "item_page", cart_size: 1, cart_value_credits: 50, cart_value_usd: 5 }],
    ["Shop Completed Purchase", () => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [line({ quantity: 2, isSmart: true, source: "outfit", outfitId: "outfit-1" }), line({ itemId: null, tokenId: "99", isSmart: null, priceCredits: 30 })], paymentType: "credits_and_mana", transactionHash: "0xhash" }, session), {
      checkout_id: "checkout-1",
      items: [
        { item_id: "7", contract_address: CONTRACT.toLowerCase(), token_id: null, price_usd: 5, category: "wearable", is_smart: true, source: "outfit", outfit_id: "outfit-1" },
        { item_id: "7", contract_address: CONTRACT.toLowerCase(), token_id: null, price_usd: 5, category: "wearable", is_smart: true, source: "outfit", outfit_id: "outfit-1" },
        { item_id: null, contract_address: CONTRACT.toLowerCase(), token_id: "99", price_usd: 3, category: "wearable", is_smart: null, source: "grid", outfit_id: null },
      ],
      value_credits: 130, value_usd: 13, purchase_type: "item", is_primary: true, outfit_ids: ["outfit-1"], units_from_outfit: 2, payment_type: "credits_and_mana", transaction_hash: "0xhash",
    }],
    ["Shop Completed Purchase", () => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [line({ itemId: null, tokenId: "99" })], paymentType: "mana", transactionHash: null }, session), { purchase_type: "nft_resale", is_primary: false, outfit_ids: null, units_from_outfit: 0, payment_type: "mana", transaction_hash: null }],
    ["Shop Clicked Item", () => events.reportItemClicked({ contract: CONTRACT, itemId: "7", source: "trending", position: 3, priceCredits: 50 }, session), { item_id: "7", contract_address: CONTRACT.toLowerCase(), source: "trending", position: 3, price_credits: 50 }],
    ["Shop Clicked Item", () => events.reportItemClicked({ contract: CONTRACT, tokenId: "99", source: "grid", priceCredits: 0 }, session), { item_id: "99", source: "grid", position: null, price_credits: 0 }],
    ["Shop Buy Credits Prompted", () => events.reportBuyCreditsPrompted({ from: "cart_checkout", shortfall: 30, balanceCredits: 20 }, session), { from: "cart_checkout", credits_needed: 50, credits_balance: 20, shortfall: 30 }],
    ["Shop Started Buy Credits", () => events.reportBuyCreditsStarted({ usd: 10, credits: 100 }, session), { pack_usd: 10, credits: 100, provider: "stripe" }],
    ["Shop Redirected To Stripe", () => events.reportRedirectedToStripe("order-1", { usd: 10, credits: 100 }, session), { order_id: "order-1", pack_usd: 10, credits: 100 }],
    ["Shop Completed Buy Credits", () => events.reportBuyCreditsCompleted("order-1", 100, session), { order_id: "order-1", pack_usd: null, credits: 100, provider: "stripe" }],
    ["Shop Buy Credits Cancelled", () => events.reportBuyCreditsCancelled("order-1", false, session), { order_id: "order-1", provider: "stripe" }],
    ["Shop Buy Credits Cancelled", () => events.reportBuyCreditsCancelled("order-1", true, session), { order_id: "order-1", provider: "stripe", step: "grant" }],
    ["Shop Buy Credits Pending", () => events.reportBuyCreditsPending(session), { step: "grant", pack_usd: null }],
    ["Shop Listed Item", () => events.reportItemListed({ contract: CONTRACT, itemId: "7", priceCredits: 50 }, session), { item_id: "7", contract_address: CONTRACT.toLowerCase(), price_credits: 50, price_usd: 5, listing_type: "primary", is_primary: true }],
    ["Shop Listing Failed", () => events.reportListingFailed(Object.assign(new Error("declined"), { code: 4001 }), session), { listing_type: "primary", error_code: "user_rejected" }],
    ["Shop Migrated Listing", () => events.reportListingMigrated({ contract: CONTRACT, itemId: "7", priceCredits: 50 }, session), { item_id: "7", contract_address: CONTRACT.toLowerCase(), new_price_credits: 50, new_price_usd: 5 }],
    ["Shop Started Sale", () => events.reportSaleStarted({ collectionsAvailable: 3, preselected: false }, session), { source: "my_store", collections_available: 3, preselected: false }],
    ["Shop Reviewed Sale", () => events.reportSaleReviewed({ discountPct: 20, durationH: 168, capped: false }, session), { source: "my_store", discount_pct: 20, duration_h: 168, scheduled: false, capped: false }],
    ["Shop Created Sale", () => events.reportSaleCreated({ saleId: "sale-1", discountPct: 20, durationH: 168, capped: true }, session), { source: "my_store", sale_id: "sale-1", collections: 1, discount_pct: 20, duration_h: 168, scheduled: false, capped: true }],
    ["Shop Abandoned Sale", () => events.reportSaleAbandoned("review", session), { source: "my_store", last_step: "review", reason: "closed" }],
    ["Shop Transferred Item", () => events.reportItemTransferred({ contract: CONTRACT, tokenId: "99" }, session), { contract_address: CONTRACT.toLowerCase(), token_id: "99" }],
    ["Shop Searched", () => events.reportSearched("red hat", 12, session), { query: "red hat", result_count: 12 }],
    ["Shop Search Suggestion Clicked", () => events.reportSuggestionClicked({ query: " hat ", type: "item", position: 1, via: "keyboard", itemId: "item-7" }, session), { query: "hat", type: "item", item_id: "item-7", section: "items", position: 1, via: "keyboard" }],
    ["Shop Search Suggestion Clicked", () => events.reportSuggestionClicked({ query: "hat", type: "collection", position: 0, via: "click", contract: CONTRACT }, session), { type: "collection", contract_address: CONTRACT.toLowerCase(), section: "collections" }],
    ["Shop Search Suggestion Clicked", () => events.reportSuggestionClicked({ query: "hat", type: "facet", position: 0, via: "click", facetKind: "rarity", facetKey: "epic" }, session), { type: "facet", facet_kind: "rarity", facet_key: "epic", section: "facets" }],
    ["Shop Search Suggestion Clicked", () => events.reportSuggestionClicked({ query: "hat", type: "creator", position: 0, via: "click" }, session), { type: "creator", section: "creators", position: 0, via: "click" }],
    ["Shop Applied Filter", () => events.reportFilterApplied(FILTERS, 40, session), { filters: { category: "wearables", sub_category: null, rarities: ["epic"], min_price_credits: 10, max_price_credits: null, status: "on_sale", smart: false, sort: "newest" }, result_count: 40 }],
    ["Shop Outfit Viewed", () => events.reportOutfitViewed("outfit-1", 4, session), { outfit_id: "outfit-1", item_count: 4 }],
    ["Shop Outfit Added To Cart", () => events.reportOutfitAddedToCart({ outfitId: "outfit-1", added: 2, skippedInCart: 1, skippedOwn: 0, skippedUnavailable: 1, totalCredits: 80 }, session), { outfit_id: "outfit-1", items_added: 2, items_skipped_unavailable: 1, items_skipped_in_cart: 1, items_skipped_own: 0, total_credits: 80 }],
    ["Shop Outfit Published", () => events.reportOutfitPublished("outfit-1", 4, session), { outfit_id: "outfit-1", item_count: 4 }],
    ["Shop Tried On Outfit", () => events.reportTriedOn({ cartSize: 3, wearables: 2, emotes: 1, valueCredits: 130 }, session), { cart_size: 3, wearables: 2, emotes: 1, cart_value_credits: 130 }],
    ["Shop Signed In", () => (events.markShopSignIn(), events.reportSignedIn("magic", session)), { method: "magic", is_new_user: true }],
    ["Buy Name Success", () => events.reportNameBought({ name: "nacho", rail: "mana", txHash: "0xhash" }, session), { name: "nacho", payment_method: "crypto", crossChain: false, txHash: "0xhash" }],
    ["Buy Name Success", () => events.reportNameBought({ name: "nacho", rail: "mixed", txHash: null }, session), { payment_method: "credits_and_mana", crossChain: true, txHash: null }],
    ["Purchase Complete", () => events.reportManaCardPurchase({ id: "order-1", amount: 250, network: "ethereum", txHash: "0xhash" }, session), { id: "order-1", amount: 250, network: "ETHEREUM", status: "complete", gateway: "transak", txHash: "0xhash" }],
    ["Shop Preview Renderer Fallback", () => events.reportPreviewFallback("bevy-failed", session), { reason: "bevy-failed", preview_id: null }],
  ])("should send %s once with its properties, as the contract lists them", async (event, report, properties) => {
    stubBrowser();
    await report();
    const bodies = sent();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ type: "track", event, properties: { ...COMMON, ...properties } });
    expect(JSON.stringify(bodies[0]!.properties)).not.toContain(WALLET);
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, event, bodies[0]!.properties)).toEqual([]);
  });

  it.each([
    ["/shop/items", "assets"],
    ["/shop/my-items", "my_assets"],
    ["/shop/item/0xabc/7", "item"],
    ["/shop/token/0xabc/7", "item"],
    ["/shop/collection/0xabc", "collection"],
    [`/shop/items/creator/${WALLET}`, "creator"],
    ["/shop/items/outfits/outfit-1", "outfit"],
    ["/shop/outfits/outfit-1/edit", "outfit_studio"],
    ["/shop/outfits/new", "outfit_studio"],
    [`/shop/accounts/${WALLET}`, "other"],
    ["/shop", "other"],
  ])("should name the page %s as %s, never by its address", async (path, page) => {
    stubBrowser(path);
    await events.reportShopPageViewed(path, async () => ({ sid: "sid-example" }));
    const [body] = sent();
    expect(body.properties).toMatchObject({ page, is_signed_in: false });
    expect(JSON.stringify(body)).not.toContain(WALLET);
  });

  it("should send no wallet in any property", async () => {
    stubBrowser();
    await events.reportItemClicked({ contract: CONTRACT, itemId: "7", source: "grid", position: 0, priceCredits: 5 }, session);
    await events.reportSuggestionClicked({ query: "hat", type: "creator", position: 0, via: "click" }, session);
    await events.reportItemTransferred({ contract: CONTRACT, tokenId: "99" }, session);
    await events.reportItemViewed({ contract: CONTRACT, priceCredits: 5, isSmart: false, forSale: true, isPrimary: true }, session);
    for (const body of sent()) {
      expect(body.userId).toBe(WALLET);
      expect(JSON.stringify(body.properties)).not.toContain(WALLET);
      expect(Object.keys(body.properties).filter((key) => /wallet|creator|address$/.test(key) && key !== "contract_address")).toEqual([]);
    }
  });

  it("should send Shop Signed In only for a sign-in that was marked, once, and call a returning account not new", async () => {
    stubBrowser();
    await events.reportSignedIn("wallet", session);
    expect(fetchMock).not.toHaveBeenCalled();
    events.markShopSignIn();
    await events.reportSignedIn("wallet", async () => ({ sid: "sid-example" }));
    expect(fetchMock).not.toHaveBeenCalled();
    localStorage.setItem(`shop:seen:${WALLET}`, "1");
    await events.reportSignedIn("wallet", session);
    await events.reportSignedIn("wallet", session);
    expect(sent().map((body) => [body.event, body.properties.is_new_user])).toEqual([["Shop Signed In", false]]);
  });

  it("should identify the account to the Shop's source once per account, with no wallet in a trait", async () => {
    stubBrowser();
    events.resetShopIdentityForTests();
    await events.reportShopIdentity("magic", async () => ({ sid: "sid-example" }));
    await events.reportShopIdentity("magic", session);
    await events.reportShopIdentity("magic", session);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ type: "identify", writeKey: "shop-key-example", anonymousId: "sid-example", userId: WALLET, traits: { sign_in_method: "magic" } });
    expect(JSON.stringify(sent()[0]!.traits)).not.toContain(WALLET);
  });

  it("should send Purchase Complete once for an order, however many times it is read as delivered", async () => {
    stubBrowser();
    const order = { id: "order-twice", amount: 100, network: "polygon" as const, txHash: null };
    await events.reportManaCardPurchase(order, session);
    await events.reportManaCardPurchase(order, session);
    expect(sent().map((body) => [body.event, body.properties.network])).toEqual([["Purchase Complete", "MATIC"]]);
  });

  it("should sign out even when the report cannot be sent", async () => {
    stubBrowser("/account");
    const signOut = vi.fn();
    events.reportSignedOutThen(signOut, session);
    await settle();
    expect(signOut).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should send anonymously, as signed out, while a sign-out is in progress", async () => {
    stubBrowser();
    dropTrackedUser();
    await events.reportShopPageViewed("/shop/overview", session);
    expect(sent()[0]).not.toHaveProperty("userId");
    expect(sent()[0]!.properties.is_signed_in).toBe(false);
  });

  it.each([
    ["outside the website's Shop, where the in-world Shop reports its own", "/shop-native", { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" }],
    ["without the Shop's write key", "/shop/cart", { SEGMENT_WRITE_KEY: "sites-key-example" }],
  ])("should send nothing %s", async (_case, path, publicEnv) => {
    stubBrowser(path, publicEnv);
    await events.reportCheckoutStarted(cartStart, session);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should send nothing, and not throw, when the session cannot be read", async () => {
    stubBrowser();
    await expect(events.reportCheckoutStarted(cartStart, async () => null)).resolves.toBeUndefined();
    await expect(
      events.reportItemListed({ contract: CONTRACT, itemId: "7", priceCredits: 50 }, async () => {
        throw new Error("down");
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should send nothing for a listing stopped on purpose", async () => {
    stubBrowser();
    await events.reportListingFailed(Object.assign(new Error("ended"), { name: "ReviewEndedError" }), session);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("when the web Shop reports what the old Marketplace reported", () => {
  const list = { id: "list-1", name: "Hats", description: null, isPrivate: true, userAddress: WALLET };
  const bid = { id: "bid-1", tokenId: "99", price: "5000000000000000000", bidder: WALLET, seller: WALLET };
  const rental = { nftId: "parcel-1", assetType: "parcel" as const, rentalId: "rental-1", pricePerDay: "1000", operation: "create" as const, periods: "7,30", expiresAt: 1_800_000_000_000 };

  it.each([
    ["Publish Wearable", () => events.reportResalePublished({ category: "wearable", tokenId: "99", priceWei: 2_500_000_000_000_000_000n }, session), { category: "wearable", tokenId: "99", price: 2.5 }],
    ["Publish Emote", () => events.reportResalePublished({ category: "emote", tokenId: "99", priceWei: "1000000000000000000" }, session), { category: "emote", price: 1 }],
    ["Publish Ens", () => events.reportResalePublished({ category: "ens", tokenId: "99", priceWei: 10n ** 18n }, session), { category: "ens" }],
    ["Publish Estate", () => events.reportResalePublished({ category: "estate", tokenId: "99", priceWei: 10n ** 18n }, session), { category: "estate" }],
    ["Publish Parcel", () => events.reportResalePublished({ category: "parcel", tokenId: "99", priceWei: 10n ** 18n }, session), { category: "parcel" }],
    ["Cancel Sale Wearable", () => events.reportSaleCancelled({ category: "wearable", tokenId: "99", priceWei: "1000" }, session), { category: "wearable", tokenId: "99", price: "1000" }],
    ["Cancel Sale Emote", () => events.reportSaleCancelled({ category: "emote", tokenId: "99", priceWei: null }, session), { category: "emote", price: null }],
    ["Cancel Sale Ens", () => events.reportSaleCancelled({ category: "ens", tokenId: "99", priceWei: "1000" }, session), { category: "ens" }],
    ["Cancel Sale Estate", () => events.reportSaleCancelled({ category: "estate", tokenId: "99", priceWei: "1000" }, session), { category: "estate" }],
    ["Cancel Sale Parcel", () => events.reportSaleCancelled({ category: "parcel", tokenId: "99", priceWei: "1000" }, session), { category: "parcel" }],
    ["Bid Wearable", () => events.reportBidPlaced({ category: "wearable", itemId: "7", priceWei: 3n * 10n ** 18n }, session), { category: "wearable", itemId: "7", price: 3 }],
    ["Bid Emote", () => events.reportBidPlaced({ category: "emote", tokenId: "99", itemId: null, priceWei: 10n ** 18n }, session), { category: "emote", tokenId: "99" }],
    ["Bid Ens", () => events.reportBidPlaced({ category: "ens", tokenId: "99", priceWei: 10n ** 18n }, session), { category: "ens" }],
    ["Bid Estate", () => events.reportBidPlaced({ category: "estate", tokenId: "99", priceWei: 10n ** 18n }, session), { category: "estate" }],
    ["Bid Parcel", () => events.reportBidPlaced({ category: "parcel", tokenId: "99", priceWei: 10n ** 18n }, session), { category: "parcel" }],
    ["Accept bid", () => events.reportBidAccepted(bid, session), { tokenId: "99", bidId: "bid-1" }],
    ["Cancel bid", () => events.reportBidCancelled({ id: "bid-2", itemId: "7" }, session), { itemId: "7", bidId: "bid-2" }],
    ["Archive Bid", () => events.reportBidArchived(bid, session), { tokenId: "99", bidId: "bid-1", price: "5000000000000000000" }],
    ["Transfer NFT Wearable", () => events.reportNftTransferred({ category: "wearable", tokenId: "99" }, session), { category: "wearable", tokenId: "99" }],
    ["Transfer NFT Emote", () => events.reportNftTransferred({ category: "emote", tokenId: "99" }, session), { category: "emote" }],
    ["Transfer NFT Ens", () => events.reportNftTransferred({ category: "ens", tokenId: "99" }, session), { category: "ens" }],
    ["Init Preview", () => events.reportPreviewInit(session), { mode: "avatar" }],
    ["Load more", () => events.reportLoadMore(2, session), { page: 2 }],
    ["Asset click", () => events.reportAssetClicked({ id: "item-7", section: "trending" }, session), { id: "item-7", section: "trending" }],
    ["Min Price Changed", () => events.reportPriceBoundChanged("min", "10", session), { value: "10" }],
    ["Max Price Changed", () => events.reportPriceBoundChanged("max", "", session), { value: "" }],
    ["Min Estate Size Changed", () => events.reportEstateSizeBoundChanged("min", "2", session), { value: "2" }],
    ["Max Estate Size Changed", () => events.reportEstateSizeBoundChanged("max", "9", session), { value: "9" }],
    ["Search Result", () => events.reportSearchResult({ searchTerm: "hat", items: ["item-7"], collections: [CONTRACT] }, session), { searchTerm: "hat", items: ["item-7"], collections: [CONTRACT.toLowerCase()] }],
    ["Search Result Clicked", () => events.reportSearchResultClicked({ searchTerm: "hat", position: 1, itemId: "item-7" }, session), { searchTerm: "hat", item_id: "item-7", item_position: 1 }],
    ["Search Result Clicked", () => events.reportSearchResultClicked({ searchTerm: "hat", position: 0, collection: CONTRACT }, session), { collection_id: CONTRACT.toLowerCase(), item_position: 0 }],
    ["Search Result Clicked", () => events.reportSearchResultClicked({ searchTerm: "hat", position: 2 }, session), { searchTerm: "hat", item_position: 2 }],
    ["Search all results", () => events.reportSearchAll("hat", session), { searchTerm: "hat" }],
    ["Catalog Search", () => events.reportCatalogSearch("hat", ["item-7", "item-8"], session), { search: "hat", results: [{ item_id: "item-7" }, { item_id: "item-8" }] }],
    ["Explore all trending wearables", () => events.reportTrendingExplored(session), {}],
    ["Pick Item", () => events.reportFavoriteChanged("0xabc-7", true, session), { item: { id: "0xabc-7" } }],
    ["Unpick Item", () => events.reportFavoriteChanged("0xabc-7", false, session), { item: { id: "0xabc-7" } }],
    ["Create List", () => events.reportListSaved("create", list, session), { list: { id: "list-1", name: "Hats", description: null, isPrivate: true } }],
    ["Update List", () => events.reportListSaved("update", list, session), { list: { id: "list-1", name: "Hats" } }],
    ["Unified Dropdown Menu Display", () => events.reportAccountMenuOpened(session), { track_uuid: expect.stringMatching(/\S+/) }],
    ["Unified Dropdown Menu Balance Click", () => events.reportBalanceClicked("polygon", session), { network: "MATIC" }],
    ["Unified Dropdown Menu Sign In", () => events.reportTopBarSignIn(session), {}],
    ["Open BUY MANA modal", () => events.reportBuyManaOpened(session), {}],
    ["Purchase Started", () => events.reportManaCardPurchaseStarted({ id: "order-started", network: "ethereum" }, session), { id: "order-started", network: "ETHEREUM", status: "pending", gateway: "transak" }],
    ["Click checkout name", () => events.reportNameCheckoutClicked("nacho", true, session), { name: "nacho", payment_method: "crypto", use_credits: true }],
    ["Set Avatar Name", () => events.reportAvatarNameSet("nacho", session), { alias: "nacho" }],
    ["Transaction Failed", () => events.reportTransactionFailed(session), {}],
    ["Unauthorize", () => events.reportUnauthorized({ type: "allowance", contractAddress: CONTRACT, authorizedAddress: CONTRACT, chainId: 137 }, session), { authorization: { type: "allowance", contractAddress: CONTRACT.toLowerCase(), authorizedAddress: CONTRACT.toLowerCase(), chainId: 137 } }],
    ["Upsert Land Rental", () => events.reportRentalUpserted(rental, session), { nftId: "parcel-1", assetType: "parcel", rentalId: "rental-1", pricePerDay: "1000", operation: "create", periods: "7,30", experiesAt: 1_800_000_000_000 }],
    ["Claim Land Rental", () => events.reportRentalClaimed({ nftId: "parcel-1", rentalId: "rental-1" }, session), { nftId: "parcel-1", rentalId: "rental-1" }],
  ])("should send %s once under that name, with its properties and no wallet", async (event, report, properties) => {
    stubBrowser();
    await report();
    const bodies = sent();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ type: "track", event, userId: WALLET, properties });
    expect(JSON.stringify(bodies[0]!.properties)).not.toContain(WALLET);
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, event, bodies[0]!.properties)).toEqual([]);
  });

  it.each([
    ["a network switch", () => events.reportNetworkSwitchRequested(1, 137, session), ["Shop Network Switch Requested", "Change Network"], { from_chain_id: 1, to_chain_id: 137 }],
    ["a sign-out", () => new Promise<void>((resolve) => events.reportSignedOutThen(resolve, session)), ["Shop Signed Out", "Unified Dropdown Menu Sign Out"], {}],
    ["Buy pressed with MANA on a token", () => events.reportPayWithManaClicked({ contract: CONTRACT, itemId: null, tokenId: "99", category: "wearable" }, session), ["Click on buy with crypto", "Click on Buy NFT With Crypto"], {}],
  ])("should send the Shop's event and the old one for %s", async (_case, report, names, properties) => {
    stubBrowser();
    await report();
    const bodies = sent();
    expect(bodies.map((body) => body.event)).toEqual(names);
    for (const body of bodies) {
      expect(body.properties).toMatchObject({ ...COMMON, ...properties });
      expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, body.event, body.properties)).toEqual([]);
    }
  });

  it("should say whether MANA pays a mint or a resale", async () => {
    stubBrowser();
    await events.reportPayWithManaClicked({ contract: CONTRACT, itemId: "7", tokenId: null, category: "emote" }, session);
    await events.reportPayWithManaClicked({ contract: CONTRACT, itemId: null, tokenId: "99", category: "wearable" }, session);
    const clicks = sent().filter((body) => body.event === "Click on buy with crypto").map((body) => body.properties);
    expect(clicks).toMatchObject([
      { transaction_type: "mint", contract_address: CONTRACT.toLowerCase(), token_id: "7", category: "emote" },
      { transaction_type: "secondary", contract_address: CONTRACT.toLowerCase(), token_id: "99", category: "wearable" },
    ]);
  });

  it("should send Connect Wallet once per account, naming Magic and no address", async () => {
    stubBrowser();
    events.resetShopIdentityForTests();
    await events.reportWalletConnected("magic", async () => ({ sid: "sid-example" }));
    await events.reportWalletConnected("magic", session);
    await events.reportWalletConnected("wallet", session);
    expect(sent().map((body) => [body.event, body.properties.providerType])).toEqual([["Connect Wallet", "magic"]]);
    expect(JSON.stringify(sent()[0]!.properties)).not.toContain(WALLET);
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, "Connect Wallet", sent()[0]!.properties)).toEqual([]);
  });

  it("should send Purchase Started once for an order", async () => {
    stubBrowser();
    await events.reportManaCardPurchaseStarted({ id: "order-once", network: "polygon" }, session);
    await events.reportManaCardPurchaseStarted({ id: "order-once", network: "polygon" }, session);
    expect(sent().map((body) => [body.event, body.properties.network])).toEqual([["Purchase Started", "MATIC"]]);
  });

  it("should send nothing for a category the old Marketplace had no name for", async () => {
    stubBrowser();
    await events.reportResalePublished({ category: "other", tokenId: "1", priceWei: 1n }, session);
    await events.reportNftTransferred({ category: "parcel", tokenId: "1" }, session);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should send nothing outside the website's Shop", async () => {
    stubBrowser("/account");
    await events.reportAccountMenuOpened(session);
    await events.reportBalanceClicked("ethereum", session);
    await events.reportTopBarSignIn(session);
    await events.reportNetworkSwitchRequested(1, 137, session);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("when building or sending an event fails", () => {
  it("should drop what it throws", () => {
    expect(() => events.reportSafely(() => { throw new Error("broken"); })).not.toThrow();
  });

  it("should drop a rejection without leaving it unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    events.reportSafely(() => Promise.reject(new Error("broken")));
    await new Promise((done) => setTimeout(done, 0));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe("when a run of payments ends", () => {
  const group = (keyId: string, units = 1) => ({ keyId, units, lineIds: [keyId] });
  const lines = new Map([
    ["a", line({ quantity: 2 })],
    ["b", line({ itemId: "8", priceCredits: 30 })],
  ]);
  const failed = (kind: string, topUp?: unknown) => ({ status: "failed", failure: { kind }, ...(topUp ? { topUp } : {}) });

  it.each([
    ["a refusal", { a: failed("refused") }, "Shop Purchase Failed", { step: "submit", error_code: "refused", value_usd: 13, cart_size: 3, partial: false }],
    ["a revert beside a wallet decline", { a: failed("rejected"), b: failed("reverted") }, "Shop Purchase Failed", { error_code: "reverted" }],
    ["an error of another kind", { a: failed("timeout") }, "Shop Purchase Failed", { error_code: "unknown" }],
    ["only a wallet decline, after part of it was bought", { a: failed("rejected"), b: { status: "confirmed" } }, "Shop Purchase Cancelled", { step: "submit", error_code: "user_rejected", value_usd: 10, cart_size: 3, partial: true }],
  ])("should send one event for %s", async (_case, results, event, properties) => {
    stubBrowser();
    const calls = stubSessionFetch();
    events.reportPurchaseOutcome([group("a", 2), group("b")], results, lines, "checkout-1");
    await settle();
    await settle();
    const reverted = Object.values(results).some((r) => (r as { failure?: { kind: string } }).failure?.kind === "reverted");
    expect(calls.map((c) => c.event)).toEqual(reverted ? [event, "Transaction Failed"] : [event]);
    expect(calls[0]).toMatchObject({ type: "track", event, properties: { ...properties, checkout_id: "checkout-1" } });
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, event, calls[0]!.properties)).toEqual([]);
  });

  it.each([
    ["every payment went through", { a: { status: "confirmed" }, b: { status: "confirmed" } }],
    ["the Credits balance was short", { a: failed("refused", { requiredCents: 2, balanceCents: 1 }) }],
    ["a payment is still pending", { a: { status: "pending" } }],
  ])("should send nothing when %s", async (_case, results) => {
    stubBrowser();
    events.reportPurchaseOutcome([group("a"), group("b")], results, lines);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should name the payment by the methods used", () => {
    expect(events.paymentTypeOf(["credits"])).toBe("credits");
    expect(events.paymentTypeOf(["mana", "mana"])).toBe("mana");
    expect(events.paymentTypeOf(["credits", "mana"])).toBe("credits_and_mana");
  });
});

describe("when a purchase is reported", () => {
  const sentProperties = async (report: () => Promise<void>) => {
    stubBrowser();
    await report();
    const [body] = sent();
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, body!.event, body!.properties)).toEqual([]);
    return body!;
  };

  it("should send a NAME as Shop Completed Purchase with one name item, what each rail charged and its transaction", async () => {
    const body = await sentProperties(() => events.reportNamePurchased({ checkoutId: "checkout-1", rail: "mixed", credits: 30, manaWei: 70n * 10n ** 18n, usd: 3, txHash: "0xname", settlement: "pending" }, session));
    expect(body.event).toBe("Shop Completed Purchase");
    expect(body.properties).toMatchObject({
      checkout_id: "checkout-1",
      items: [{ item_id: null, contract_address: null, token_id: null, price_usd: 3, price_mana: 70, category: "name", is_smart: false }],
      purchase_type: "name", is_primary: true, payment_type: "credits_and_mana", value_credits: 30, value_usd: 3, value_mana: 70, transaction_hash: "0xname", settlement: "pending", partial: false,
    });
  });

  it("should send a sale in MANA with its MANA and its dollars", async () => {
    const sold = events.tokenLine({ contract: CONTRACT, tokenId: "99", category: "parcel", priceWei: 1500n * 10n ** 18n, usd: 450.5 });
    const body = await sentProperties(() => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [sold], paymentType: "mana", transactionHash: "0xland" }, session));
    expect(body.properties).toMatchObject({ items: [{ token_id: "99", category: "parcel", price_mana: 1500, price_usd: 450.5 }], value_mana: 1500, value_usd: 450.5, value_credits: null, purchase_type: "nft_resale", payment_type: "mana", transaction_hash: "0xland" });
  });

  it("should send what is not known of a sale in MANA as null, never as 0", async () => {
    const sold = events.tokenLine({ contract: CONTRACT, tokenId: "99", category: "estate", priceWei: null });
    const body = await sentProperties(() => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [sold], paymentType: "mana", transactionHash: null }, session));
    expect(body.properties).toMatchObject({ items: [{ price_mana: null, price_usd: null }], value_mana: null, value_usd: null, value_credits: null });
  });

  it("should send no MANA amount for a purchase paid with Credits alone", async () => {
    const body = await sentProperties(() => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [line()], paymentType: "credits", transactionHash: "0xhash" }, session));
    expect(body.properties).toMatchObject({ value_credits: 50, value_usd: 5, value_mana: null, partial: false, settlement: null });
  });

  it.each([
    ["the relay sent it", true, true],
    ["the buyer's wallet sent it", false, false],
    ["who sent it is not known", undefined, null],
  ])("should send no_crypto_step on a purchase paid with Credits when %s", async (_case, noCryptoStep, sent) => {
    const body = await sentProperties(() => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [line()], paymentType: "credits", transactionHash: "0xhash", noCryptoStep }, session));
    expect(body.properties.no_crypto_step).toBe(sent);
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, "Shop Completed Purchase", body.properties)).toEqual([]);
  });

  it("should send no no_crypto_step on a purchase that MANA paid, in whole or in part", async () => {
    for (const paymentType of ["mana", "credits_and_mana"] as const) {
      fetchMock.mockClear();
      const body = await sentProperties(() => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [line()], paymentType, transactionHash: "0xhash", noCryptoStep: true }, session));
      expect(body.properties).not.toHaveProperty("no_crypto_step");
      expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, "Shop Completed Purchase", body.properties)).toEqual([]);
    }
  });

  it("should price a cart line at the quote its payment settled", () => {
    const cartLine = { asset: { chainId: 137, contract: CONTRACT, token: { kind: "token" as const, tokenId: "99" } }, listing: {}, display: { name: "Jacket" }, provenance: {}, quantity: 1, seen: null };
    expect(events.soldLineOf(cartLine as never, { method: "mana", amount: 2_300n * 10n ** 15n, usdCents: 115 } as never)).toMatchObject({ priceCredits: null, priceMana: 2.3, priceUsd: 1.15 });
    expect(events.soldLineOf(cartLine as never, { method: "mana", amount: 2_300n * 10n ** 15n } as never)).toMatchObject({ priceMana: 2.3, priceUsd: null });
    expect(events.soldLineOf(cartLine as never, { method: "credits", quoted: 115 } as never)).toMatchObject({ priceCredits: 12 });
  });

  it("should send an item page's checkout with an empty value while its price is not known", async () => {
    const body = await sentProperties(() => events.reportCheckoutStarted({ lines: [line({ priceCredits: null })], checkoutSource: "item_page" }, session));
    expect(body.properties).toMatchObject({ checkout_source: "item_page", cart_size: 1, cart_value_credits: null, cart_value_usd: null });
  });

  it.each([
    ["a wallet decline", Object.assign(new Error("declined"), { code: 4001 }), "Shop Purchase Cancelled", "user_rejected"],
    ["any other failure", Object.assign(new Error("reverted"), { name: "TxRevertedError" }), "Shop Purchase Failed", "tx_reverted"],
  ])("should send a token's purchase stopped by %s as %s", async (_case, error, event, code) => {
    const body = await sentProperties(() => events.reportPurchaseStopped(error, session, "checkout-1"));
    expect(body).toMatchObject({ event, properties: { checkout_id: "checkout-1", step: "submit", error_code: code, value_usd: null, cart_size: 1, partial: false } });
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, event, body.properties)).toEqual([]);
  });

  it("should send a token's purchase that ended with the id of its confirmation", async () => {
    const body = await sentProperties(() => events.reportPurchaseEnded("reverted", session, "checkout-1"));
    expect(body.properties).toMatchObject({ checkout_id: "checkout-1", error_code: "reverted" });
  });

  it("should name each confirmation with an id that no other has and that holds nothing of the buyer", () => {
    const ids = [events.newCheckoutId(), events.newCheckoutId()];
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) expect(id.toLowerCase()).not.toContain(WALLET.slice(2));
  });

  it("should send whether a cart line is smart as the cart kept it, and null when it kept nothing", async () => {
    const held = { asset: { chainId: 137, contract: CONTRACT, token: { kind: "item" as const, itemId: "7" } }, listing: {}, provenance: {}, quantity: 1, seen: null };
    const smart = events.funnelLineOf({ ...held, display: { name: "Jacket", category: "wearable", priceCredits: 50, isSmart: true } } as never);
    const unknown = events.funnelLineOf({ ...held, display: { name: "Jacket", category: "wearable", priceCredits: 50 } } as never);
    const body = await sentProperties(() => events.reportPurchaseCompleted({ checkoutId: "checkout-1", lines: [smart, unknown], paymentType: "credits", transactionHash: "0xhash" }, session));
    expect(body.properties.items.map((item: { is_smart: unknown }) => item.is_smart)).toEqual([true, null]);
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, "Shop Completed Purchase", body.properties)).toEqual([]);
  });
});

describe("when a report must leave before the page does", () => {
  it("should wait for the report, and go on without it after a second", async () => {
    vi.useFakeTimers();
    try {
      let left = false;
      let late = false;
      let release: () => void = () => {};
      void events.sentBeforeLeaving(new Promise<void>((resolve) => (release = resolve))).then(() => (left = true));
      void events.sentBeforeLeaving(new Promise<void>(() => {})).then(() => (late = true));
      await vi.advanceTimersByTimeAsync(500);
      expect([left, late]).toEqual([false, false]);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect([left, late]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(500);
      expect(late).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("when the heart of an item is pressed", () => {
  const item = { id: "i", key: `${CONTRACT.toLowerCase()}-7`, name: "Hat", thumbnail: "", contractAddress: CONTRACT, itemId: "7", rarity: "epic", category: "wearable", chainId: 137, creator: "", isOnSale: true, available: 1, priceCredits: 50, isSmart: true };

  it("should send Shop Added To Favorites and Shop Removed From Favorites on the press, signed out too", async () => {
    stubBrowser("/shop/items");
    const calls = stubSessionFetch();
    const store = createFavoritesStore(() => ({}) as never);
    store.reloadFor(null);
    void store.toggle(item, "grid");
    await settle();
    await settle();
    expect(calls.map((c) => c.event)).toEqual(["Shop Added To Favorites"]);
    expect(calls[0]!.properties).toMatchObject({ item_id: "7", contract_address: CONTRACT.toLowerCase(), price_credits: 50, price_usd: 5, category: "wearable", is_smart: true, is_primary: true, source: "grid", favorites_size: 1 });
    void store.toggle(item);
    await settle();
    await settle();
    expect(calls.map((c) => c.event)).toEqual(["Shop Added To Favorites", "Shop Removed From Favorites"]);
    expect(calls[1]!.properties).toMatchObject({ item_id: "7", source: null, favorites_size: 0 });
    for (const call of calls) expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, call.event, call.properties)).toEqual([]);
  });

  it("should send is_smart as null for an item saved before the flag was kept", async () => {
    stubBrowser("/shop/items");
    const calls = stubSessionFetch();
    const store = createFavoritesStore(() => ({}) as never);
    store.reloadFor(null);
    const { isSmart: _isSmart, ...old } = item;
    void store.toggle(old, "grid");
    await settle();
    await settle();
    expect(calls[0]!.properties).toMatchObject({ item_id: "7", is_smart: null });
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, calls[0]!.event, calls[0]!.properties)).toEqual([]);
  });

  it("should read whether a catalogue row is a smart wearable", () => {
    const row = { id: "i", name: "Hat", thumbnail: "", contractAddress: CONTRACT, itemId: "7", rarity: "epic", category: "wearable", chainId: 137, creator: "", isOnSale: true, available: 1, priceCredits: 50 };
    expect(toFavoriteItem({ ...row, data: { wearable: { isSmart: true } } } as never).isSmart).toBe(true);
    expect(toFavoriteItem({ ...row, data: { wearable: { isSmart: false } } } as never).isSmart).toBe(false);
    expect(toFavoriteItem({ ...row, category: "emote", data: { emote: {} } } as never).isSmart).toBe(false);
  });
});

describe("when a page puts an item in the cart", () => {
  const added = { asset: { chainId: 137, contract: CONTRACT, token: { kind: "item" as const, itemId: "7" } }, listing: { tradeId: "trade-7" }, display: { name: "Jacket", thumbnail: "", href: "/shop/item/x/7", category: "wearable", priceCredits: 50 } };

  it("should send Shop Added To Cart once for the add, and nothing for a token the cart already held", async () => {
    stubBrowser("/shop/item/x/7");
    const calls = stubSessionFetch();
    const cart = createCartStore({ storage: () => null });
    cart.scopeTo(WALLET);
    const drawer = { added: vi.fn(), open: vi.fn() };
    const launch = cartLauncher(cart, drawer as never);
    launch({ line: added as never, method: null, offer: null, intent: "add" }, () => {});
    await settle();
    await settle();
    expect(calls.map((c) => c.event)).toEqual(["Shop Added To Cart"]);
    expect(calls[0]!.properties).toMatchObject({ item_id: "7", contract_address: CONTRACT.toLowerCase(), price_credits: 50, price_usd: 5, category: "wearable", is_primary: true, source: "item_detail", cart_size: 1, cart_value_usd: 5 });
    launch({ line: added as never, method: null, offer: null, intent: "buy" }, () => {});
    await settle();
    await settle();
    expect(calls).toHaveLength(1);
  });
});
