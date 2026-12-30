import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCartStore } from "@shop/cart/store";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { dropTrackedUser, restoreTrackedUser } from "@/core/lib/telemetry/tracked-user";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { cartLauncher } from "../../detail/purchase";
import {
  paymentTypeOf,
  reportAddedToCart,
  reportBuyCreditsCancelled,
  reportBuyCreditsCompleted,
  reportBuyCreditsPending,
  reportBuyCreditsPrompted,
  reportBuyCreditsStarted,
  reportCheckoutStarted,
  reportFilterApplied,
  reportItemClicked,
  reportItemListed,
  reportItemTransferred,
  reportItemViewed,
  reportListingFailed,
  reportListingMigrated,
  reportNetworkSwitchRequested,
  reportOutfitAddedToCart,
  reportOutfitPublished,
  reportOutfitViewed,
  reportPurchaseCompleted,
  reportPurchaseOutcome,
  reportRedirectedToStripe,
  reportRemovedFromCart,
  reportSaleAbandoned,
  reportSaleCreated,
  reportSaleReviewed,
  reportSaleStarted,
  reportSearched,
  reportShopPageViewed,
  reportSuggestionClicked,
  reportTriedOn,
} from "./funnelEvents";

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

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  restoreTrackedUser();
  vi.unstubAllGlobals();
});

describe("when the web Shop reports a step of a purchase", () => {
  it("should send it to the Shop's source under the in-world Shop's name, with the wallet only as userId", async () => {
    stubBrowser("/shop/cart");
    await reportCheckoutStarted({ cartSize: 3, paymentType: "credits", checkoutSource: "cart" }, session);
    const [body] = sent();
    expect(body).toMatchObject({
      type: "track",
      event: "Shop Started Checkout",
      writeKey: "shop-key-example",
      anonymousId: "sid-example",
      userId: WALLET,
      properties: { cart_size: 3, payment_type: "credits", checkout_source: "cart" },
    });
    expect(JSON.stringify(body.properties)).not.toContain(WALLET);
  });

  it.each([
    ["Shop Viewed Page", () => reportShopPageViewed("/shop/overview", session), { page: "/shop/overview" }],
    ["Shop Viewed Item", () => reportItemViewed({ contract: CONTRACT, itemId: "7", category: "wearable", rarity: "epic", forSale: true, isPrimary: true }, session), { contract_address: CONTRACT.toLowerCase(), item_id: "7", category: "wearable", rarity: "epic", for_sale: true, is_primary: true }],
    ["Shop Added To Cart", () => reportAddedToCart({ contract: CONTRACT, itemId: "7", category: "wearable" }, 2, "add_to_cart", session), { contract_address: CONTRACT.toLowerCase(), item_id: "7", category: "wearable", cart_size: 2, source: "add_to_cart" }],
    ["Shop Removed From Cart", () => reportRemovedFromCart({ contract: CONTRACT, itemId: "7" }, 1, session), { contract_address: CONTRACT.toLowerCase(), item_id: "7", cart_size: 1 }],
    ["Shop Completed Purchase", () => reportPurchaseCompleted({ itemsCount: 2, paymentType: "credits_and_mana", checkoutSource: "buy_now" }, session), { items_count: 2, payment_type: "credits_and_mana", checkout_source: "buy_now" }],
    ["Shop Clicked Item", () => reportItemClicked({ contract: CONTRACT, itemId: "7", source: "trending", position: 3 }, session), { contract_address: CONTRACT.toLowerCase(), item_id: "7", source: "trending", position: 3 }],
    ["Shop Clicked Item", () => reportItemClicked({ contract: CONTRACT, source: "grid" }, session), { contract_address: CONTRACT.toLowerCase(), item_id: "", source: "grid", position: null }],
    ["Shop Buy Credits Prompted", () => reportBuyCreditsPrompted("cart_checkout", session), { from: "cart_checkout" }],
    ["Shop Started Buy Credits", () => reportBuyCreditsStarted(session), { provider: "stripe" }],
    ["Shop Redirected To Stripe", () => reportRedirectedToStripe(session), {}],
    ["Shop Completed Buy Credits", () => reportBuyCreditsCompleted(session), { provider: "stripe" }],
    ["Shop Buy Credits Cancelled", () => reportBuyCreditsCancelled(false, session), { provider: "stripe" }],
    ["Shop Buy Credits Cancelled", () => reportBuyCreditsCancelled(true, session), { provider: "stripe", step: "grant" }],
    ["Shop Buy Credits Pending", () => reportBuyCreditsPending(session), { step: "grant" }],
    ["Shop Listed Item", () => reportItemListed({ contract: CONTRACT, itemId: "7" }, session), { contract_address: CONTRACT.toLowerCase(), item_id: "7", listing_type: "primary", is_primary: true }],
    ["Shop Listing Failed", () => reportListingFailed(Object.assign(new Error("declined"), { code: 4001 }), session), { listing_type: "primary", error_code: "user_rejected" }],
    ["Shop Migrated Listing", () => reportListingMigrated({ contract: CONTRACT, itemId: "7" }, session), { contract_address: CONTRACT.toLowerCase(), item_id: "7" }],
    ["Shop Started Sale", () => reportSaleStarted(true, session), { source: "my_store", preselected: true }],
    ["Shop Reviewed Sale", () => reportSaleReviewed({ discountPct: 20, durationH: 168, capped: false }, session), { source: "my_store", discount_pct: 20, duration_h: 168, scheduled: false, capped: false }],
    ["Shop Created Sale", () => reportSaleCreated({ saleId: "sale-1", discountPct: 20, durationH: 168, capped: true }, session), { source: "my_store", sale_id: "sale-1", collections: 1, discount_pct: 20, duration_h: 168, scheduled: false, capped: true }],
    ["Shop Abandoned Sale", () => reportSaleAbandoned("review", session), { source: "my_store", last_step: "review", reason: "closed" }],
    ["Shop Transferred Item", () => reportItemTransferred(CONTRACT, session), { contract_address: CONTRACT.toLowerCase() }],
    ["Shop Searched", () => reportSearched(12, session), { result_count: 12 }],
    ["Shop Search Suggestion Clicked", () => reportSuggestionClicked({ type: "item", position: 1, via: "keyboard", contract: CONTRACT, itemId: "7" }, session), { type: "item", section: "items", position: 1, via: "keyboard", contract_address: CONTRACT.toLowerCase(), item_id: "7", facet_kind: "", facet_key: "" }],
    ["Shop Search Suggestion Clicked", () => reportSuggestionClicked({ type: "creator", position: 0, via: "click" }, session), { type: "creator", section: "creators", position: 0, via: "click", contract_address: "", item_id: "" }],
    ["Shop Applied Filter", () => reportFilterApplied({ category: "wearables", subCategory: null, rarities: ["epic"], status: "on_sale", smart: false, sort: "newest" }, 40, session), { filters: { category: "wearables", sub_category: "", rarities: ["epic"], status: "on_sale", smart: false, sort: "newest" }, result_count: 40 }],
    ["Shop Outfit Viewed", () => reportOutfitViewed("outfit-1", 4, session), { outfit_id: "outfit-1", item_count: 4 }],
    ["Shop Outfit Added To Cart", () => reportOutfitAddedToCart({ outfitId: "outfit-1", added: 2, skippedInCart: 1, skippedOwn: 0, skippedUnavailable: 1 }, session), { outfit_id: "outfit-1", items_added: 2, items_skipped_in_cart: 1, items_skipped_own: 0, items_skipped_unavailable: 1 }],
    ["Shop Outfit Published", () => reportOutfitPublished("outfit-1", 4, session), { outfit_id: "outfit-1", item_count: 4 }],
    ["Shop Tried On Outfit", () => reportTriedOn({ cartSize: 3, wearables: 2, emotes: 1 }, session), { cart_size: 3, wearables: 2, emotes: 1 }],
    ["Shop Network Switch Requested", () => reportNetworkSwitchRequested(1, 137, session), { from_chain_id: 1, to_chain_id: 137 }],
  ])("should send %s once with its properties, as the contract lists them", async (event, report, properties) => {
    stubBrowser();
    await report();
    const bodies = sent();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ type: "track", event, properties });
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, event, bodies[0]!.properties)).toEqual([]);
  });

  it("should leave the wallet out of a page name that holds one", async () => {
    stubBrowser(`/shop/accounts/${WALLET}`);
    await reportShopPageViewed(`/shop/accounts/${WALLET}`, async () => ({ sid: "sid-example" }));
    const [body] = sent();
    expect(body.properties.page).toBe("/shop/accounts/:address");
    expect(JSON.stringify(body)).not.toContain(WALLET);
  });

  it("should send anonymously while a sign-out is in progress", async () => {
    stubBrowser();
    dropTrackedUser();
    await reportShopPageViewed("/shop/overview", session);
    expect(sent()[0]).not.toHaveProperty("userId");
  });

  it.each([
    ["outside the website's Shop, where the in-world Shop reports its own", "/shop-native", { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" }],
    ["without the Shop's write key", "/shop/cart", { SEGMENT_WRITE_KEY: "sites-key-example" }],
  ])("should send nothing %s", async (_case, path, publicEnv) => {
    stubBrowser(path, publicEnv);
    await reportCheckoutStarted({ cartSize: 1, paymentType: "mana", checkoutSource: "cart" }, session);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should send nothing, and not throw, when the session cannot be read", async () => {
    stubBrowser();
    await expect(reportCheckoutStarted({ cartSize: 1, paymentType: "mana", checkoutSource: "cart" }, async () => null)).resolves.toBeUndefined();
    await expect(
      reportCheckoutStarted({ cartSize: 1, paymentType: "mana", checkoutSource: "cart" }, async () => {
        throw new Error("down");
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("when the web Shop reports an action outside a purchase", () => {
  it("should send no wallet, price or token id in any property", async () => {
    stubBrowser();
    await reportItemClicked({ contract: CONTRACT, itemId: "7", source: "grid", position: 0 }, session);
    await reportSuggestionClicked({ type: "creator", position: 0, via: "click" }, session);
    await reportItemTransferred(CONTRACT, session);
    for (const body of sent()) {
      expect(body.userId).toBe(WALLET);
      expect(JSON.stringify(body.properties)).not.toContain(WALLET);
      expect(Object.keys(body.properties).filter((key) => /price|usd|credits|token_id|wallet|creator/.test(key))).toEqual([]);
    }
  });

  it("should send nothing for a listing stopped on purpose", async () => {
    stubBrowser();
    await reportListingFailed(Object.assign(new Error("ended"), { name: "ReviewEndedError" }), session);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should send nothing, and not throw, when the session cannot be read", async () => {
    stubBrowser();
    await expect(
      reportItemListed({ contract: CONTRACT, itemId: "7" }, async () => {
        throw new Error("down");
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("when a run of payments ends", () => {
  const group = (keyId: string, method: "credits" | "mana", units = 1) => ({ keyId, units, key: { method } });
  const failed = (kind: string, topUp?: unknown) => ({ status: "failed", failure: { kind }, ...(topUp ? { topUp } : {}) });

  it.each([
    ["a refusal", { a: failed("refused") }, "Shop Purchase Failed", { error_code: "refused", step: "purchase", cart_size: 3, payment_type: "credits_and_mana", checkout_source: "cart" }],
    ["a revert beside a wallet decline", { a: failed("rejected"), b: failed("reverted") }, "Shop Purchase Failed", { error_code: "reverted" }],
    ["only a wallet decline", { a: failed("rejected"), b: { status: "confirmed" } }, "Shop Purchase Cancelled", { step: "purchase", cart_size: 3, payment_type: "credits_and_mana", checkout_source: "cart" }],
  ])("should send one event for %s", async (_case, results, event, properties) => {
    stubBrowser();
    const calls = stubSessionFetch();
    reportPurchaseOutcome([group("a", "credits", 2), group("b", "mana")], results, "cart");
    await settle();
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ type: "track", event, properties });
    expect(validateEventAgainst(generatedContract as unknown as TelemetryContract, event, calls[0]!.properties)).toEqual([]);
  });

  it.each([
    ["every payment went through", { a: { status: "confirmed" }, b: { status: "confirmed" } }],
    ["the Credits balance was short", { a: failed("refused", { requiredCents: 2, balanceCents: 1 }) }],
    ["a payment is still pending", { a: { status: "pending" } }],
  ])("should send nothing when %s", async (_case, results) => {
    stubBrowser();
    reportPurchaseOutcome([group("a", "credits"), group("b", "mana")], results, "cart");
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("should name the payment by the methods used", () => {
    expect(paymentTypeOf(["credits"])).toBe("credits");
    expect(paymentTypeOf(["mana", "mana"])).toBe("mana");
    expect(paymentTypeOf(["credits", "mana"])).toBe("credits_and_mana");
  });
});

describe("when a page puts an item in the cart", () => {
  const line = { asset: { chainId: 137, contract: CONTRACT, token: { kind: "item" as const, itemId: "7" } }, display: { name: "Jacket", thumbnail: "", href: "/shop/item/x/7", category: "wearable" } };

  it("should send Shop Added To Cart once for the add, and nothing for a token the cart already held", async () => {
    stubBrowser("/shop/item/x/7");
    const calls = stubSessionFetch();
    const cart = createCartStore({ storage: () => null });
    cart.scopeTo(WALLET);
    const drawer = { added: vi.fn(), open: vi.fn() };
    const launch = cartLauncher(cart, drawer as never);
    launch({ line: line as never, method: null, offer: null, intent: "add" }, () => {});
    await settle();
    await settle();
    expect(calls.map((c) => c.event)).toEqual(["Shop Added To Cart"]);
    expect(calls[0]!.properties).toMatchObject({ contract_address: CONTRACT.toLowerCase(), item_id: "7", category: "wearable", cart_size: 1, source: "add_to_cart" });
    launch({ line: line as never, method: null, offer: null, intent: "buy" }, () => {});
    await settle();
    await settle();
    expect(calls).toHaveLength(1);
  });
});
