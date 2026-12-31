// @vitest-environment jsdom
import "../test-setup";

import { focusManager } from "@tanstack/react-query";
import { setShopClient } from "@shop/api/document-client";
import { setRpcTransport } from "../market/lib/rpc";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { buyTradeWithMana, executeLegacyOrder } from "../market/purchase/executeOrder";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { bid } from "../market/fixtures";
import { reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "../market/store/cancelledOffers";

import { GeneralMana, GeneralPolygonMana } from "@dcl/one-ui";
import { shopCart } from "@dcl/one-ui/apps/shop/wallet-account";
import { invalidateShopQueries, peekShopQuery, primeShopQuery } from "@shop/discovery/queryCache";
import { landNetwork } from "@shop/land/contracts";
import { COLLECTION, COLLECTION_META, CREATOR, ITEM_ID, ITEM_META, L1_MINT, PRIMARY_WEARABLE, RESALE_WEARABLE, tokenNft, RESELLER, STORE_EMOTE, ShopHarness, TOKEN_ID, catalogClient, catalogTransport, catalogRow, defaultAnswers, fixtureHost, type CatalogAnswers, type CatalogScenario, type SessionKind } from "../discovery/fixtures";
import { cartLineId } from "@shop/cart/store";
import type { TransportRequest } from "@shop/api/signer";
import { encodeTokenId, itemIdFromTokenId } from "@shop/detail/lib/token-id";
import { createShopClient, type ShopClient } from "@play/shop/api";
import { BOOK } from "@shop/payment/fixtures";
import { fixtureOfferSource, type OfferScenario } from "./fixtures";
import { ItemDetailRoute } from "./ItemDetail";
import { resetBuyNowCarts } from "./components/BuyModal";
import { serverOffer } from "@shop/payment/fixtures";
import { tokenAsset } from "@shop/model/asset";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { soldCollections } from "@shop/market/lib/sendable";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { bindBuyNowTopUp, stashBuyNowTopUp, takeBuyNowReturn } from "../credits/returns";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Routes, useNavigate } from "react-router";
import { decodeFunctionData, type Hex } from "viem";
import { ERC20_ABI, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import { TRADE_ASSET } from "../market/lib/trades";
import { fakeChain, fakeWallet, heldBy, orderedBy } from "../market/testing";
import { marketplaceOn } from "../market/testing-flags";
import { confirmBought, confirmItemListed, confirmMinted, startBuying, purchasesChangeHands, resetConfirmedForTests } from "../market/lib/confirmed-sales";
import { decodeTokenId } from "@shop/detail/lib/token-id";
import { markListingCancelled } from "../market/lib/dead-listings";
import { patchManageCaches } from "../seller/lib/manage-cache";
import type { EvmAddress } from "@shop/model/address";
import { itemAsset, type AssetId } from "@shop/model/asset";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { setShopChainReader } from "@/data/lib/shop/checkout/chain/rpc";
import { batchAuthorization, createFakeChain, resaleTrade } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { createDemo } from "../checkout/demo";
import { ShopServicesProvider } from "../checkout/services";
// The purchase's network (the item and token routes at an address Ethereum and Polygon share).
import { formatMana, type ManaWei } from "@shop/model/money";
import * as catalogFixtures from "../discovery/fixtures";
import { storeMint, wearableResale, web3 } from "@shop/payment/fixtures";
import { setSplitPaymentForTests } from "@shop/payment/present";
import { purchaseKey } from "../market/ethereum/venue";
import TokenBid from "../market/pages/TokenBid";
import { liveResolvers, purchaseTargetFor, resolveLine } from "@dcl/one-ui/apps/shop/checkout/purchase/cart";
import type { OfferSource } from "@shop/checkout/offer-source";
import { offerQuote, offerSettlementKey } from "@shop/model/purchase";
import { unifiedListingToItem } from "@shop/discovery/api";
import { reportItemViewed } from "../market/lib/funnelEvents";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
  invalidateShopQueries();
  shopCart.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The buyer's wallet holds enough MANA on Ethereum for what the test sells, until the test ends. */
function manaOnEthereum(account: string) {
  const chain = createFakeChain();
  chain.manaBalances.set(`1:${account}`, 10n ** 24n);
  setShopChainReader(chain);
  onTestFinished(() => setShopChainReader(null));
}

function itemPage(opts: { session?: SessionKind; scenario?: CatalogScenario; overrides?: CatalogAnswers; offers?: OfferScenario; itemId?: string; host?: ReturnType<typeof fixtureHost>; remoteFlags?: Record<string, boolean> | null; search?: string; state?: unknown; manaHeld?: boolean } = {}) {
  const page = (
    <ShopHarness
      path="/shop/item/:contractAddress/:itemId"
      entry={{ pathname: `/shop/item/${COLLECTION}/${opts.itemId ?? ITEM_ID}`, search: opts.search ?? "", state: opts.state }}
      session={opts.session ?? "web3"}
      scenario={opts.scenario}
      overrides={opts.overrides}
      offers={opts.offers ? fixtureOfferSource(opts.offers) : undefined}
      host={opts.host}
      remoteFlags={opts.remoteFlags}
    >
      <ItemDetailRoute />
    </ShopHarness>
  );
  return render(opts.manaHeld === undefined ? page : <ShopManaHeldContext.Provider value={opts.manaHeld}>{page}</ShopManaHeldContext.Provider>);
}

function tokenPage(opts: { session?: SessionKind; offers?: OfferScenario; host?: ReturnType<typeof fixtureHost>; client?: ShopClient; tokenId?: string; state?: unknown; overrides?: CatalogAnswers; remoteFlags?: Record<string, boolean> | null; contract?: string } = {}) {
  return render(
    <ShopHarness
      path="/shop/token/:contractAddress/:tokenId"
      entry={{ pathname: `/shop/token/${opts.contract ?? COLLECTION}/${opts.tokenId ?? TOKEN_ID}`, state: opts.state }}
      session={opts.session ?? "web3"}
      offers={opts.offers ? fixtureOfferSource(opts.offers) : undefined}
      host={opts.host}
      client={opts.client}
      overrides={opts.overrides}
      remoteFlags={opts.remoteFlags}
    >
      <ItemDetailRoute />
    </ShopHarness>,
  );
}

const capability = vi.hoisted(() => ({ on: false }));
const ensRecord = vi.hoisted(() => ({ now: "taken", asked: [] as unknown[] }));
vi.mock("./lib/useNameRecord", () => ({ useNameRecord: (name: unknown) => (ensRecord.asked.push(name), { record: name ? ensRecord.now : "reading", checking: false, check: () => {}, took: () => {} }) }));
vi.mock("../market/components/TakeRecordDialog", () => ({ default: ({ item }: { item: { name: string } }) => <div data-testid="take-record">{item.name}</div> }));
const ethereumPay = vi.hoisted(() => ({ props: null as object | null }));
// The wallet's purchases, as they are unless a test says how one ends.
vi.mock("../market/purchase/executeOrder", async (original) => {
  const actual = await original<typeof import("../market/purchase/executeOrder")>();
  return { ...actual, buyTradeWithMana: vi.fn(actual.buyTradeWithMana), executeLegacyOrder: vi.fn(actual.executeLegacyOrder) };
});
vi.mock("./components/EthereumPay", () => ({
  default: (props: { open: boolean }) => {
    ethereumPay.props = props;
    return props.open ? <div data-testid="ethereum-pay" /> : <span data-testid="ethereum-following" />;
  },
}));
vi.mock("@/features/shop/market/ethereum/capability", () => ({ useEthereumByEmail: () => capability.on, holdWallet: () => {}, ethereumWalletNow: () => null }));

vi.mock("../market/lib/funnelEvents", async (original) => {
  const actual = await original<typeof import("../market/lib/funnelEvents")>();
  return { ...actual, reportItemViewed: vi.fn(async () => {}) };
});
describe("the item route (a collection item, sold by its creator)", () => {
  it("should report the item's view once, after its sale is read", async () => {
    vi.mocked(reportItemViewed).mockClear();
    itemPage({ offers: { kind: "storeMint" } });
    await screen.findByTestId("cta-buy-now");
    expect(vi.mocked(reportItemViewed).mock.calls).toEqual([[{ contract: PRIMARY_WEARABLE.contractAddress.toLowerCase(), itemId: PRIMARY_WEARABLE.itemId, category: PRIMARY_WEARABLE.category, rarity: "epic", tokenId: undefined, tradeId: "trade-primary-7", priceCredits: 12, isSmart: false, forSale: true, isPrimary: true }]]);
  });

  it("should not report a view while the item is still loading", async () => {
    vi.mocked(reportItemViewed).mockClear();
    itemPage({ scenario: "loading" });
    await act(async () => {});
    expect(reportItemViewed).not.toHaveBeenCalled();
  });

  it.each([
    ["fewer copies left than its rarity allows", 10, "Stock 10/1,000", "Epic rarity — only 1,000 will ever exist"],
    ["more, as its collection set its own number", 100_000, "Stock 100,000", null],
  ])("should never give a total smaller than what is left: %s", async (_, available, text, tip) => {
    const row = { ...PRIMARY_WEARABLE, available };
    itemPage({ overrides: { "/v3/catalog/unified": () => ({ data: [row], total: 1 }), "/v3/catalog/shop": () => ({ data: [row], total: 1 }) } });
    await waitFor(() => expect(screen.getByTestId("detail-stock").textContent!.trim()).toBe(text));
    fireEvent.mouseEnter(screen.getByTestId("detail-rarity-link"));
    const said = await screen.findByRole("tooltip");
    if (tip) expect(said).toHaveTextContent(tip);
    else expect(said).not.toHaveTextContent(/will ever exist/);
  });

  it("loading: the preview and the info column hold skeletons", async () => {
    itemPage({ scenario: "loading" });
    await act(async () => {});
    expect(document.querySelector(".shop-pdp[data-route]")).toBeTruthy();
    const placeholder = screen.getByLabelText("Loading preview");
    expect(placeholder.getAttribute("aria-busy")).toBe("true");
    // The preview box reserves the geometry; the placeholder carries no styling of its own.
    expect(placeholder.parentElement).toBe(screen.getByTestId("item-preview"));
    expect(placeholder.getAttribute("class")).toBeNull();
  });

  it("web3: the item, its stock and upstream's two CTAs; how to pay is Buy now's dialog, never a choice on the page", async () => {
    itemPage({ offers: { kind: "storeMint" } });
    expect(await screen.findByRole("heading", { level: 1, name: "Nacho Hat" })).toBeTruthy();
    expect(screen.getByTestId("detail-rarity-link").getAttribute("href")).toBe("/shop/items?rarities=epic");
    expect(await screen.findByTestId("detail-stock")).toHaveTextContent("Stock 10/1,000");
    expect(screen.getByTestId("detail-utility")).toHaveTextContent("Glows at night");
    expect(await screen.findByTestId("cta-buy-now")).toHaveTextContent("Buy now");
    expect(screen.getByTestId("cta-add-to-cart")).toBeTruthy();
    expect(screen.queryByTestId("pay-credits")).toBeNull();
    expect(screen.queryByTestId("pay-mana")).toBeNull();
    fireEvent.click(screen.getByTestId("cta-buy-now"));
    const dialog = await screen.findByTestId("buy-modal");
    expect(dialog).toHaveAccessibleName("Buy Item — Nacho Hat");
    await waitFor(() => expect(dialog.querySelector("[data-phase]")?.getAttribute("data-phase")).not.toBe("loading"));
    expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("Nacho Hat");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("buy-modal")).toBeNull();
  });

  it("draws the collection line with the page item's own picture on its rarity's glow", async () => {
    // Cards load https pictures only, so the item's rows carry one here in place of the fixture's inline SVG.
    const picture = "https://peer.example/item-7.png";
    const withPicture = (answer: unknown) => {
      const page = answer as { data: { itemId?: string; thumbnail?: string }[] };
      return { ...page, data: page.data.map((row) => ({ ...row, thumbnail: picture })) };
    };
    const answers = defaultAnswers();
    itemPage({
      offers: { kind: "storeMint" },
      overrides: {
        "/v3/catalog/unified": (url: URL) => withPicture(answers["/v3/catalog/unified"]!(url)),
        "/v1/items": (url: URL) => withPicture(answers["/v1/items"]!(url)),
      },
    });
    const line = await screen.findByRole("link", { name: "Collection Nacho Collection" });
    expect(line.getAttribute("href")).toBe(`/shop/collection/${COLLECTION}`);
    const thumb = line.querySelector("[data-rarity]");
    expect(thumb?.getAttribute("data-rarity")).toBe("epic");
    await waitFor(() => expect(thumb?.querySelector("img")?.getAttribute("src")).toBe(picture));
  });

  it("links the gender tag to the catalogue's body shape filter, with its own hint", async () => {
    itemPage({ offers: { kind: "storeMint" } });
    const link = await screen.findByTestId("detail-gender-link");
    expect(link.getAttribute("href")).toBe("/shop/items?category=wearable&bodyShape=unisex");
    expect(link).toHaveAttribute("title", "Browse Unisex wearables");
  });

  it("draws the collection picture on the gray glow for a rarity it has no colour for", async () => {
    const answers = defaultAnswers();
    const oddRarity = (answer: unknown) => {
      const page = answer as { data: { rarity?: string }[] };
      return { ...page, data: page.data.map((row) => ({ ...row, rarity: "special" })) };
    };
    itemPage({
      offers: { kind: "storeMint" },
      overrides: {
        "/v3/catalog/unified": (url: URL) => oddRarity(answers["/v3/catalog/unified"]!(url)),
        "/v1/items": (url: URL) => oddRarity(answers["/v1/items"]!(url)),
      },
    });
    const line = await screen.findByRole("link", { name: "Collection Nacho Collection" });
    expect(line.querySelector("[data-rarity]")).toBeNull();
  });

  it("opens the rarity hint on hover and dismisses it with Escape", async () => {
    itemPage({ offers: { kind: "storeMint" } });
    const link = await screen.findByRole("link", { name: /^epic$/i });
    fireEvent.mouseEnter(link);
    const hint = await screen.findByRole("tooltip");
    expect(link).toHaveAccessibleDescription(hint.textContent!);
    expect(link).toHaveAccessibleName(/^epic$/i);
    fireEvent.keyDown(link, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(link).not.toHaveAttribute("aria-describedby");
  });

  it("Listings says its read failed, with a retry, rather than that no copy is on sale", async () => {
    onTestFinished(marketplaceOn());
    let ordersUp = false;
    const listed = vi.fn(() => {
      if (!ordersUp) throw new Error("listings down");
      return { data: [], total: 0, singleCopy: null, soleSeller: null };
    });
    const overrides: CatalogAnswers = { "/v3/catalog/item-listings": listed };
    itemPage({ offers: { kind: "storeMint" }, overrides });
    const activity = await screen.findByTestId("item-activity");
    expect((await within(activity).findByRole("alert")).textContent).toContain("This page could not be loaded.");
    expect(activity.textContent).not.toContain("There are no listings yet");
    const readsBefore = listed.mock.calls.length;
    ordersUp = true;
    fireEvent.click(within(activity).getByRole("button", { name: "Try again" }));
    expect(await within(activity).findByText("There are no listings yet")).toBeTruthy();
    expect(within(activity).queryByRole("alert")).toBeNull();
    expect(listed).toHaveBeenCalledTimes(readsBefore + 1);
  });

  it("lists the item's resales as MANA-only offers, never with their feed credit figure", async () => {
    onTestFinished(marketplaceOn());
    itemPage({ offers: { kind: "storeMint" } });
    // Figma pdp-activity, Listings: one row a resale, its MANA price and Buy to the copy's page.
    const activity = await screen.findByTestId("item-activity");
    expect(within(activity).getByRole("tab", { name: "Listings" })).toHaveAttribute("aria-selected", "true");
    const rows = await within(activity).findAllByTestId("activity-listing");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("MANA");
    expect(activity.textContent).not.toMatch(/Credit/);
    expect(within(rows[0]!).getByTestId("activity-buy").getAttribute("href")).toBe(`/shop/token/${COLLECTION}/${TOKEN_ID}`);
    expect(within(activity).getByText("Showing 1-1 of 1")).toBeTruthy();
  });

  it("an item whose only listing is a resale is not for sale here without the Marketplace, and never asks for it", async () => {
    const asked: (string | null)[] = [];
    const resaleOnly: CatalogAnswers = {
      "/v3/catalog/unified": (url: URL) => {
        const listingType = url.searchParams.get("listingType");
        asked.push(listingType);
        const rows = listingType && listingType !== "secondary" ? [] : [RESALE_WEARABLE];
        return { data: rows, total: rows.length };
      },
    };
    for (const session of ["web2", "web3"] as const) {
      asked.length = 0;
      invalidateShopQueries();
      const view = itemPage({ session, overrides: resaleOnly, offers: { kind: "resale" } });
      expect(await screen.findByTestId("detail-not-for-sale")).toBeTruthy();
      const info = screen.getByRole("img", { name: "Availability information" });
      expect(info).toHaveAttribute("aria-description", "This item isn't listed for sale right now. Get notified when it becomes available.");
      expect(screen.queryByTestId("price-mana")).toBeNull();
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((t) => t === "primary")).toBe(true);
      view.unmount();
    }

    // A web3 session with the rollout on sees the resale as the item's offer.
    onTestFinished(marketplaceOn());
    invalidateShopQueries();
    itemPage({ session: "web3", overrides: resaleOnly, offers: { kind: "resale" } });
    expect(await screen.findByTestId("price-mana")).toBeTruthy();
    // Figma pdp-buy-section, type=secondary: no creator's sale, so the panel says so over the resale and its resellers.
    expect(screen.getByTestId("resale-status").textContent).toContain("Not for Sale");
    expect(screen.getByTestId("item-price").closest(".shop-pay__row")?.textContent).toContain("Resale price");
    expect(screen.getByTestId("resale-mana")).toHaveAttribute("aria-description", "A resale is paid in MANA, Decentraland's currency, on Polygon.");
    // The item's offer here is one owner's copy: no cart, as on that copy's own page.
    expect(screen.queryByTestId("cta-add-to-cart")).toBeNull();
    expect(screen.getByTestId("view-resellers").textContent).toBe("View all resellers");
    expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    // View all resellers scrolls to the resellers' list, under the Shop's pinned bars rather than behind them.
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    onTestFinished(() => scrollTo.mockRestore());
    fireEvent.click(screen.getByTestId("view-resellers"));
    expect(within(await screen.findByTestId("item-activity")).getByRole("tab", { name: "Listings" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" })));
    // A visitor who asks for reduced motion lands on the list at once.
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)", media: query, addEventListener: () => undefined, removeEventListener: () => undefined }),
    });
    onTestFinished(() => void Reflect.deleteProperty(window, "matchMedia"));
    scrollTo.mockClear();
    fireEvent.click(screen.getByTestId("view-resellers"));
    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "auto" })));
  });

  it("an item the creator sold out of, listed only as a resale: the resale panel says Sold out, never Out of stock", async () => {
    // A resale row has no stock of its own, so the page reads the creator's from the item's metadata: sold out here.
    const soldOutResale: CatalogAnswers = {
      "/v3/catalog/unified": (url: URL) => {
        const listingType = url.searchParams.get("listingType");
        const rows = listingType && listingType !== "secondary" ? [] : [RESALE_WEARABLE];
        return { data: rows, total: rows.length };
      },
      "/v1/items": { data: [{ ...ITEM_META, available: "0" }], total: 1 },
    };
    // The metadata read is held, so the page first draws the resale with no creator's stock known yet.
    let releaseMeta = (): void => undefined;
    const metaHeld = new Promise<void>((r) => (releaseMeta = r));
    const held: CatalogAnswers = { ...soldOutResale, "/v1/items": async () => (await metaHeld, soldOutResale["/v1/items"]) };
    onTestFinished(marketplaceOn());
    itemPage({ session: "web3", overrides: held, offers: { kind: "resale" } });
    // Figma pdp-buy-section, type=secondary: the panel over the resale, with the creator's "Sold out" beside "Not for Sale".
    expect(await screen.findByTestId("price-mana")).toBeTruthy();
    expect(screen.getByTestId("payment-panel")).toBeTruthy();
    expect(screen.getByTestId("resale-status").textContent).not.toContain("Sold out");
    // Once the metadata lands with the creator's stock at 0, the panel stays and says Sold out.
    releaseMeta();
    await waitFor(() => expect(screen.getByTestId("resale-status").textContent).toContain("Sold out"));
    expect(screen.getByTestId("payment-panel")).toBeTruthy();
    expect(screen.getByTestId("resale-status").textContent).toContain("Not for Sale");
    expect(screen.getByTestId("cta-buy")).toHaveAccessibleName("Buy with MANA");
    expect(screen.getByTestId("view-resellers")).toBeTruthy();
    // The resale is bought, not the creator's stock: no "Stock 0/N" row and no Not-for-Sale section with Out of stock.
    expect(screen.queryByTestId("detail-stock")).toBeNull();
    expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    expect(screen.queryByTestId("out-of-stock")).toBeNull();
  });

  it("a web3 visitor keeps the creator's price on screen while the rollout answers and the wider read lands", async () => {
    let answerFlags = (_on: boolean): void => undefined;
    const flags = new Promise<Response>((resolve) => (answerFlags = (on) => resolve(Response.json({ flags: { "dapps-shop-marketplace-features": on }, variants: {} }))));
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (String(input).endsWith("/dapps.json") ? flags : Promise.resolve(new Response("[]", { status: 200 })))));
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const wider: (string | null)[] = [];
    const answers = defaultAnswers();
    const listing: CatalogAnswers = {
      "/v3/catalog/unified": async (url: URL) => {
        if (url.searchParams.get("itemId") && !url.searchParams.get("listingType")) {
          wider.push(url.searchParams.get("itemId"));
          await held;
        }
        return answers["/v3/catalog/unified"]!(url);
      },
    };
    itemPage({ session: "web3", overrides: listing, offers: { kind: "storeMint" }, remoteFlags: null });
    expect(await screen.findByTestId("detail-stock")).toHaveTextContent("Stock 10/1,000");
    await act(async () => answerFlags(true));
    await waitFor(() => expect(wider.length).toBeGreaterThan(0));
    // The wider read is still out: the primary answer stays, never "Not for Sale".
    expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    expect(screen.getByTestId("detail-stock")).toHaveTextContent("Stock 10/1,000");
    await act(async () => release());
    expect(await screen.findAllByTestId("activity-listing")).not.toHaveLength(0);
  });

  it("the related rail asks for primary sales only without the Marketplace", async () => {
    const asked: (string | null)[] = [];
    const related: CatalogAnswers = {
      "/v3/catalog/related": (url: URL) => {
        asked.push(url.searchParams.get("listingType"));
        return { data: [] };
      },
    };
    const view = itemPage({ session: "web2", overrides: related, offers: { kind: "storeMint" } });
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    expect(asked.every((t) => t === "primary")).toBe(true);
    view.unmount();

    onTestFinished(marketplaceOn());
    asked.length = 0;
    invalidateShopQueries();
    itemPage({ session: "web3", overrides: related, offers: { kind: "storeMint" } });
    await waitFor(() => expect(asked).toContain(null));
  });

  it("an Ethereum item's related rail reads its anchor on Ethereum", async () => {
    const networks: (string | null)[] = [];
    const overrides: CatalogAnswers = {
      "/v1/items": { data: [{ ...ITEM_META, name: L1_MINT.name, urn: undefined, chainId: 1, network: "ETHEREUM" }], total: 1 },
      "/v3/catalog/related": (url: URL) => {
        networks.push(url.searchParams.get("network"));
        return { data: [] };
      },
    };
    itemPage({ session: "web2", itemId: L1_MINT.itemId!, overrides });
    expect(await screen.findByRole("heading", { level: 1, name: L1_MINT.name })).toBeTruthy();
    await waitFor(() => expect(networks.length).toBeGreaterThan(0));
    expect(networks).toEqual(networks.map(() => "ETHEREUM"));
  });

  it("a Polygon item at an address Ethereum shares: its rail reads Polygon's anchor and keeps Ethereum's item at the same contract and ID", async () => {
    const networks: (string | null)[] = [];
    const ethereumTwin = { ...PRIMARY_WEARABLE, tradeId: "trade-ethereum-7", name: "Nacho Hat on Ethereum", network: "ETHEREUM", chainId: 1 };
    const overrides: CatalogAnswers = {
      "/v3/catalog/related": (url: URL) => {
        networks.push(url.searchParams.get("network"));
        return { data: [ethereumTwin] };
      },
    };
    itemPage({ session: "web2", overrides, offers: { kind: "storeMint" } });
    const rail = await screen.findByTestId("detail-rail");
    expect(await within(rail).findByText("Nacho Hat on Ethereum")).toBeTruthy();
    expect(networks.length).toBeGreaterThan(0);
    expect(networks).toEqual(networks.map(() => "MATIC"));
  });

  it("an Ethereum listing whose metadata read finds its Polygon twin: the rail still reads Ethereum's anchor", async () => {
    // The metadata read names no network, and the fixture's answers item 3 with a Polygon row (chain 137).
    const networks: (string | null)[] = [];
    const overrides: CatalogAnswers = {
      "/v3/catalog/related": (url: URL) => {
        networks.push(url.searchParams.get("network"));
        return { data: [] };
      },
    };
    itemPage({ session: "web2", itemId: L1_MINT.itemId!, overrides });
    expect(await screen.findByRole("heading", { level: 1, name: L1_MINT.name })).toBeTruthy();
    await waitFor(() => expect(networks.length).toBeGreaterThan(0));
    expect(networks).toEqual(networks.map(() => "ETHEREUM"));
  });

  it("an item only its metadata names, by network and with no chain: the rail reads that network, not the placeholder's", async () => {
    const networks: (string | null)[] = [];
    const overrides: CatalogAnswers = {
      "/v3/catalog/unified": () => ({ data: [], total: 0 }),
      "/v1/items": { data: [{ ...ITEM_META, name: "Name-only Boots", urn: undefined, chainId: undefined, network: "ETHEREUM" }], total: 1 },
      "/v3/catalog/related": (url: URL) => {
        networks.push(url.searchParams.get("network"));
        return { data: [] };
      },
    };
    itemPage({ session: "web2", overrides });
    expect(await screen.findByRole("heading", { level: 1, name: "Name-only Boots" })).toBeTruthy();
    await waitFor(() => expect(networks.length).toBeGreaterThan(0));
    expect(networks).toEqual(networks.map(() => "ETHEREUM"));
  });

  it("the rail's related read waits while the page's placeholder is all it has", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const answers = defaultAnswers();
    const networks: (string | null)[] = [];
    const creatorReads: string[] = [];
    const overrides: CatalogAnswers = {
      "/v3/catalog/unified": async (url: URL) => {
        await held;
        return answers["/v3/catalog/unified"]!(url);
      },
      "/v1/items": async (url: URL) => {
        await held;
        return answers["/v1/items"]!(url);
      },
      "/v3/catalog/items": (url: URL) => {
        if (url.searchParams.get("creator")) creatorReads.push(url.searchParams.get("creator")!);
        return answers["/v3/catalog/items"]!(url);
      },
      "/v3/catalog/related": (url: URL) => {
        networks.push(url.searchParams.get("network"));
        return { data: [] };
      },
    };
    itemPage({ session: "web2", itemId: L1_MINT.itemId!, overrides });
    // The collection and creator tiers settle on the collection's own creator; the item's rows are still out.
    await waitFor(() => expect(creatorReads.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(networks).toEqual([]);
    await act(async () => release());
    await waitFor(() => expect(networks.length).toBeGreaterThan(0));
    expect(networks).toEqual(networks.map(() => "ETHEREUM"));
  });

  /** The item page with its collection's items held back, the collection's size as given, and what was asked of the catalogue. */
  function heldCollection(size: number | undefined) {
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const asked: string[] = [];
    const sibling = { ...catalogRow(STORE_EMOTE), itemId: "8", name: "Sibling Hat" };
    const others = Array.from({ length: 3 }, (_, i) => ({ ...catalogRow(STORE_EMOTE), contractAddress: `0x${String(i + 1).repeat(40)}`, name: `Creator's hat ${i + 1}` }));
    itemPage({
      session: "web2",
      offers: { kind: "storeMint" },
      overrides: {
        "/v1/collections": { data: [{ ...COLLECTION_META, size }], total: 1 },
        "/v3/catalog/items": async (url: URL) => {
          asked.push(url.searchParams.get("creator") ? "creator" : "collection");
          if (url.searchParams.get("creator")) return { data: others, total: others.length };
          await held;
          return { data: [sibling], total: 1 };
        },
        "/v3/catalog/related": () => {
          asked.push("related");
          return { data: [] };
        },
      },
    });
    return { asked, release: () => act(async () => release()) };
  }

  it("the rail of a small collection asks for its creator's other items with the collection's, and draws the collection's first", async () => {
    const { asked, release } = heldCollection(2);
    await waitFor(() => expect(asked).toContain("creator"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    // Nothing is drawn that the collection's items would push aside, and the last read still waits to be needed.
    expect(screen.queryByTestId("detail-rail")).toBeNull();
    expect(asked).not.toContain("related");
    await release();
    const rail = await screen.findByTestId("detail-rail");
    const text = rail.textContent ?? "";
    expect(text.indexOf("Sibling Hat")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Creator's hat 1")).toBeGreaterThan(text.indexOf("Sibling Hat"));
    await waitFor(() => expect(asked).toContain("related"));
    expect(asked.filter((read) => read === "creator")).toHaveLength(1);
  });

  it.each([
    ["one that fills the rail by itself", 16],
    ["one whose size isn't known", undefined],
  ])("the rail of a large collection waits for its items before it asks for the creator's: %s", async (_which, size) => {
    const { asked, release } = heldCollection(size);
    await waitFor(() => expect(asked).toContain("collection"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(asked).toEqual(["collection"]);
    await release();
    await waitFor(() => expect(asked).toContain("creator"));
  });

  /** Opens Buy now's dialog and waits for it to settle on a screen. */
  async function openBuyNow() {
    fireEvent.click(await screen.findByTestId("cta-buy-now"));
    const dialog = await screen.findByTestId("buy-modal");
    await waitFor(() => expect(dialog.querySelector("[data-phase]")?.getAttribute("data-phase")).not.toBe("loading"));
    return dialog;
  }

  describe("opened by the item's creator", () => {
    const BUYS = ["cta-buy-now", "cta-buy", "cta-add-to-cart", "cta-top-up", "cta-connect", "cta-sign-in", "buy-bar", "cta-make-offer"];
    const nothingToBuy = () => BUYS.forEach((id) => expect(screen.queryByTestId(id), id).toBeNull());
    const actions = () => screen.getByTestId("own-item-actions");
    /** The Builder's record of the item, `minted` of its 1,000 copies made. */
    const record = (minted: number, up = () => true) =>
      vi.stubGlobal("fetch", async (url: string) => {
        const { pathname } = new URL(String(url), "http://x");
        if (!pathname.includes("/builder-api/v1/")) return Response.json([]);
        if (!up()) return new Response("busy", { status: 503 });
        if (pathname.endsWith("/collections")) return Response.json({ data: [{ id: "col-1", name: "Nacho Collection", contract_address: COLLECTION, is_published: true, is_approved: true }] });
        return Response.json({ data: [{ id: "i7", collection_id: "col-1", blockchain_item_id: ITEM_ID, name: "Nacho Hat", rarity: "epic", total_supply: minted, is_published: true, is_approved: true }] });
      });
    const reads = (row: () => object | null): CatalogAnswers => ({ "/v3/catalog/unified": () => (row() ? { data: [row()], total: 1 } : { data: [], total: 0 }) });
    afterEach(() => act(() => resetConfirmedForTests()));

    it.each(["web2", "web3"] as const)("should show its price and stock, and take it off sale or issue copies in place of buying: %s", async (session) => {
      record(990);
      itemPage({ offers: { kind: "storeMint" }, host: fixtureHost(session, CREATOR) });
      expect(await screen.findByTestId("own-item-issue")).toHaveTextContent("Issue copies");
      expect(within(actions()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Edit price", "Remove from sale", "Issue copies"]);
      expect(screen.getByTestId("item-price")).toHaveTextContent(/\d/);
      expect(screen.getByTestId("detail-stock")).toHaveTextContent("Stock 10/1,000");
      expect(screen.queryByRole("radio")).toBeNull();
      expect(screen.queryByTestId("payment-outage")).toBeNull();
      nothingToBuy();
      fireEvent.click(screen.getByTestId("own-item-remove"));
      expect(await screen.findByTestId("remove-item")).toHaveAccessibleName(/^Remove from sale\?/);
    });

    it("should edit its price from the one on the page, and only once its record is read", async () => {
      let up = false;
      record(990, () => up);
      const wallet = { request: async () => [CREATOR] } as never;
      itemPage({ offers: { kind: "storeMint" }, host: { ...fixtureHost("web3", CREATOR), provider: () => wallet } });
      expect(await screen.findByTestId("own-item-edit")).toBeDisabled();
      expect(screen.getByTestId("own-item-remove")).toBeEnabled();
      up = true;
      fireEvent.click(await within(actions()).findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getByTestId("own-item-edit")).toBeEnabled());
      expect(screen.getByTestId("item-price")).toHaveTextContent("12");
      // The dialog shows the price while it still reads the listing.
      setShopClient({ market: { trade: () => new Promise(() => {}) } } as never);
      onTestFinished(() => setShopClient(null));
      fireEvent.click(screen.getByTestId("own-item-edit"));
      expect(await screen.findByRole("dialog", { name: "Edit price" })).toBeInTheDocument();
      expect(screen.getByLabelText("Price")).toHaveValue("12");
    });

    it("should edit the listing's own price while a discount runs, not the discounted one", async () => {
      record(990);
      const row = { ...PRIMARY_WEARABLE, priceCredits: 80, compareAtCredits: 100, saleEndsAt: Math.floor(Date.now() / 1000) + 86_400 };
      const wallet = { request: async () => [CREATOR] } as never;
      itemPage({ overrides: { ...reads(() => row), [`/v1/trades/${row.tradeId}`]: () => new Promise(() => {}) }, host: { ...fixtureHost("web3", CREATOR), provider: () => wallet }, remoteFlags: { "dapps-shop-creator-sales": true } });
      await waitFor(() => expect(screen.getByTestId("own-item-edit")).toBeEnabled());
      expect(screen.getByTestId("item-price")).toHaveTextContent("80");
      fireEvent.click(screen.getByTestId("own-item-edit"));
      await screen.findByRole("dialog", { name: "Edit price" });
      expect(screen.getByLabelText("Price")).toHaveValue("100");
    });

    it.each([["answers", false], ["never answered", true]])("should keep an open dialog when its listing is taken down and the reads that would name the item fail: its record %s", async (_, unnamed) => {
      record(990);
      let down = false;
      const row = { ...PRIMARY_WEARABLE };
      const listings = vi.fn(() => {
        if (down) throw new Error("listings down");
        return row;
      });
      const wallet = { request: async () => [CREATOR] } as never;
      const itemRecord = unnamed ? { "/v1/items": () => { throw new Error("items down"); } } : {};
      itemPage({ overrides: { ...reads(listings), ...itemRecord, [`/v1/trades/${row.tradeId}`]: () => new Promise(() => {}) }, host: { ...fixtureHost("web3", CREATOR), provider: () => wallet } });
      await screen.findByTestId("own-item-edit");
      await waitFor(() => expect(screen.getByTestId("own-item-edit")).toBeEnabled());
      fireEvent.click(screen.getByTestId("own-item-edit"));
      const dialog = await screen.findByRole("dialog", { name: "Edit price" });
      fireEvent.change(screen.getByLabelText("Price"), { target: { value: "30" } });
      // The page reads its listing again, and can't.
      down = true;
      listings.mockClear();
      act(() => primeShopQuery(["another read"], null));
      await waitFor(() => expect(listings).toHaveBeenCalled());
      act(() => markListingCancelled(new QueryClient(), row.tradeId!));
      await waitFor(() => expect(screen.getByTestId("item-price")).toHaveTextContent("—"));
      expect(dialog).toBeInTheDocument();
      expect(screen.getByLabelText("Price")).toHaveValue("30");
      // Closed, the page is back to what its reads say.
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByTestId("own-item-actions")).toBeNull());
    });

    it("should put it up for sale when it isn't, once its record is read", async () => {
      let up = false;
      record(990, () => up);
      itemPage({ overrides: reads(() => null), host: fixtureHost("web3", CREATOR) });
      expect(await screen.findByTestId("own-item-list")).toHaveTextContent("Put up for sale");
      expect(screen.getByTestId("own-item-list")).toBeDisabled();
      expect(screen.getByTestId("detail-not-for-sale")).toBeInTheDocument();
      up = true;
      fireEvent.click(await within(actions()).findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getByTestId("own-item-list")).toBeEnabled());
      nothingToBuy();
      fireEvent.click(screen.getByTestId("own-item-list"));
      expect(await screen.findByRole("dialog", { name: /^Publish “Nacho Hat”/ })).toBeInTheDocument();
    });

    it("should still take it off sale with no copies left, and issue none", async () => {
      record(1000);
      const row = { ...PRIMARY_WEARABLE, available: 0 };
      itemPage({ overrides: { ...reads(() => row), "/v1/items": () => ({ data: [{ ...ITEM_META, available: "0" }], total: 1 }) }, host: fixtureHost("web3", CREATOR) });
      expect(await screen.findByTestId("own-item-remove")).toBeEnabled();
      await act(async () => {});
      expect(screen.queryByTestId("own-item-issue")).toBeNull();
      expect(screen.getByTestId("item-price")).toHaveTextContent("12");
      expect(screen.getByTestId("detail-stock")).toHaveTextContent("Stock 0/1,000Out of stock");
      expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
      nothingToBuy();
    });

    it.each([
      ["MANA", { source: "legacy", manaWei: "4000000000000000000" }],
      ["an old store price", { source: "legacy", acquisition: "store", tradeId: null, manaWei: "4000000000000000000" }],
    ])("should send a sale in %s to its collection, not manage it here", async (_, sold) => {
      record(990);
      itemPage({ overrides: reads(() => ({ ...PRIMARY_WEARABLE, ...sold })), host: fixtureHost("web3", CREATOR) });
      await waitFor(() => expect(screen.getByTestId("own-item-manage")).toHaveAttribute("href", "/create/collections/col-1"));
      expect(within(actions()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Issue copies"]);
      nothingToBuy();
    });

    it("should still sell them another person's resale of it, with their own actions under it", async () => {
      onTestFinished(marketplaceOn());
      record(990);
      itemPage({ offers: { kind: "resale" }, overrides: reads(() => ({ ...RESALE_WEARABLE, itemId: ITEM_ID })), host: fixtureHost("web3", CREATOR) });
      expect(await screen.findByTestId("cta-buy")).toHaveTextContent("Buy with MANA");
      expect(await screen.findByTestId("own-item-list")).toHaveTextContent("Put up for sale");
    });

    it("should show the sale just made, and the one just taken off, before the Shop's reads have them", async () => {
      record(990);
      let row: object | null = null;
      itemPage({ overrides: reads(() => row), host: fixtureHost("web3", CREATOR) });
      await screen.findByTestId("own-item-list");
      act(() => confirmItemListed({ account: CREATOR, contractAddress: COLLECTION, itemId: ITEM_ID, priceCredits: 25, tradeId: "trade-new" }));
      expect(await screen.findByTestId("own-item-remove")).toBeInTheDocument();
      expect(screen.getByTestId("item-price")).toHaveTextContent("25");
      row = { ...PRIMARY_WEARABLE, tradeId: "trade-new", priceCredits: 25 };
      act(() => markListingCancelled(new QueryClient(), "trade-new"));
      expect(await screen.findByTestId("own-item-list")).toBeInTheDocument();
      expect(screen.queryByTestId("own-item-remove")).toBeNull();
      nothingToBuy();
    });

    it("should read a sale just made again until the Shop has it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      record(990);
      let row: object | null = null;
      const answered = vi.fn(() => row);
      itemPage({ overrides: { ...reads(answered), "/v1/trades/trade-new": () => ({ ok: true, data: { id: "trade-new", status: "open" } }) }, host: fixtureHost("web3", CREATOR) });
      await screen.findByTestId("own-item-list");
      act(() => confirmItemListed({ account: CREATOR, contractAddress: COLLECTION, itemId: ITEM_ID, priceCredits: 25, tradeId: "trade-new" }));
      await screen.findByTestId("own-item-remove");
      row = { ...PRIMARY_WEARABLE, tradeId: "trade-new", priceCredits: 26 };
      await act(() => vi.advanceTimersByTimeAsync(3_500));
      await waitFor(() => expect(screen.getByTestId("item-price")).toHaveTextContent("26"));
      const settled = answered.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(40_000));
      expect(answered.mock.calls.length).toBe(settled);
    });

    it("should offer nothing to buy while the session is still being read, then what fits who it is", async () => {
      record(990);
      const page = (host: ReturnType<typeof fixtureHost>) => (
        <ShopHarness path="/shop/item/:contractAddress/:itemId" entry={`/shop/item/${COLLECTION}/${ITEM_ID}`} offers={fixtureOfferSource({ kind: "storeMint" })}>
          <ShopWalletProvider host={host}>
            <ItemDetailRoute />
          </ShopWalletProvider>
        </ShopHarness>
      );
      const view = render(page({ ...fixtureHost("signedOut"), resolving: true }));
      expect(await screen.findByTestId("payment-loading")).toBeInTheDocument();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      nothingToBuy();
      expect(screen.queryByTestId("own-item-actions")).toBeNull();
      view.rerender(page(fixtureHost("web3", CREATOR)));
      fireEvent.click(await screen.findByTestId("own-item-remove"));
      expect(await screen.findByTestId("remove-item")).toBeInTheDocument();
      nothingToBuy();
      // Another account: its own page, with the creator's dialog gone.
      view.rerender(page(fixtureHost("web3")));
      expect(await screen.findByTestId("cta-buy-now")).toBeInTheDocument();
      expect(screen.queryByTestId("own-item-actions")).toBeNull();
      expect(screen.queryByTestId("remove-item")).toBeNull();
    });
  });

  it("Buy now's dialog shows the MANA balance the page read, without reading it again", async () => {
    const chain = createFakeChain();
    chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
    setShopChainReader(chain);
    onTestFinished(() => setShopChainReader(null));
    const mana = requireContracts(CHAIN.POLYGON).mana.address.toLowerCase();
    const balanceReads = () => chain.calls.filter((c) => c.to.toLowerCase() === mana && c.data.startsWith("0x70a08231")).length;
    itemPage({ session: "web3", offers: { kind: "storeMint" } });
    await waitFor(() => expect(balanceReads()).toBe(1));
    const dialog = await openBuyNow();
    expect(within(dialog).getByTestId("payment-method-step")).toHaveTextContent(/MANA Balance:\s*1,000/);
    expect(balanceReads()).toBe(1);
  });

  it("web2: credits only, in Buy now's dialog too: no MANA to choose", async () => {
    itemPage({ session: "web2", offers: { kind: "storeMint" } });
    expect(await screen.findByTestId("cta-buy-now")).toHaveTextContent("Buy now");
    const dialog = await openBuyNow();
    expect(within(dialog).queryByTestId("payment-method-step")).toBeNull();
    expect(within(dialog).queryByTestId("pay-mana")).toBeNull();
  });

  it("no quote route yet: the page keeps the listing's credit price, and Buy now says the price can't be checked, with a retry", async () => {
    itemPage();
    expect(await screen.findByTestId("item-price")).toHaveTextContent("12");
    const dialog = await openBuyNow();
    expect(within(dialog).getByTestId("buy-error")).toHaveTextContent("Prices can't be checked right now");
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(dialog).queryByTestId("buy-modal-buy")).toBeNull();
  });

  it("a credits outage never switches to MANA: Buy now says the price can't be checked", async () => {
    itemPage({ offers: { kind: "storeMint", outage: true } });
    const dialog = await openBuyNow();
    expect(within(dialog).getByTestId("buy-error")).toHaveTextContent("Prices can't be checked right now");
    expect(within(dialog).queryByTestId("buy-modal-buy")).toBeNull();
  });

  it("?buy=resume alone, as any link can carry it, opens nothing", async () => {
    sessionStorage.clear();
    itemPage({ offers: { kind: "storeMint" }, search: "?buy=resume" });
    expect(await screen.findByTestId("cta-buy-now")).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByTestId("buy-modal")).toBeNull();
  });

  /** What Buy now leaves before the pack checkout, bound to the order it created. */
  function leftForStripe(account: string = BOOK.buyer, order = "order-1", lineId = "the-line") {
    const attempt = stashBuyNowTopUp({ path: `/shop/item/${COLLECTION}/${ITEM_ID}`, account, lineId, credits: 12 });
    bindBuyNowTopUp(attempt, order);
  }

  it("?buy=resume reopens on the line the buyer confirmed: one the page no longer shows says so and can't be bought", async () => {
    // The page's line now: the primary sale's trade. The buyer left for Stripe from it, or from a listing since replaced.
    const shown = cartLineId(itemAsset(137, COLLECTION as EvmAddress, ITEM_ID), { tradeId: PRIMARY_WEARABLE.tradeId! });
    for (const [lineId, moved] of [
      [`${shown.split("|")[0]}|trade-gone`, true],
      [shown, false],
    ] as const) {
      sessionStorage.clear();
      invalidateShopQueries();
      leftForStripe(BOOK.buyer, "order-1", lineId);
      const view = itemPage({ offers: { kind: "storeMint" }, search: "?buy=resume", state: { resumeCheckout: true, topUpOrder: "order-1" } });
      const dialog = await screen.findByTestId("buy-modal");
      await waitFor(() => expect(dialog.querySelector("[data-phase]")?.getAttribute("data-phase")).not.toBe("loading"));
      if (moved) {
        expect(await within(dialog).findByTestId("purchase-changed")).toHaveTextContent("This listing changed. Close and review it again.");
        expect(within(dialog).queryByTestId("buy-modal-complete")).toBeNull();
        const buy = within(dialog).queryByTestId("buy-modal-buy");
        if (buy) expect(buy).toBeDisabled();
      } else {
        await act(async () => {});
        expect(screen.queryByTestId("purchase-changed")).toBeNull();
      }
      view.unmount();
    }
  });

  it("?buy=resume from the credits page, for the order this account's Buy now created, reopens the dialog, once", async () => {
    sessionStorage.clear();
    const path = `/shop/item/${COLLECTION}/${ITEM_ID}`;
    leftForStripe();
    itemPage({ offers: { kind: "storeMint" }, search: "?buy=resume", state: { resumeCheckout: true, topUpOrder: "order-1" } });
    const dialog = await screen.findByTestId("buy-modal");
    // Taken: the record cannot reopen it again.
    expect(takeBuyNowReturn(path, BOOK.buyer, "order-1")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await act(async () => {});
    expect(screen.queryByTestId("buy-modal")).toBeNull();
  });

  it("?buy=resume opens nothing for another order's grant, another account's record, or no order at all", async () => {
    for (const [account, state] of [
      [BOOK.buyer, { resumeCheckout: true, topUpOrder: "order-2" }],
      ["0x0000000000000000000000000000000000000002", { resumeCheckout: true, topUpOrder: "order-1" }],
      [BOOK.buyer, undefined],
    ] as const) {
      sessionStorage.clear();
      invalidateShopQueries();
      leftForStripe(account);
      const view = itemPage({ offers: { kind: "storeMint" }, search: "?buy=resume", state });
      expect(await screen.findByTestId("cta-buy-now")).toBeTruthy();
      await act(async () => {});
      expect(screen.queryByTestId("buy-modal")).toBeNull();
      view.unmount();
    }
  });

  describe("once the buyer pays for the item over its page", () => {
    // Each buyer starts with no purchase of their own left in this tab.
    beforeEach(() => {
      sessionStorage.clear();
      resetBuyNowCarts();
    });

    /** The page for a buyer with Credits; once they press, the node lists the copy as sold and as theirs. */
    function itemForSale({ search, state, mana = 0n, ...scenario }: Partial<Parameters<typeof createDemo>[0]> & { search?: string; state?: unknown; mana?: bigint } = {}) {
      const demo = createDemo({ ...scenario, session: "web3", lines: [{ offer: (x) => storeMint(x), listing: { tradeId: PRIMARY_WEARABLE.tradeId! }, name: "Nacho Hat" }] });
      demo.cart.clear();
      demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, mana);
      const mine = () => demo.relay.posts.length > 0;
      const client = catalogClient("ok", {
        "/v3/catalog/unified": () => ({ data: [{ ...PRIMARY_WEARABLE, available: mine() ? 9 : 10 }], total: 1 }),
        "/v1/nfts": (url: URL) => ({ data: [], total: mine() && url.searchParams.get("owner")?.toLowerCase() === BOOK.buyer.toLowerCase() ? 1 : 0 }),
      });
      const offerSource = fixtureOfferSource({ kind: "storeMint" });
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ShopHarness path="/shop/item/:contractAddress/:itemId" entry={{ pathname: `/shop/item/${COLLECTION}/${ITEM_ID}`, search: search ?? "", state }} host={demo.host} client={client} offers={offerSource}>
            <ShopServicesProvider value={{ ...demo.services, offerSource }}>
              <ItemDetailRoute />
            </ShopServicesProvider>
          </ShopHarness>
        </QueryClientProvider>,
      );
      const reads = () => client.calls.filter((c) => /\/(unified|nfts)\b/.test(c.url)).length;
      return reads;
    }
    /** The buyer left the page's dialog to buy Credits for it, at the price of `credits`, and comes `BACK` from it. */
    const leaveForTopUp = (credits: number) => {
      const line = cartLineId(itemAsset(137, COLLECTION as EvmAddress, ITEM_ID), { tradeId: PRIMARY_WEARABLE.tradeId! });
      bindBuyNowTopUp(stashBuyNowTopUp({ path: `/shop/item/${COLLECTION}/${ITEM_ID}`, account: BOOK.buyer, lineId: line, credits }), "order-1");
    };
    const BACK = { search: "?buy=resume", state: { resumeCheckout: true, topUpOrder: "order-1" } };
    const press = async (button: HTMLElement) => {
      await waitFor(() => expect(button).toBeEnabled());
      await act(async () => fireEvent.click(button));
    };
    /** The success stays up with nothing read under it; closed, the page shows the stock left and the buyer's copy. */
    async function closesOnTheNewPage(reads: () => number) {
      const done = await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 });
      const before = reads();
      await act(() => new Promise((r) => setTimeout(r, 50)));
      expect(reads()).toBe(before);
      expect(screen.getByTestId("buy-modal")).toContainElement(done);
      fireEvent.click(within(screen.getByTestId("buy-modal")).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.getByTestId("detail-stock")).toHaveTextContent("Stock 9/1,000"));
      expect(await screen.findByText(/You own 1/)).toBeInTheDocument();
      expect(screen.queryByTestId("buy-modal")).toBeNull();
    }

    it("with Credits: keeps the success up, then shows the stock left and the copy they own", async () => {
      const reads = itemForSale();
      expect(await screen.findByTestId("detail-stock")).toHaveTextContent("Stock 10/1,000");
      await openBuyNow();
      await press(screen.getByTestId("buy-modal-buy"));
      await closesOnTheNewPage(reads);
    }, 20_000);

    it("back from a top-up: keeps the success up, then shows the stock left and the copy they own", async () => {
      leaveForTopUp(12);
      const reads = itemForSale(BACK);
      await closesOnTheNewPage(reads);
    }, 20_000);

    it.each([
      ["with Credits and MANA together", false],
      ["with Credits and MANA together, back from a top-up at a price that rose meanwhile", true],
    ])("%s: keeps the success up, then shows the stock left and the copy they own", async (_way, resumed) => {
      onTestFinished(setSplitPaymentForTests(true));
      if (resumed) leaveForTopUp(10);
      const reads = itemForSale({
        ...(resumed ? BACK : {}),
        balanceCents: 30,
        mana: 2n * 10n ** 18n,
        handlers: {
          authorizeCredit: ({ body }) => {
            const { usdPriceCents, creditsCents } = body as { usdPriceCents: number; creditsCents: number };
            const amount = ((2_300n * 10n ** 15n * BigInt(creditsCents)) / BigInt(usdPriceCents)).toString();
            const one = batchAuthorization([{ usdPriceCents: creditsCents }]);
            return { ...one, credit: { ...one.credit, amount, availableAmount: amount }, maxCreditedValue: amount, usdCents: creditsCents };
          },
        },
      });
      if (!resumed) fireEvent.click(await screen.findByTestId("cta-buy-now"));
      await press(within(await screen.findByTestId("payment-method-step")).getByRole("button", { name: "Buy" }));
      await press(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
      await closesOnTheNewPage(reads);
    }, 20_000);
  });

  it("adding to the cart keeps the listing and the offer the buyer saw, and no chosen method", async () => {
    render(
      <ShopHarness path="/shop/*" entry={`/shop/item/${COLLECTION}/${ITEM_ID}`} session="web3" offers={fixtureOfferSource({ kind: "storeMint" })}>
        <Routes>
          <Route path="item/:contractAddress/:itemId" element={<ItemDetailRoute />} />
          <Route path="cart" element={<output data-testid="cart-page" />} />
        </Routes>
      </ShopHarness>,
    );
    fireEvent.click(await screen.findByTestId("cta-add-to-cart"));
    await waitFor(() => expect(shopCart.getSnapshot().lines).toHaveLength(1));
    const line = shopCart.getSnapshot().lines[0]!;
    expect(line.asset.token).toEqual({ kind: "item", itemId: ITEM_ID });
    expect(line.listing.tradeId).toBe("trade-primary-7");
    expect(line.method).toBeNull();
    expect(line.seen?.sale).toBe("primaryMint");
  });

  it("an unknown item is not available, with a way back", async () => {
    itemPage({ itemId: "404" });
    expect(await screen.findByTestId("item-not-found")).toHaveTextContent("This item isn't available");
  });

  it("a failed read says so and retries", async () => {
    itemPage({ scenario: "error" });
    const error = await screen.findByTestId("item-error");
    expect(error).toHaveTextContent("Couldn't load this item");
    expect(within(error).getByText("Try again")).toBeTruthy();
  });

  it("shows a temporary outage when the item index has no complete pass", async () => {
    itemPage({ scenario: "outage" });
    expect(await screen.findByTestId("index-notice")).toHaveTextContent("Item is temporarily unavailable.");
  });
});

describe("a creator's sale (Figma pdp-buy-section, type=offer)", () => {
  // Item 9 is the fixtures' running sale (14 Credits instead of 20, 3 left), from both listing reads.
  const sale = (coupon: { used: number; checks: { uses: string } } | null = null) => {
    const row = { ...catalogFixtures.saleWearable(), coupon };
    return { "/v3/catalog/shop": () => ({ data: [row], total: 1 }), "/v3/catalog/unified": () => ({ data: [row], total: 1 }) };
  };
  const SALES_ON = { "dapps-shop-creator-sales": true };

  it("should draw the price before the sale and the time left in the buy section's price row, and no sale tag on the name", async () => {
    itemPage({ itemId: "9", offers: { kind: "storeMint" }, remoteFlags: SALES_ON, overrides: sale() });
    const was = await screen.findByTestId("detail-price-was");
    expect(screen.getByTestId("item-price")).toContainElement(was);
    expect(was.textContent).toContain("20");
    expect(screen.getByTestId("item-price")).toContainElement(screen.getByTestId("detail-countdown"));
    expect(screen.queryByTestId("detail-sale-badge")).toBeNull();
    expect(document.querySelector(".shop-pdp__name .shop-saletag")).toBeNull();
  });

  it("should say the few units left at that price when the coupon has more uses left than the stock", async () => {
    itemPage({ itemId: "9", offers: { kind: "storeMint" }, remoteFlags: SALES_ON, overrides: sale({ used: 1, checks: { uses: "1000000" } }) });
    expect((await screen.findByTestId("detail-units-left")).textContent).toBe("Only 3 left at this price");
    expect(screen.queryByTestId("detail-offer-stock")).toBeNull();
  });

  it("should draw the coupon's scale when the coupon runs out with the stock", async () => {
    itemPage({ itemId: "9", offers: { kind: "storeMint" }, remoteFlags: SALES_ON, overrides: sale({ used: 2, checks: { uses: "5" } }) });
    const stock = await screen.findByTestId("detail-offer-stock");
    expect(stock.textContent).toContain("2 of 5 claimed");
    expect(stock.textContent).toContain("40% claimed");
    expect(screen.queryByTestId("detail-units-left")).toBeNull();
  });
});

describe("an item sold out (Figma pdp-buy-section, type=not-on-sale)", () => {
  const soldOut = () => {
    const row = { ...catalogFixtures.PRIMARY_WEARABLE, available: 0 };
    return { "/v3/catalog/shop": () => ({ data: [row], total: 1 }), "/v3/catalog/unified": () => ({ data: [row], total: 1 }) };
  };

  it("should say Not for Sale and Out of stock, then how to be notified", async () => {
    itemPage({ overrides: soldOut(), host: fixtureHost("signedOut", undefined, { onSignIn: () => undefined }) });
    const section = await screen.findByTestId("detail-not-for-sale");
    expect(within(section).getByTestId("item-price").textContent).toBe("Not for Sale");
    expect(within(section).getByTestId("out-of-stock").textContent).toBe("Out of stock");
    expect(within(section).queryByText("Sold out")).toBeNull();
    expect(within(section).getByText("Notify me when available")).toBeTruthy();
    expect(within(section).getByTestId("notify-signin").textContent).toBe("Sign in to get notified");
  });

  it("should offer Buy resale only while a resale of the item is listed", async () => {
    onTestFinished(marketplaceOn());
    const row = { ...catalogFixtures.PRIMARY_WEARABLE, available: 0 };
    const withResales = (resales: unknown[]) => ({
      "/v3/catalog/item-listings": resales.length ? catalogFixtures.defaultAnswers()["/v3/catalog/item-listings"] : { data: [], total: 0, singleCopy: null, soleSeller: null },
      "/v3/catalog/shop": () => ({ data: [row], total: 1 }),
      "/v3/catalog/unified": () => ({ data: [row, ...resales], total: 1 + resales.length }),
    });
    const none = itemPage({ session: "web3", overrides: withResales([]) });
    expect(await screen.findByTestId("detail-not-for-sale")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("buy-resale")).toBeNull());
    none.unmount();
    invalidateShopQueries();

    itemPage({ session: "web3", overrides: withResales([RESALE_WEARABLE]) });
    expect(await screen.findByTestId("buy-resale")).toBeTruthy();
  });

  describe("with copies on resale, by network", () => {
    /** Each read of the combined order book. */
    const listed = vi.fn();
    beforeEach(() => listed.mockClear());
    /** The copies on resale can't be read while it's on. */
    let down = false;
    afterEach(() => void (down = false));
    const show = (chain: { chainId: number; network: string }, copies: boolean | "unread", session: SessionKind = "web3", read: Promise<void> = Promise.resolve(), sellers: readonly string[] = [catalogFixtures.RESELLER], orders: readonly (string | { owner: string; tokenId: string })[] = [], manaHeld?: boolean, owners: () => unknown = () => ({ data: [{ issuedId: "1", ownerId: catalogFixtures.RESELLER, tokenId: "1" }], total: 1 }), held?: () => unknown) => {
      onTestFinished(marketplaceOn());
      const row = { ...catalogFixtures.PRIMARY_WEARABLE, ...chain, available: 0 };
      const rows = [row, ...(copies ? sellers.map((seller, i) => ({ ...RESALE_WEARABLE, ...chain, seller, tokenId: String(42 + i), tradeId: `resale-${i}` })) : [])];
      itemPage({
        session,
        manaHeld,
        host: session === "signedOut" ? fixtureHost("signedOut", undefined, { onSignIn: () => undefined }) : undefined,
        overrides: {
          "/v1/owners": owners,
          ...(held && { "/v1/nfts": held }),
          "/v1/bids": { results: [], total: 0 },
          "/v3/catalog/shop": () => ({ data: [row], total: 1 }),
          "/v3/catalog/unified": () => ({ data: rows, total: rows.length }),
          "/v3/catalog/item-listings": async (url: URL) => {
            listed();
            if (down) throw new Error("The copies can't be read.");
            await read;
            if (copies === "unread") throw new Error("The copies can't be read.");
            const all = [
              ...(copies ? sellers.map((seller, i) => ({ source: "trade", seller, tokenId: String(42 + i) })) : []),
              ...orders.map((o, i) => ({ source: "classic", seller: typeof o === "string" ? o : o.owner, tokenId: typeof o === "string" ? String(90 + i) : o.tokenId })),
            ];
            const skip = Number(url.searchParams.get("skip"));
            const data = all.slice(skip, skip + 5).map((r, i) => ({
              ...r, listingId: String(skip + i), issuedId: r.tokenId, manaWei: "1000000000000000000", expiresAt: null,
            }));
            return {
              data,
              total: all.length,
              soleSeller: all.every((r) => r.seller.toLowerCase() === all[0]?.seller.toLowerCase()) ? all[0]?.seller ?? null : null,
              singleCopy: new Set(all.map((r) => r.tokenId)).size === 1,
            };
          },
        },
      });
    };
    const [ETHEREUM, MATIC] = [{ chainId: 1, network: "ETHEREUM" }, { chainId: 137, network: "MATIC" }];
    const hint = () => screen.getByRole("img", { name: "Availability information" }).getAttribute("aria-description");
    const red = (button: HTMLElement) => button.dataset.variant;

    it.each(["web3", "signedOut"] as const)("should lead with Buy resale on Ethereum, with no Notify me: its creator doesn't sell there (%s)", async (session) => {
      show(ETHEREUM, true, session);
      const buy = await screen.findByTestId("buy-resale");
      const section = screen.getByTestId("detail-not-for-sale");
      expect(red(buy)).toBe("primary");
      expect(within(section).queryByText(/notif/i)).toBeNull();
      expect(buy.compareDocumentPosition(await within(section).findByTestId("cta-make-offer"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(hint()).toBe("No new copies are for sale. You can buy one from its owners.");
      expect(within(section).getByTestId("buttons-note")).toHaveTextContent(/^Offers on this item are made on one copy\. Pick it from its owners\.$/);
      // Its links' row has nothing left to hold.
      expect(section.querySelector(".shop-pdp__ctas")).toBeNull();
      fireEvent.click(buy);
      expect(await screen.findByRole("tab", { name: /Listings/, selected: true })).toBeInTheDocument();
    });

    it.each([
      ["no copy is on resale", false],
      ["the copies on resale couldn't be read", "unread"],
    ] as const)("should promise nothing on Ethereum while %s", async (_, copies) => {
      show(ETHEREUM, copies);
      const section = await screen.findByTestId("detail-not-for-sale");
      if (copies) expect(await within(await screen.findByRole("tabpanel", { name: /Listings/ })).findByRole("alert")).toBeInTheDocument();
      expect(await within(section).findByTestId("cta-make-offer")).toBeInTheDocument();
      expect(within(section).queryByText(/notif/i)).toBeNull();
      expect(within(section).queryByTestId("buy-resale")).toBeNull();
      expect(hint()).toBe("No new copies are for sale.");
    });

    it.each([
      ["a copy is on resale", true],
      ["none is", false],
    ])("should keep Buy resale's place on Ethereum, over a Make offer that works, until it knows whether %s", async (_, copies) => {
      let answer = () => {};
      show(ETHEREUM, copies, "web3", new Promise<void>((resolve) => (answer = resolve)));
      const section = await screen.findByTestId("detail-not-for-sale");
      const place = within(section).getByTestId("resales-loading");
      expect(place).toHaveAttribute("aria-busy", "true");
      expect(within(section).queryByTestId("buy-resale")).toBeNull();
      const offer = await within(section).findByTestId("cta-make-offer");
      expect(offer).toBeEnabled();
      expect(place.compareDocumentPosition(offer)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(within(section).getByTestId("buttons-note")).toHaveTextContent(/^Offers on this item are made on one copy\. Pick it from its owners\.$/);
      await act(async () => answer());
      await waitFor(() => expect(within(section).queryByTestId("resales-loading")).toBeNull());
      // The same button, where it was.
      expect(within(section).getByTestId("cta-make-offer")).toBe(offer);
      expect(!!within(section).queryByTestId("buy-resale")).toBe(copies);
    });

    it("should keep no place for them on Ethereum for an email account, which isn't shown resales", async () => {
      show(ETHEREUM, true, "web2");
      const section = await screen.findByTestId("detail-not-for-sale");
      expect(within(section).queryByTestId("resales-loading")).toBeNull();
      expect(within(section).queryByTestId("buy-resale")).toBeNull();
      // Nor the offer, so nothing is said of how it is made.
      expect(within(section).queryByTestId("cta-make-offer")).toBeNull();
      expect(within(section).queryByTestId("buttons-note")).toBeNull();
    });

    it("should show them on Ethereum to an email account that holds MANA on Polygon, as the item's card does", async () => {
      show(ETHEREUM, true, "web2", undefined, undefined, undefined, true);
      fireEvent.click(await within(await screen.findByTestId("detail-not-for-sale")).findByTestId("buy-resale"));
      expect(await screen.findByRole("tab", { name: /Listings/, selected: true })).toBeInTheDocument();
      // It makes no offer there.
      expect(screen.queryByTestId("cta-make-offer")).toBeNull();
    });

    // The item's listing read can answer a copy when nobody sells it new: the page still opens no purchase of it.
    it.each<[string, () => ReturnType<typeof fixtureHost> | undefined, SessionKind]>([
      ["an email account", () => undefined, "web2"],
      ["nobody recorded, with no wallet here", () => fixtureHost("web3", undefined, { web3Usable: false, signerAway: () => null, provider: () => null, onSignIn: vi.fn() }), "web3"],
      ["nobody recorded, with a wallet here on its account", () => fixtureHost("web3", undefined, { web3Usable: false, signerAway: () => null, provider: () => ({ request: async ({ method }: { method: string }) => (method === "eth_accounts" ? [BOOK.buyer] : "0x1"), on: () => {}, removeListener: () => {} }) as never, onSignIn: vi.fn() }), "web3"],
    ])("should only show the copies on Ethereum when the item's own listing is one of them, to %s that holds MANA on Polygon", async (_, host, session) => {
      onTestFinished(marketplaceOn());
      const copy = { ...RESALE_WEARABLE, ...ETHEREUM, tokenId: "42", tradeId: "resale-0" };
      const offer: OfferSource = async (queries, asked) => {
        const quoted = serverOffer({ asset: tokenAsset(CHAIN.ETHEREUM, BOOK.collection, "42"), kind: "wearable", sale: "secondary", price: { usdWei: 10n ** 18n }, venues: { mana: BOOK.ethMarketplace }, call: { kind: "accept" } }, asked);
        return Object.fromEntries(queries.map((q) => [q.key, quoted]));
      };
      render(
        <ShopManaHeldContext.Provider value={true}>
          <ShopHarness
            path="/shop/item/:contractAddress/:itemId"
            entry={`/shop/item/${COLLECTION}/${ITEM_ID}`}
            session={session}
            host={host()}
            offers={offer}
            overrides={{
              "/v3/catalog/shop": () => ({ data: [{ ...catalogFixtures.PRIMARY_WEARABLE, ...ETHEREUM, available: 0 }], total: 1 }),
              "/v3/catalog/unified": () => ({ data: [copy], total: 1 }),
              "/v3/catalog/item-listings": () => ({ data: [{ source: "trade", seller: catalogFixtures.RESELLER, tokenId: "42", listingId: "0", issuedId: "42", manaWei: "1000000000000000000", expiresAt: null }], total: 1, soleSeller: null, singleCopy: true }),
            }}
          >
            <ItemDetailRoute />
          </ShopHarness>
        </ShopManaHeldContext.Provider>,
      );
      fireEvent.click(await within(await screen.findByTestId("detail-not-for-sale")).findByTestId("buy-resale"));
      expect(await screen.findByRole("tab", { name: /Listings/, selected: true })).toBeInTheDocument();
      expect(screen.queryByTestId("payment-panel")).toBeNull();
      for (const id of ["cta-buy", "bar-buy", "cta-buy-now", "cta-add-to-cart"]) expect(screen.queryByTestId(id)).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it.each([
      ["nobody owns it", [], false],
      ["the visitor is its only owner", [BOOK.buyer.toUpperCase().replace("0X", "0x")], false],
      ["someone else owns a copy", [BOOK.buyer, catalogFixtures.RESELLER], true],
    ])("should show Make offer on Ethereum only once it knows who could take one: %s", async (_, ownerIds, shown) => {
      let answer = () => {};
      const read = new Promise<void>((resolve) => (answer = resolve));
      show(ETHEREUM, false, "web3", undefined, undefined, undefined, undefined, async () => (await read, { data: ownerIds.map((ownerId, i) => ({ issuedId: String(i + 1), ownerId, tokenId: String(i + 1) })), total: ownerIds.length }));
      const section = await screen.findByTestId("detail-not-for-sale");
      await waitFor(() => expect(within(section).queryByTestId("resales-loading")).toBeNull());
      expect(within(section).queryByTestId("cta-make-offer")).toBeNull();
      expect(within(section).queryByTestId("buttons-note")).toBeNull();
      await act(async () => answer());
      expect(!!within(section).queryByTestId("cta-make-offer")).toBe(shown);
      expect(!!within(section).queryByTestId("buttons-note")).toBe(shown);
      // Nor in the Offers tab, which leads to the same owners.
      fireEvent.click(screen.getByRole("tab", { name: /Offers/ }));
      const offers = await screen.findByRole("tabpanel", { name: /Offers/ });
      await waitFor(() => expect(within(offers).getByText("There are no offers yet")).toBeInTheDocument());
      expect(!!within(offers).queryByTestId("activity-make-offer")).toBe(shown);
    });

    it("should keep Make offer on Ethereum when the owners can't be read", async () => {
      show(ETHEREUM, false, "web3", undefined, undefined, undefined, undefined, () => {
        throw new Error("The owners can't be read.");
      });
      expect(await within(await screen.findByTestId("detail-not-for-sale")).findByTestId("cta-make-offer")).toBeInTheDocument();
    });

    it.each([
      ["all of them", 7, false],
      ["all but one", 6, true],
    ])("should count the visitor's own copies past the owners' first page: %s", async (_, own, shown) => {
      let answer = () => {};
      const read = new Promise<void>((resolve) => (answer = resolve));
      const mine = { data: Array.from({ length: 5 }, (_, i) => ({ issuedId: String(i + 1), ownerId: BOOK.buyer, tokenId: String(i + 1) })), total: 7 };
      const owners = vi.fn(() => mine);
      show(ETHEREUM, false, "web3", undefined, undefined, undefined, undefined, owners, async () => (await read, { data: [], total: own }));
      const section = await screen.findByTestId("detail-not-for-sale");
      await waitFor(() => expect(owners).toHaveBeenCalled());
      await waitFor(() => expect(within(section).queryByTestId("resales-loading")).toBeNull());
      expect(within(section).queryByTestId("cta-make-offer")).toBeNull();
      await act(async () => answer());
      if (shown) expect(await within(section).findByTestId("cta-make-offer")).toBeInTheDocument();
      else expect(within(section).queryByTestId("cta-make-offer")).toBeNull();
    });

    const [ME, OTHER] = [BOOK.buyer, catalogFixtures.RESELLER];
    const EARLIER_ME = ME.toUpperCase().replace("0X", "0x");
    it.each([
      ["one, on Ethereum", ETHEREUM, [ME], [], "primary", "The only copy on sale is yours. To make an offer, pick another copy from its owners.", "No new copies are for sale."],
      ["one in the earlier order book", ETHEREUM, [], [EARLIER_ME], "primary", "The only copy on sale is yours. To make an offer, pick another copy from its owners.", "No new copies are for sale."],
      ["one in each", ETHEREUM, [ME], [EARLIER_ME], "primary", "The only copies on sale are yours. To make an offer, pick another copy from its owners.", "No new copies are for sale."],
      ["the same one in both", ETHEREUM, [ME], [{ owner: EARLIER_ME, tokenId: "42" }], "primary", "The only copy on sale is yours. To make an offer, pick another copy from its owners.", "No new copies are for sale."],
      ["one, on Polygon", MATIC, [ME], [], "text", "The only copy on sale is yours.", "This item isn't listed for sale right now. Get notified when it becomes available."],
    ] as const)("should turn Buy resale off, and say why, while every copy on sale is the visitor's own: %s", async (_, chain, sellers, orders, variant, reason, text) => {
      show(chain, true, "web3", undefined, sellers, orders);
      const button = await screen.findByRole("button", { name: "Buy resale" });
      expect(red(button)).toBe(variant);
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription(reason);
      const note = (await screen.findByText(reason)).closest("[role=status]")!;
      expect(note).toHaveAttribute("data-tone", "info");
      expect(screen.getByTestId("detail-not-for-sale").querySelectorAll("[role=status]")).toHaveLength(1);
      for (const above of [button, screen.getByTestId("cta-make-offer")]) expect(above.compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(hint()).toBe(text);
      fireEvent.click(screen.getByRole("tab", { name: /Owners/ }));
      fireEvent.click(button);
      expect(screen.getByRole("tab", { name: /Owners/ })).toHaveAttribute("aria-selected", "true");
    });

    it.each([
      ["lists one too", [ME, OTHER], []],
      ["only appears on the next page", [ME, ME, ME, ME, ME, OTHER], []],
      ["has one in the earlier order book", [ME], [OTHER]],
    ] as const)("should offer a purchase once someone else %s", async (_, sellers, orders) => {
      show(ETHEREUM, true, "web3", undefined, sellers, orders);
      const button = await screen.findByRole("button", { name: "Buy resale" });
      expect(red(button)).toBe("primary");
      expect(button).not.toHaveAttribute("aria-disabled");
      expect(button).not.toHaveAccessibleDescription();
      expect(screen.queryByText(/on sale (is|are) yours/)).toBeNull();
      expect(hint()).toBe("No new copies are for sale. You can buy one from its owners.");
      fireEvent.click(button);
      expect(await screen.findByRole("tab", { name: /Listings/, selected: true })).toBeInTheDocument();
    });

    it.each([
      ["Ethereum", ETHEREUM],
      ["Polygon", MATIC],
    ] as const)("should say nothing of the visitor's own copy until the book is read, on %s", async (_, chain) => {
      let answer = () => {};
      show(chain, true, "web3", new Promise<void>((resolve) => (answer = resolve)), [OTHER], [ME]);
      await screen.findByTestId("detail-not-for-sale");
      await waitFor(() => expect(listed).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByTestId("buy-resale")).toBeNull();
      expect(screen.queryByText(/on sale (is|are) yours/)).toBeNull();
      expect(!!screen.queryByTestId("resales-loading")).toBe(chain === ETHEREUM);
      await act(async () => answer());
      expect(await screen.findByTestId("buy-resale")).not.toHaveAttribute("aria-disabled");
    });

    it.each([
      ["Ethereum", ETHEREUM],
      ["Polygon", MATIC],
    ] as const)("keeps Buy resale available while another page fails and retries on %s", async (_, chain) => {
      show(chain, true, "web3", undefined, [ME, ME, ME, ME, ME], [OTHER]);
      const button = await screen.findByTestId("buy-resale");
      expect(button).not.toHaveAttribute("aria-disabled");
      const panel = within(await screen.findByRole("tabpanel", { name: /Listings/ }));
      down = true;
      fireEvent.click(await panel.findByRole("button", { name: "Next page" }));
      const retry = await panel.findByRole("button", { name: "Try again" });
      expect(screen.getByTestId("buy-resale")).toBe(button);
      down = false;
      fireEvent.click(retry);
      expect(screen.queryByTestId("resales-loading")).toBeNull();
      await panel.findByText("Showing 6-6 of 6");
      expect(screen.getByTestId("buy-resale")).toBe(button);
      expect(button).not.toHaveAttribute("aria-disabled");
    });

    it("does not claim to know the seller or the available copies when the combined book fails", async () => {
      show(ETHEREUM, "unread", "web3", undefined, [], [ME]);
      await within(await screen.findByRole("tabpanel", { name: /Listings/ })).findByRole("alert");
      expect(screen.queryByTestId("buy-resale")).toBeNull();
      expect(screen.queryByText(/on sale (is|are) yours/)).toBeNull();
    });

    it("should keep Notify me first on Polygon, and Buy resale as a link under it", async () => {
      let answer = () => {};
      show(MATIC, true, "web3", new Promise<void>((resolve) => (answer = resolve)));
      // It goes under them, so they don't wait for it.
      expect(await screen.findByTestId("cta-make-offer")).toBeInTheDocument();
      expect(screen.queryByTestId("resales-loading")).toBeNull();
      await act(async () => answer());
      const buy = await screen.findByTestId("buy-resale");
      expect(red(buy)).toBe("text");
      expect(screen.getByTestId("notify").compareDocumentPosition(buy)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      // The offer is made on the item itself there, so its buttons need nothing said.
      expect(screen.queryByTestId("buttons-note")).toBeNull();
      expect(hint()).toBe("This item isn't listed for sale right now. Get notified when it becomes available.");
    });

    it.each([
      ["a copy on Polygon", MATIC, {}, true, "This copy isn't for sale right now."],
      ["a copy on Ethereum", ETHEREUM, {}, true, "This copy isn't for sale right now."],
      ["a NAME, which isn't a copy", ETHEREUM, { category: "ens" }, true, "This item isn't listed for sale right now."],
      // LAND has a page of its own while the Marketplace is on.
      ["LAND, which isn't one either", ETHEREUM, { category: "parcel" }, false, "This item isn't listed for sale right now."],
    ] as const)("should say why %s can't be bought", async (_, chain, asset, marketplace, text) => {
      onTestFinished(marketplaceOn(marketplace));
      const row = tokenNft();
      tokenPage({
        tokenId: "42",
        session: "web3",
        overrides: {
          "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: "42", itemId: ITEM_ID, ...chain, ...asset }, order: null }], total: 1 } : { data: [], total: 0 }),
          "/v3/catalog/unified": { data: [], total: 0 },
        },
      });
      await screen.findByTestId("detail-not-for-sale");
      await waitFor(() => expect(hint()).toBe(text));
    });

    it.each([
      ["someone else's", OTHER, null],
      ["the visitor's own", ME, "The only copy on sale is yours."],
    ] as const)("should keep another copy's resale as a link on a copy's own page, on Ethereum too: %s", async (_, seller, reason) => {
      onTestFinished(marketplaceOn());
      const row = tokenNft();
      const copy = { ...RESALE_WEARABLE, ...ETHEREUM, tokenId: "43", seller };
      tokenPage({
        tokenId: "42",
        session: "web3",
        overrides: {
          "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: "42", itemId: ITEM_ID, ...ETHEREUM }, order: null }], total: 1 } : { data: [], total: 0 }),
          "/v3/catalog/item-listings": { data: [{ ...copy, listingId: "copy", source: "trade", expiresAt: null }], total: 1, singleCopy: true, soleSeller: seller },
        },
      });
      const buy = await screen.findByTestId("buy-resale");
      expect(red(buy)).toBe("text");
      expect((await screen.findByTestId("cta-make-offer")).compareDocumentPosition(buy)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      const note = screen.queryByTestId("buttons-note");
      expect(note?.textContent ?? null).toBe(reason);
      if (note) expect(buy.compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    it.each([
      ["a copy of an item", {}, true, "Epic", "Wearable"],
      ["a NAME", { category: "ens", itemId: null, data: { ens: { subdomain: "nacho" } } }, true, null, "NAME"],
      ["LAND with the Marketplace off", { category: "parcel", itemId: null, data: { parcel: { x: 12, y: -4, description: null, estate: null } } }, false, null, "parcel"],
    ] as const)("should tag %s with the rarity it has, if any, and what it is", async (_, asset, marketplace, rarity, category) => {
      onTestFinished(marketplaceOn(marketplace));
      const row = tokenNft();
      tokenPage({
        tokenId: "42",
        session: "web3",
        overrides: {
          "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: null, chainId: 1, network: "ETHEREUM", activeOrderId: null, ...asset }, order: null }] } : { data: [] }),
          "/v3/catalog/unified": { data: [], total: 0 },
        },
      });
      const tags = await screen.findByTestId("detail-tags");
      expect([...tags.children].map((tag) => tag.textContent)).toEqual(rarity ? [rarity, category] : [category]);
    });
  });

  describe("the network an item's sales are read on", () => {
    const ON = { MATIC: { chainId: 137, network: "MATIC" }, ETHEREUM: { chainId: 1, network: "ETHEREUM" } };
    const other = (n: keyof typeof ON) => (n === "MATIC" ? ON.ETHEREUM : ON.MATIC);
    const recorded = (rows: unknown[]) => {
      const asked = new Set<string | null>();
      const overrides: CatalogAnswers = {
        "/v3/catalog/unified": () => ({ data: rows, total: rows.length }),
        "/v3/catalog/item-listings": (url: URL) => {
          asked.add(url.searchParams.get("network"));
          return { data: [], total: 0, singleCopy: null, soleSeller: null };
        },
      };
      return { asked, overrides };
    };
    const only = (network: string) => new Set([network]);

    it.each(["MATIC", "ETHEREUM"] as const)("should be the shown listing's on an item page (%s)", async (network) => {
      onTestFinished(marketplaceOn());
      const { asked, overrides } = recorded([{ ...catalogFixtures.PRIMARY_WEARABLE, ...ON[network], available: 0 }]);
      // The metadata read names no network: here it answers with the other network's twin.
      itemPage({ session: "web3", overrides: { ...overrides, "/v1/items": { data: [{ ...ITEM_META, ...other(network) }], total: 1 } } });
      await waitFor(() => expect(asked).toEqual(only(network)));
    });

    it.each(["MATIC", "ETHEREUM"] as const)("should be the item's own with nothing listed (%s)", async (network) => {
      onTestFinished(marketplaceOn());
      const { asked, overrides } = recorded([]);
      itemPage({ session: "web3", overrides: { ...overrides, "/v1/items": { data: [{ ...ITEM_META, ...ON[network] }], total: 1 } } });
      await waitFor(() => expect(asked).toEqual(only(network)));
    });

    it("should wait for the item's own row when nothing is listed and that row couldn't be read, with a retry", async () => {
      onTestFinished(marketplaceOn());
      const { asked, overrides } = recorded([]);
      let down = true;
      itemPage({
        session: "web3",
        overrides: {
          ...overrides,
          "/v1/items": () => {
            if (down) throw new Error("down");
            return { data: [{ ...ITEM_META, ...ON.ETHEREUM }], total: 1 };
          },
        },
      });
      const retry = await screen.findByRole("button", { name: "Try again" });
      expect(screen.queryByTestId("item-not-found")).toBeNull();
      // Neither network's sales are read until the page knows which one the item is on.
      expect(asked).toEqual(new Set());
      down = false;
      fireEvent.click(retry);
      await waitFor(() => expect(asked).toEqual(only("ETHEREUM")));
    });

    it("should keep loading, with no error, while the listing is still being read and the item's own row couldn't be", async () => {
      onTestFinished(marketplaceOn());
      let answer: (listing: unknown) => void = () => {};
      let failed = false;
      itemPage({
        session: "web3",
        overrides: {
          "/v3/catalog/unified": (url: URL) => (url.searchParams.get("listingType") === "secondary" ? { data: [], total: 0 } : new Promise((resolve) => (answer = resolve))),
          "/v1/items": () => {
            failed = true;
            throw new Error("down");
          },
        },
      });
      await waitFor(() => expect(failed).toBe(true));
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(screen.queryByTestId("item-error")).toBeNull();
      await act(async () => answer({ data: [catalogFixtures.PRIMARY_WEARABLE], total: 1 }));
      expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(catalogFixtures.PRIMARY_WEARABLE.name);
    });

    it("should show a token with no row of its own from its resale, past the item's thousand cheapest", async () => {
      onTestFinished(marketplaceOn());
      const direct = vi.fn((_url: URL) => ({ ...RESALE_WEARABLE, itemId: "0", tokenId: TOKEN_ID, tradeId: "trade-mine" }));
      tokenPage({ session: "web3", overrides: {
        "/v1/nfts": { data: [], total: 0 },
        "/v1/items": { data: [], total: 0 },
        "/v3/catalog/token-resale": direct,
      } });
      expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(RESALE_WEARABLE.name);
      expect(direct).toHaveBeenCalledTimes(1);
      expect(Object.fromEntries(direct.mock.calls[0]![0].searchParams)).toEqual({ network: "MATIC", contractAddress: COLLECTION, itemId: "0", tokenId: TOKEN_ID });
    });

    it.each([
      ["and then shows it from its resale", true],
      ["and then says it isn't", false],
    ] as const)("should not say a token with no row isn't available while the rollout hasn't answered, %s", async (_, on) => {
      let answerFlags = (): void => undefined;
      const flags = new Promise<Response>((resolve) => (answerFlags = () => resolve(Response.json({ flags: { "dapps-shop-marketplace-features": on }, variants: {} }))));
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (String(input).endsWith("/dapps.json") ? flags : Promise.resolve(new Response("[]", { status: 200 })))));
      let tokenReads = 0;
      tokenPage({
        session: "web3",
        remoteFlags: null,
        overrides: {
          "/v1/nfts": () => {
            tokenReads++;
            return { data: [], total: 0 };
          },
          "/v1/items": { data: [], total: 0 },
          "/v3/catalog/token-resale": { ...RESALE_WEARABLE, itemId: "0" },
        },
      });
      await waitFor(() => expect(tokenReads).toBeGreaterThan(0));
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(screen.queryByTestId("item-not-found")).toBeNull();
      expect(screen.queryByTestId("item-error")).toBeNull();
      await act(async () => answerFlags());
      if (on) expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(catalogFixtures.RESALE_WEARABLE.name);
      else expect(await screen.findByTestId("item-not-found")).toHaveTextContent("This item isn't available");
    });

    it("waits for the selected token and retries its read before declaring it unavailable", async () => {
      onTestFinished(marketplaceOn());
      const shop = catalogTransport("ok", {
        "/v1/nfts": { data: [], total: 0 },
        "/v1/items": { data: [], total: 0 },
        "/v3/catalog/unified": { data: [], total: 0 },
      });
      let fail = () => {};
      const failing = new Promise<void>((r) => (fail = r));
      let down = true;
      let asked = 0;
      let tokenReads = 0;
      const transport = async (req: TransportRequest) => {
        const url = new URL(req.url, "http://shop.test");
        if (url.pathname.endsWith("/v1/nfts") && url.searchParams.get("tokenId")) tokenReads++;
        if (!url.pathname.endsWith("/v3/catalog/token-resale")) return shop(req);
        asked++;
        if (down) {
          await failing;
          return { status: 500, body: "{}" };
        }
        return { status: 200, body: JSON.stringify({ ...RESALE_WEARABLE, itemId: "0" }) };
      };
      tokenPage({ session: "web3", client: createShopClient({ base: "http://shop.test", mode: "canonical", transport, signer: null }) });
      await waitFor(() => expect(asked).toBeGreaterThan(0));
      expect(screen.queryByTestId("item-not-found")).toBeNull();
      fail();
      const failed = await screen.findByTestId("item-error");
      expect(screen.queryByTestId("item-not-found")).toBeNull();
      down = false;
      const before = tokenReads;
      fireEvent.click(within(failed).getByRole("button"));
      expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(catalogFixtures.RESALE_WEARABLE.name);
      expect(tokenReads).toBe(before);
    });

    it.each(["MATIC", "ETHEREUM"] as const)("should be the token's on its page (%s)", async (network) => {
      onTestFinished(marketplaceOn());
      const row = catalogFixtures.tokenNft();
      const { asked, overrides } = recorded([]);
      tokenPage({
        session: "web3",
        overrides: {
          ...overrides,
          "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, ...ON[network], itemId: ITEM_ID }, order: null }], total: 1 } : { data: [], total: 0 }),
        },
      });
      await waitFor(() => expect(asked).toEqual(only(network)));
    });
  });

  it("should show up to three related items on sale, each linking to its page, with View all", async () => {
    itemPage({ overrides: soldOut(), host: fixtureHost("signedOut", undefined, { onSignIn: () => undefined }) });
    const similar = await screen.findByTestId("detail-similar");
    expect(within(similar).getByRole("heading", { name: "Similar products on sale" })).toBeTruthy();
    const links = within(similar).getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/shop/item/"));
    expect(links.length).toBeGreaterThan(0);
    expect(links.length).toBeLessThanOrEqual(3);
    for (const link of links) expect(link).toHaveAccessibleName();
    // The rail shows what's on sale, and so does the list its View all opens.
    const all = new URL(within(similar).getByRole("link", { name: /view all/i }).getAttribute("href")!, "http://shop.test");
    expect(all.searchParams.get("status")).toBe("on_sale");
    expect(all.pathname).toBe(`/shop/collection/${BOOK.collection}`);
  });
});

describe("the description", () => {
  const LONG = "A hat for the discerning nacho, stitched by hand from the finest corn. ".repeat(3).trim();
  const answers: CatalogAnswers = { "/v1/items": { data: [{ ...ITEM_META, data: { wearable: { ...ITEM_META.data.wearable, description: LONG } } }], total: 1 } };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function layout(scrollHeight: number) {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
        }
        observe() {
          this.cb();
        }
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(scrollHeight);
  }

  it("a long description that fits the four lines has no Read more", async () => {
    layout(120);
    itemPage({ overrides: answers });
    expect(await screen.findByText(LONG)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Read more" })).toBeNull();
  });

  it("a description the clamp cuts offers Read more, then Show less", async () => {
    layout(240);
    itemPage({ overrides: answers });
    fireEvent.click(await screen.findByRole("button", { name: "Read more" }));
    expect(screen.getByText(LONG)).toHaveAttribute("data-expanded");
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getByText(LONG)).not.toHaveAttribute("data-expanded");
  });
});

describe("the slots the item hides", () => {
  // Entities stay cached for the page's life, keyed by peer: each test reads from its own.
  let peers = 0;
  beforeEach(() => {
    (window as unknown as { __CATALYST_BASE__?: string }).__CATALYST_BASE__ = `https://hides-peer-${++peers}.test`;
  });
  afterEach(() => {
    delete (window as unknown as { __CATALYST_BASE__?: string }).__CATALYST_BASE__;
  });

  function entity(data: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        const body = url.endsWith("/content/entities/active") ? [{ pointers: [ITEM_META.urn], metadata: { data } }] : [];
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
  }

  it("lists what the wearable hides and replaces under Hides, its own slot aside, each with its slot icon", async () => {
    entity({ category: "hat", hides: ["hair", "hat", "eyewear"], replaces: ["tiara"] });
    itemPage();
    const hides = await screen.findByTestId("detail-hides");
    expect(within(hides).getByRole("heading", { name: "Hides" })).toBeTruthy();
    expect(within(hides).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["hair", "eyewear", "tiara"]);
    expect(within(hides).getAllByRole("listitem").every((li) => li.querySelector("svg"))).toBe(true);
    expect(within(hides).queryByRole("link")).toBeNull();
  });

  it("lists the slots a skin covers, each with its icon, its hands body part left to HANDS WEAR", async () => {
    entity({ category: "skin" });
    itemPage();
    const hides = await screen.findByTestId("detail-hides");
    const items = within(hides).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toContain("hands wear");
    expect(items.map((li) => li.textContent)).not.toContain("hands");
    expect(items.every((li) => li.querySelector("svg"))).toBe(true);
  });

  it("lists the hands, with their icon, where the entity names them", async () => {
    entity({ category: "skin", hides: ["hands"] });
    itemPage();
    const hides = await screen.findByTestId("detail-hides");
    const hands = within(hides).getAllByRole("listitem").find((li) => li.textContent === "hands");
    expect(hands?.querySelector("svg")).toBeTruthy();
  });

  it("lists only what a top declares, not the hands the platform hides by default", async () => {
    entity({ category: "upper_body", hides: ["lower_body"] });
    itemPage();
    const hides = await screen.findByTestId("detail-hides");
    expect(within(hides).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["lower body"]);
  });

  // The page has its answer once the hides query holds it: [] for nothing hidden, null for an entity it couldn't read.
  const hidesAnswer = () => peekShopQuery<string[] | null>(["item-hides", ITEM_META.urn]);

  it("lists only the slot names of an entity whose lists hold something else, and keeps the page up", async () => {
    entity({ category: "hat", hides: ["hair", null, 3, { slot: "eyewear" }], replaces: "tiara" });
    itemPage();
    const hides = await screen.findByTestId("detail-hides");
    expect(within(hides).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["hair"]);
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
  });

  it("shows no Hides for a wearable that hides nothing", async () => {
    entity({ category: "hat" });
    itemPage();
    await waitFor(() => expect(hidesAnswer()).toEqual([]));
    expect(screen.getByTestId("detail-tags")).toBeTruthy();
    expect(screen.queryByTestId("detail-hides")).toBeNull();
  });

  it("shows no Hides for a wearable whose entity can't be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        return url.endsWith("/content/entities/active")
          ? new Response("unavailable", { status: 503 })
          : new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    itemPage();
    await waitFor(() => expect(hidesAnswer()).toBeNull());
    expect(screen.getByTestId("detail-tags")).toBeTruthy();
    expect(screen.queryByTestId("detail-hides")).toBeNull();
  });
});

describe("the token route (one existing copy)", () => {
  beforeEach(() => marketplaceOn());
  describe("when the account bought it here and its reads still say its seller has it", () => {
    const bought = (account: string, chainId = 137) => (startBuying({ contractAddress: COLLECTION, tokenId: TOKEN_ID, chainId }, account), confirmBought({ kind: "token", contractAddress: COLLECTION, tokenId: TOKEN_ID, hash: `0x${"d".repeat(64)}`, tradeId: null }, account, chainId));
    const visit = () => tokenPage({ session: "web3", offers: { kind: "resale" } });

    it("should show who has it now once its last owner is back in the tab, with the page on screen meanwhile", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => (focusManager.setFocused(undefined), void vi.useRealTimers()));
      const me = fixtureHost("web3").identity!.signer;
      let sold = false;
      const nfts = (url: URL) => {
        const row = catalogFixtures.tokenNft(sold ? undefined : me, false);
        const mine = !url.searchParams.get("owner") || !sold;
        return { data: mine ? [row] : [], total: mine ? 1 : 0 };
      };
      setShopClient(catalogClient("ok", { "/v1/nfts": nfts }));
      onTestFinished(() => setShopClient(null));
      tokenPage({ session: "web3", overrides: { "/v1/nfts": nfts } });
      const actions = () => screen.queryAllByRole("link", { name: /transfer|sell/i });
      await waitFor(() => expect(actions().length).toBeGreaterThan(0));
      const heading = screen.getByRole("heading", { level: 1 });
      sold = true;
      await act(async () => void (await vi.advanceTimersByTimeAsync(6_000)));
      expect(actions().length).toBeGreaterThan(0);
      await act(async () => (focusManager.setFocused(false), focusManager.setFocused(true)));
      await waitFor(() => expect(actions()).toEqual([]));
      expect(heading).toBeInTheDocument();
    });

    it("should have a page for a copy just made that the server doesn't know, until it does", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      const me = fixtureHost("web3").identity!.signer;
      let there = false;
      const nfts = () => ({ data: there ? [catalogFixtures.tokenNft(me, false)] : [], total: there ? 1 : 0 });
      setShopClient(catalogClient("ok", { "/v1/nfts": nfts }));
      onTestFinished(() => setShopClient(null));
      const itemId = decodeTokenId(TOKEN_ID).itemId;
      confirmBought({ kind: "copies", contractAddress: COLLECTION, itemId, copies: 1 }, me, 137);
      confirmMinted({ contractAddress: COLLECTION, itemId }, [TOKEN_ID], `0x${"d".repeat(64)}`, { name: "Fresh Hat", image: "", category: "wearable", rarity: "epic" }, me, 137);
      tokenPage({ session: "web3", overrides: { "/v1/nfts": nfts } });
      expect(await screen.findByTestId("token-bought")).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: /Fresh Hat/ })).toBeInTheDocument();
      expect(screen.queryByTestId("payment-panel")).toBeNull();
      expect(screen.queryByRole("link", { name: /transfer|sell/i })).toBeNull();
      there = true;
      await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
      expect(screen.queryByTestId("token-bought")).toBeNull();
      expect((await screen.findAllByRole("link", { name: /transfer|sell/i })).length).toBeGreaterThan(0);
    });

    it("should offer to try again for one made a while ago that nobody can say is still theirs", async () => {
      const me = fixtureHost("web3").identity!.signer;
      let owner: string | null = null;
      let calls = 0;
      onTestFinished(
        setRpcTransport(async (_chain, method) => {
          calls++;
          if (method === "eth_call" && owner) return `0x${owner.slice(2).toLowerCase().padStart(64, "0")}`;
          throw new Error("down");
        }),
      );
      setShopClient(catalogClient("ok", { "/v1/nfts": { data: [], total: 0 } }));
      onTestFinished(() => setShopClient(null));
      const item = { name: "Fresh Hat", image: "", category: "wearable", rarity: "epic" };
      resetConfirmedForTests();
      sessionStorage.setItem("dcl-shop-bought:v1", JSON.stringify([{ kind: "token", contractAddress: COLLECTION, tokenId: TOKEN_ID, hash: `0x${"d".repeat(64)}`, tradeId: null, item, account: me.toLowerCase(), chainId: 137, at: Date.now() - 20 * 60_000 }]));
      tokenPage({ session: "web3", overrides: { "/v1/nfts": { data: [], total: 0 } } });
      const failed = await screen.findByTestId("item-error");
      expect(screen.queryByTestId("item-not-found")).toBeNull();
      // Still nobody to say it: the page goes on saying so, with its way to ask again.
      const asked = calls;
      fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(calls).toBeGreaterThan(asked));
      expect(screen.getByTestId("item-error")).toHaveTextContent("Couldn't load this item");
      owner = me;
      fireEvent.click(within(screen.getByTestId("item-error")).getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("heading", { name: /Fresh Hat/ })).toBeInTheDocument();
    });

    it("should not take the token of another chain at its address for it", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      const me = fixtureHost("web3").identity!.signer;
      const twin = catalogFixtures.tokenNft();
      let polls = 0;
      let first = true;
      const nfts = (url: URL) => {
        const page = catalogFixtures.tokenNft();
        if (url.searchParams.get("owner")) return { data: [], total: 0 };
        // The page's first read is the token's; what is read after it, the other chain's, whatever was asked.
        if (!first) polls++;
        const row = first ? page : { ...twin, nft: { ...twin.nft, chainId: 1, network: "ETHEREUM" } };
        first = false;
        return { data: [row], total: 1 };
      };
      setShopClient(catalogClient("ok", { "/v1/nfts": nfts }));
      onTestFinished(() => setShopClient(null));
      tokenPage({ session: "web3", offers: { kind: "resale" }, overrides: { "/v1/nfts": nfts } });
      await screen.findByTestId("payment-panel");
      act(() => void bought(me));
      await screen.findByTestId("token-bought");
      await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
      expect(polls).toBeGreaterThan(0);
      expect(screen.getByTestId("token-bought")).toBeInTheDocument();
      expect(screen.queryByTestId("payment-panel")).toBeNull();
    });

    it("should offer it again once the chain names another owner, though the account's list still has it", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      const me = fixtureHost("web3").identity!.signer;
      const nfts = (url: URL) => {
        const probe = url.searchParams.get("owner") && url.searchParams.get("network");
        const rows = probe ? [catalogFixtures.tokenNft(me, false)] : url.searchParams.get("owner") ? [] : [catalogFixtures.tokenNft()];
        return { data: rows, total: rows.length };
      };
      setShopClient(catalogClient("ok", { "/v1/nfts": nfts }));
      onTestFinished(() => setShopClient(null));
      onTestFinished(
        setRpcTransport(async (_chain, method) => {
          if (method === "eth_getTransactionReceipt") return null;
          if (method === "eth_call") return `0x${"0".repeat(24)}${"7".repeat(40)}`;
          throw new Error("down");
        }),
      );
      bought(me);
      tokenPage({ session: "web3", offers: { kind: "resale" }, overrides: { "/v1/nfts": nfts } });
      await screen.findByTestId("token-bought");
      await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
      expect(screen.getByTestId("token-bought")).toBeInTheDocument();
      await act(async () => void (await vi.advanceTimersByTimeAsync(100_000)));
      expect(screen.queryByTestId("token-bought")).toBeNull();
      expect(screen.getByTestId("payment-panel")).toBeInTheDocument();
    });

    it("should say so after a reload once the chain names the buyer, while the page's own read is behind", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      const me = fixtureHost("web3").identity!.signer;
      let page = catalogFixtures.tokenNft();
      const nfts = (url: URL) => {
        const probe = url.searchParams.get("owner") && url.searchParams.get("network");
        const rows = probe ? [catalogFixtures.tokenNft(me, false)] : url.searchParams.get("owner") && page.nft.owner !== me ? [] : [page];
        return { data: rows, total: rows.length };
      };
      setShopClient(catalogClient("ok", { "/v1/nfts": nfts }));
      onTestFinished(() => setShopClient(null));
      onTestFinished(
        setRpcTransport(async (_chain, method) => {
          if (method === "eth_call") return `0x${me.slice(2).toLowerCase().padStart(64, "0")}`;
          throw new Error("down");
        }),
      );
      bought(me);
      const kept = sessionStorage.getItem("dcl-shop-bought:v1")!;
      resetConfirmedForTests();
      sessionStorage.setItem("dcl-shop-bought:v1", kept);
      tokenPage({ session: "web3", offers: { kind: "resale" }, overrides: { "/v1/nfts": nfts } });
      await screen.findByTestId("token-bought");
      await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
      expect(screen.getByTestId("token-bought")).toBeInTheDocument();
      expect(screen.queryByTestId("payment-panel")).toBeNull();
      page = catalogFixtures.tokenNft(me, false);
      await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
      expect(screen.queryByTestId("token-bought")).toBeNull();
      expect((await screen.findAllByRole("link", { name: /transfer|sell/i })).length).toBeGreaterThan(0);
    });

    it("should go on saying so while the page's own read is behind the account's list, and stop once it isn't", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      const me = fixtureHost("web3").identity!.signer;
      let page = catalogFixtures.tokenNft();
      const nfts = (url: URL) => {
        // The probe names the network; the account's own read of the token still finds nothing.
        const probe = url.searchParams.get("owner") && url.searchParams.get("network");
        const rows = probe ? [catalogFixtures.tokenNft(me, false)] : url.searchParams.get("owner") && page.nft.owner !== me ? [] : [page];
        return { data: rows, total: rows.length };
      };
      setShopClient(catalogClient("ok", { "/v1/nfts": nfts }));
      onTestFinished(() => setShopClient(null));
      bought(me);
      tokenPage({ session: "web3", offers: { kind: "resale" }, overrides: { "/v1/nfts": nfts } });
      await screen.findByTestId("token-bought");
      await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
      expect(screen.getByTestId("token-bought")).toBeInTheDocument();
      expect(screen.queryByTestId("payment-panel")).toBeNull();
      page = catalogFixtures.tokenNft(me, false);
      await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
      expect(screen.queryByTestId("token-bought")).toBeNull();
      expect((await screen.findAllByRole("link", { name: /transfer|sell/i })).length).toBeGreaterThan(0);
    });

    it("should say nothing of a token bought on another chain, at the same address and number", async () => {
      bought(fixtureHost("web3").identity!.signer, 1);
      visit();
      expect(await screen.findByTestId("payment-panel")).toBeInTheDocument();
      expect(screen.queryByTestId("token-bought")).toBeNull();
    });

    it("should say so, with nothing to buy or offer, and no owner's action", async () => {
      bought(fixtureHost("web3").identity!.signer);
      visit();
      expect(await screen.findByTestId("token-bought")).toHaveTextContent("You bought this. It can take a few minutes before you can sell or transfer it.");
      for (const id of ["payment-panel", "cta-buy", "cta-make-offer", "activity-make-offer", "detail-not-for-sale", "owner-actions"]) expect(screen.queryByTestId(id)).toBeNull();
      expect(screen.queryByRole("link", { name: /transfer|sell/i })).toBeNull();
    });

    it.each(["web3", "signedOut"] as const)("should leave it for sale to anybody else (%s), before what was bought is forgotten", async (session) => {
      bought(`0x${"6".repeat(40)}`);
      tokenPage({ session, offers: { kind: "resale" } });
      expect(await screen.findByTestId("payment-panel")).toBeInTheDocument();
      expect(screen.queryByTestId("token-bought")).toBeNull();
    });
  });
  describe("for an email account that holds MANA on Polygon, and can't send on Ethereum", () => {
    const visit = (chain: { chainId: number; network: string } | null, offers: Parameters<typeof ShopHarness>[0]["offers"], session: Partial<Parameters<typeof ShopHarness>[0]> = { session: "web2" }) => {
      onTestFinished(marketplaceOn());
      const row = catalogFixtures.tokenNft();
      const overrides: CatalogAnswers = chain ? { "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, ...chain } }], total: 1 } : { data: [], total: 0 }) } : {};
      return render(
        <ShopManaHeldContext.Provider value={true}>
          <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} {...session} overrides={overrides} offers={offers}>
            <ItemDetailRoute />
          </ShopHarness>
        </ShopManaHeldContext.Provider>,
      );
    };
    const sold = (chainId: ChainId, spec: Partial<Parameters<typeof serverOffer>[0]>): OfferSource => async (queries, session) => {
      const offer = serverOffer({ asset: tokenAsset(chainId, BOOK.collection, TOKEN_ID), kind: "wearable", sale: "secondary", price: { usdWei: 10n ** 18n }, venues: { mana: BOOK.marketplace }, call: { kind: "accept" }, ...spec }, session);
      return Object.fromEntries(queries.map((q) => [q.key, offer]));
    };

    it("sells it a resale on Polygon", async () => {
      visit(null, fixtureOfferSource({ kind: "resale" }));
      expect(await screen.findByTestId("payment-panel")).toBeTruthy();
      expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    });

    // Each of these only the buyer's own transaction settles, which it has no way to send: it is on sale, so the page shows
    // its price, with no button that leads nowhere and no word of a wallet (test/unit/email-account-copy.ts reads the whole page).
    it.each<[string, { chainId: number; network: string } | null, OfferSource]>([
      ["on Ethereum", { chainId: 1, network: "ETHEREUM" }, sold(CHAIN.ETHEREUM, { venues: { mana: BOOK.ethMarketplace } })],
      ["listed on an older marketplace", null, sold(CHAIN.POLYGON, { price: { manaWei: (12n * 10n ** 18n) as ManaWei }, venues: { mana: BOOK.legacy }, call: { kind: "one", asset: tokenAsset(CHAIN.POLYGON, BOOK.collection, TOKEN_ID) } })],
      ["priced under what the relay takes", null, sold(CHAIN.POLYGON, { price: { usdWei: 4n * 10n ** 17n }, belowMinimum: true })],
    ])("shows it the price of a token %s, and no Buy", async (_, chain, offers) => {
      visit(chain, offers);
      expect(within(await screen.findByTestId("payment-panel")).getByTestId("item-price")).toHaveTextContent(/\d/);
      expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
      expect(screen.queryByRole("button", { name: /^(Buy|Connect)/ })).toBeNull();
    });

    const ETHEREUM = { chainId: 1, network: "ETHEREUM" };
    /** On sale on Ethereum with a signed listing, or with an order of the older marketplace. */
    const ON_ETHEREUM: [string, OfferSource][] = [
      ["a signed listing", sold(CHAIN.ETHEREUM, { venues: { mana: BOOK.ethMarketplace } })],
      ["an older order", sold(CHAIN.ETHEREUM, { price: { manaWei: (12n * 10n ** 18n) as ManaWei }, venues: { mana: BOOK.legacy }, call: { kind: "one", asset: tokenAsset(CHAIN.ETHEREUM, BOOK.collection, TOKEN_ID) } as never })],
    ];

    describe("whose sign-in here ended", () => {
      const ended = (signIn?: () => void) => fixtureHost("web2", undefined, { signerAway: () => "managed", provider: () => null, onConnectWallet: vi.fn(), onSignIn: signIn });

      it.each(ON_ETHEREUM)("shows the price of %s and Sign in, while email accounts buy on Ethereum", async (_, offers) => {
        const signIn = vi.fn();
        const view = visit(ETHEREUM, offers, { host: ended(signIn), remoteFlags: { "dapps-shop-ethereum-by-email": true } });
        const panel = await screen.findByTestId("payment-panel");
        expect(within(panel).getByTestId("item-price")).toHaveTextContent(/\d/);
        fireEvent.click(await within(panel).findByTestId("cta-sign-in"));
        expect(signIn).toHaveBeenCalledOnce();
        expect(within(panel).getByRole("alert")).toHaveTextContent(/^Sign in again to continue\.$/);
        expect(view.container).not.toHaveTextContent(/wallet/i);
      });

      it.each(["failed", "routeMissing"] as const)("asks it to try the price again, not to sign in, while the price can't be read (%s), then to sign in once it is", async (outcome) => {
        let out = true;
        const unread = fixtureOfferSource(outcome);
        const offers: OfferSource = (...ask) => (out ? unread(...ask) : ON_ETHEREUM[0]![1](...ask));
        visit(ETHEREUM, offers, { host: ended(vi.fn()), remoteFlags: { "dapps-shop-ethereum-by-email": true } });
        const outage = await screen.findByTestId("payment-outage");
        await act(async () => {});
        expect(screen.queryByTestId("cta-sign-in")).toBeNull();
        expect(screen.queryByText("Sign in again to continue.")).toBeNull();
        out = false;
        fireEvent.click(within(outage).getByRole("button"));
        expect(await screen.findByTestId("cta-sign-in")).toBeInTheDocument();
        expect(screen.queryByTestId("payment-outage")).toBeNull();
      });

      it.each(ON_ETHEREUM)("shows the price of %s alone while they don't: signing in wouldn't let it buy", async (_, offers) => {
        visit(ETHEREUM, offers, { host: ended(vi.fn()) });
        const panel = await screen.findByTestId("payment-panel");
        expect(within(panel).getByTestId("item-price")).toHaveTextContent(/\d/);
        await act(async () => {});
        expect(screen.queryByTestId("cta-sign-in")).toBeNull();
        expect(within(panel).queryByRole("alert")).toBeNull();
      });
    });

    it.each(ON_ETHEREUM)("still sells %s to an account whose wallet isn't in this browser", async (_, offers) => {
      visit(ETHEREUM, offers, { host: fixtureHost("web3", undefined, { web3Usable: false, signerAway: () => "web3", provider: () => null, onConnectWallet: vi.fn(), onSignIn: vi.fn() }) });
      const panel = await screen.findByTestId("payment-panel");
      expect(within(panel).getByTestId("item-price")).toHaveTextContent(/\d/);
      expect(within(panel).getAllByRole("button", { name: /^(Buy|Connect)/ })[0]).toBeEnabled();
      expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    });

    // It may be an email account, whatever the wallet here answers: on Polygon's network, with its account never said, none,
    // refused, another's, or the very same.
    describe.each<[string, (() => Promise<unknown>) | null]>([
      ["there is no wallet here", null],
      ["the wallet here never says its account", () => new Promise(() => {})],
      ["the wallet here has no account to say", async () => []],
      ["the wallet here refuses to say its account", () => Promise.reject(new Error("locked"))],
      ["the wallet here is on another account", async () => [BOOK.reseller]],
      ["the wallet here is on its account", async () => [BOOK.buyer]],
    ])("when nobody recorded how it signed in and %s", (_when, accounts) => {
      it.each(ON_ETHEREUM)("shows the price of %s and asks to sign in again, with nothing of a wallet", async (_, offers) => {
        const asked: string[] = [];
        const signIn = vi.fn();
        const provider = accounts && {
          request: async ({ method }: { method: string }) => {
            asked.push(method);
            return method === "eth_accounts" ? accounts() : method === "eth_chainId" ? "0x89" : null;
          },
          on: () => {},
          removeListener: () => {},
        };
        const view = visit(ETHEREUM, offers, { host: fixtureHost("web3", undefined, { web3Usable: false, signerAway: () => null, provider: () => provider as never, onConnectWallet: vi.fn(), onSignIn: signIn }) });
        const panel = await screen.findByTestId("payment-panel");
        expect(within(panel).getByTestId("item-price")).toHaveTextContent(/\d/);
        expect(within(panel).getByRole("alert")).toHaveTextContent(/^Sign in again to continue\.$/);
        await act(async () => {});
        expect(screen.queryByRole("button", { name: /^(Buy with|Connect|Make an offer)/ })).toBeNull();
        expect(view.container).not.toHaveTextContent(/wallet/i);
        fireEvent.click(within(panel).getByTestId("cta-sign-in"));
        expect(signIn).toHaveBeenCalledOnce();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(asked.filter((method) => !["eth_accounts", "eth_chainId"].includes(method))).toEqual([]);
      });
    });
  });

  // A review paid from a wallet belongs to who opened it: another tab can sign someone else in while it is open.
  describe.each<[string, string | null]>([
    ["a signed listing", "trade-eth-42"],
    ["an older order", null],
  ])("the review of %s on Ethereum, opened from a wallet", (_kind, tradeId) => {
    const PRICE = 12n * 10n ** 18n;
    const dialog = tradeId ? "land-trade-buy" : "legacy-order-buy";
    it.each<[string, ReturnType<typeof fixtureHost>]>([
      ["an email account signs in", fixtureHost("web2", BOOK.reseller)],
      ["the same address signs in with an email", fixtureHost("web2")],
      ["nobody knows how it signed in", fixtureHost("web3", undefined, { web3Usable: false, signerAway: () => null, onSignIn: vi.fn() })],
      ["another wallet signs in", fixtureHost("web3", BOOK.reseller)],
    ])("is gone at once when %s, and doesn't come back on its own", async (_when, next) => {
      onTestFinished(marketplaceOn());
      const asked: string[] = [];
      const provider = {
        request: async ({ method }: { method: string }) => {
          asked.push(method);
          return method === "eth_accounts" ? [BOOK.buyer] : method === "eth_chainId" ? "0x89" : null;
        },
        on: () => {},
        removeListener: () => {},
      };
      const wallet = fixtureHost("web3", undefined, { web3Usable: true, provider: () => provider as never });
      const row = catalogFixtures.tokenNft();
      const order = { id: "order-42", marketplaceAddress: BOOK.ethMarketplace.contract, price: PRICE.toString(), chainId: 1, tradeId, owner: row.nft.owner };
      const client = catalogClient("ok", {
        "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, chainId: 1, network: "ETHEREUM" }, order }], total: 1 } : { data: [], total: 0 }),
      });
      const asset = tokenAsset(CHAIN.ETHEREUM, BOOK.collection, TOKEN_ID);
      const offers: OfferSource = async (queries, session) => {
        const offer = serverOffer({ asset, kind: "wearable", sale: "secondary", price: { manaWei: PRICE as ManaWei }, venues: { mana: BOOK.ethMarketplace }, call: tradeId ? { kind: "accept" } : { kind: "one", asset } } as never, session)!;
        return Object.fromEntries(queries.map((q) => [q.key, offer]));
      };
      let signIn!: (host: ReturnType<typeof fixtureHost>) => void;
      const Page = () => {
        const [host, setHost] = useState(wallet);
        signIn = setHost;
        return (
          <ShopWalletProvider host={host}>
            <ItemDetailRoute />
          </ShopWalletProvider>
        );
      };
      render(
        <ShopManaHeldContext.Provider value={true}>
          <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} host={wallet} client={client} offers={offers}>
            <Page />
          </ShopHarness>
        </ShopManaHeldContext.Provider>,
      );
      const buy = await screen.findByTestId("cta-buy");
      await waitFor(() => expect(buy).toBeEnabled());
      fireEvent.click(buy);
      expect(await screen.findByTestId(dialog)).toBeInTheDocument();
      act(() => signIn(next));
      expect(screen.queryByTestId(dialog)).toBeNull();
      expect(document.body).not.toHaveTextContent(/web3 wallet|your wallet|switch to/i);
      act(() => signIn(wallet));
      await screen.findByTestId("cta-buy");
      expect(screen.queryByTestId(dialog)).toBeNull();
      expect(asked.filter((method) => !["eth_accounts", "eth_chainId"].includes(method))).toEqual([]);
    });
  });

  it.each<[string, string | null]>([
    ["a signed listing", "trade-eth-42"],
    ["an older order", null],
  ])("follows the purchase of %s to its end before another wallet can buy, and shows it nothing of it", async (_kind, tradeId) => {
    onTestFinished(marketplaceOn());
    const PRICE = 12n * 10n ** 18n;
    const SALE = `0x${"d".repeat(64)}`;
    const wallet = fakeWallet({ chainId: 1 });
    manaOnEthereum(wallet.address);
    const seller = catalogFixtures.tokenNft().nft.owner;
    const listed = { [COLLECTION]: heldBy(tradeId ? RESELLER : seller, BOOK.ethMarketplace.contract), ...(tradeId ? {} : { [BOOK.ethMarketplace.contract]: orderedBy(seller, PRICE) }) };
    onTestFinished(fakeChain({ contracts: { ...listed, [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n } } }));
    let settle!: () => void;
    const receipt = new Promise<void>((resolve) => (settle = resolve));
    const executor = vi.mocked(tradeId ? buyTradeWithMana : executeLegacyOrder);
    executor.mockClear();
    executor.mockImplementationOnce(async (opts: { onSubmitted?: (hash: string) => void }) => {
      opts.onSubmitted?.(SALE);
      await receipt;
      return SALE;
    });
    let reads = 0;
    const row = catalogFixtures.tokenNft();
    const order = { id: "order-42", marketplaceAddress: BOOK.ethMarketplace.contract, price: PRICE.toString(), chainId: 1, tradeId, owner: row.nft.owner };
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => {
        if (!url.searchParams.get("tokenId") || url.searchParams.get("owner")) return { data: [], total: 0 };
        reads += 1;
        return { data: [{ ...row, nft: { ...row.nft, chainId: 1, network: "ETHEREUM" }, order }], total: 1 };
      },
      "/v1/trades/trade-eth-42": {
        ok: true,
        data: {
          ...resaleTrade({
            id: "trade-eth-42",
            chainId: CHAIN.ETHEREUM,
            network: "ETHEREUM",
            contract: BOOK.ethMarketplace.contract,
            sent: [{ assetType: TRADE_ASSET.ERC721, contractAddress: COLLECTION, tokenId: TOKEN_ID, extra: "0x" }],
            received: [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(CHAIN.ETHEREUM).address, amount: PRICE.toString(), extra: "0x", beneficiary: RESELLER as EvmAddress }],
          }),
          createdAt: Date.now(),
        },
      },
    });
    const asset = tokenAsset(CHAIN.ETHEREUM, BOOK.collection, TOKEN_ID);
    const offers: OfferSource = async (queries, session) => {
      const offer = serverOffer({ asset, kind: "wearable", sale: "secondary", price: { manaWei: PRICE as ManaWei }, venues: { mana: BOOK.ethMarketplace }, call: tradeId ? { kind: "accept" } : { kind: "one", asset } } as never, session)!;
      return Object.fromEntries(queries.map((q) => [q.key, offer]));
    };
    const first = fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet });
    const other = fakeWallet({ chainId: 1, key: `0x${"2".repeat(64)}` });
    let signIn!: (host: typeof first) => void;
    const Page = () => {
      const [host, setHost] = useState(first);
      // As the site does when the account changes.
      signIn = (next) => (purchasesChangeHands(next.identity!.signer, host.identity!.signer), setHost(next));
      return (
        <ShopWalletProvider host={host}>
          <ItemDetailRoute />
        </ShopWalletProvider>
      );
    };
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} host={first} client={client} offers={offers}>
        <Page />
      </ShopHarness>,
    );
    const button = await screen.findByTestId("cta-buy");
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    const confirm = await screen.findByTestId("order-buy");
    await waitFor(() => expect(confirm).toBeEnabled());
    await waitFor(() => expect(confirm).not.toHaveAttribute("aria-busy", "true"));
    await act(async () => fireEvent.click(confirm));
    expect(executor).toHaveBeenCalledOnce();
    act(() => signIn(fixtureHost("web3", other.address as EvmAddress, { provider: () => other })));
    await waitFor(() => expect(screen.getByTestId("cta-buy")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("buy-waits")).toHaveTextContent("Another purchase from this page is still finishing. You can buy once it ends.");
    expect(screen.getByTestId("cta-buy")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByTestId("cta-buy"));
    expect(screen.queryByRole("dialog")).toBeNull();
    const before = reads;
    await act(async () => settle());
    expect(screen.queryByTestId("order-complete")).toBeNull();
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId("cta-buy")).not.toHaveAttribute("aria-disabled", "true"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(executor).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("buy-waits")).toBeNull();
    expect(other.sent).toEqual([]);
  });

  describe("for an email account that can send on Ethereum", () => {
    const ETHEREUM = { chainId: 1, network: "ETHEREUM" };
    const ORDER_PRICE = 12n * 10n ** 18n;
    beforeEach(() => {
      onTestFinished(marketplaceOn());
      onTestFinished(() => {
        capability.on = false;
        ethereumPay.props = null;
      });
    });

    /** The token page of one sale on `chain`, and everything the page asks for. */
    const visit = async ({ holds = false, sends = true, chain = ETHEREUM, nft = {}, tradeId = null, price = ORDER_PRICE.toString(), onSale = true, contract = COLLECTION }: { contract?: string; onSale?: boolean; holds?: boolean; sends?: boolean; chain?: { chainId: number; network: string }; nft?: object; tradeId?: string | null; price?: string } = {}) => {
      capability.on = sends;
      invalidateShopQueries();
      const asked = new Set<string>();
      const offers: OfferSource = async (queries, session) => {
        for (const q of queries) asked.add(`offer ${q.key}`);
        const offer = serverOffer({ asset: tokenAsset(CHAIN.ETHEREUM, BOOK.collection, TOKEN_ID), kind: "wearable", sale: "secondary", price: { usdWei: 10n ** 18n }, venues: { mana: BOOK.ethMarketplace }, call: { kind: "accept" } }, session);
        return Object.fromEntries(queries.map((q) => [q.key, offer]));
      };
      const row = catalogFixtures.tokenNft();
      const order = { id: "order-42", marketplaceAddress: BOOK.ethMarketplace.contract, price, chainId: chain.chainId, tradeId, owner: row.nft.owner };
      const client = catalogClient("ok", {
        "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, ...chain, ...nft, ...(onSale ? {} : { activeOrderId: null }) }, order: onSale ? order : null }], total: 1 } : { data: [], total: 0 }),
        "/v1/orders": { data: [], total: 0 },
        "/v1/bids": { results: [], total: 0 },
      });
      const view = render(
        <ShopManaHeldContext.Provider value={holds}>
          <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${contract}/${TOKEN_ID}`} session="web2" client={client} offers={offers}>
            <ItemDetailRoute />
          </ShopHarness>
        </ShopManaHeldContext.Provider>,
      );
      expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
      const all = () => [...new Set([...asked, ...client.calls.map((call) => `${call.method} ${call.url} ${call.body ?? ""}`)])].sort();
      return { view, all };
    };

    it("offers the token of an Ethereum sale, asking for exactly what it asks while it holds MANA on Polygon too", async () => {
      const holder = await visit({ holds: true });
      await screen.findByTestId("cta-buy-ethereum");
      const asked = holder.all();
      expect(asked.some((request) => request.startsWith("offer "))).toBe(true);
      holder.view.unmount();
      const sender = await visit();
      expect(await screen.findByTestId("cta-buy-ethereum")).toHaveAccessibleName("Buy with MANA");
      await waitFor(() => expect(sender.all()).toEqual(asked));
    });

    it("offers no resale of a Polygon copy: the token's own chain decides", async () => {
      await visit({ chain: { chainId: 137, network: "MATIC" } });
      expect(screen.queryByTestId("payment-panel")).toBeNull();
    });

    it("hands the purchase the order's price, and the one the page shows to compare it with", async () => {
      await visit();
      fireEvent.click(await screen.findByTestId("cta-buy-ethereum"));
      await waitFor(() => expect(ethereumPay.props).toMatchObject({ open: true, manaQuote: null, listing: { tradeId: null, orderId: "order-42", price: ORDER_PRICE } }));
      // The copy it buys, named as the page's heading names it.
      expect(ethereumPay.props).toMatchObject({ item: { name: screen.getByRole("heading", { level: 1 }).textContent } });
      const { quoted } = (ethereumPay.props as unknown as { listing: { quoted: bigint } }).listing;
      expect(quoted).not.toBe(ORDER_PRICE);
      expect(screen.getByTestId("item-price")).toHaveTextContent(formatMana(quoted as ManaWei, { group: true }));
    });

    it("stands, and sells nothing on Ethereum, when the order's price can't be read", async () => {
      await visit({ price: "twelve" });
      expect(await screen.findByTestId("payment-panel")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Buy/ })).toBeNull();
      expect(screen.queryByTestId("cta-buy-ethereum")).toBeNull();
    });

    it("still shows what the account sent for a token that isn't on sale any more", async () => {
      onTestFinished(() => localStorage.clear());
      const now = vi.getRealSystemTime();
      const purchase = purchaseKey({ kind: "legacy", order: { contractAddress: COLLECTION, tokenId: TOKEN_ID, price: "1", chainId: 1 }, item: { name: "", kind: "" } }, 1);
      localStorage.setItem(`dcl:shop:eth-sends:v1:${BOOK.buyer.toLowerCase()}`, JSON.stringify([{ purchase, step: "buy", attempt: "a", hash: `0x${"1".repeat(64)}`, nonce: 1, maxFee: "1", sentAt: now }]));
      await visit({ onSale: false });
      await screen.findByTestId("detail-not-for-sale");
      fireEvent.click(screen.getByRole("button", { name: "View purchase" }));
      await waitFor(() => expect(ethereumPay.props).toMatchObject({ open: true, listing: null, kept: { key: purchase } }));
    });

    it.each([true, false])("takes an offer from the buy section, the token on sale or not (%s)", async (onSale) => {
      await visit({ onSale });
      fireEvent.click(await screen.findByTestId("cta-make-offer"));
      await screen.findByLabelText("Offer amount");
      expect(screen.getByRole("dialog", { name: "Make an offer" })).toBeInTheDocument();
    });

    it("isn't shown the offer where it can't send there, though it holds MANA on Polygon: only on that network", async () => {
      const { view } = await visit({ holds: true, sends: false });
      expect(await screen.findByTestId("payment-panel")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Buy/ })).toBeNull();
      expect(screen.queryByRole("tab", { name: /Offers/ })).toBeNull();
      expect(screen.queryByTestId("cta-make-offer")).toBeNull();
      view.unmount();
      await visit({ holds: true, sends: false, chain: { chainId: 137, network: "MATIC" } });
      await screen.findByTestId("payment-panel");
      await waitFor(() => expect(screen.getByTestId("cta-make-offer")).toBeInTheDocument());
    });

    it("takes an offer on a token on Ethereum, for 7 days unless another date is picked", async () => {
      await visit();
      fireEvent.click(await screen.findByRole("tab", { name: /Offers/ }));
      fireEvent.click(await screen.findByTestId("activity-make-offer"));
      // The dialog that says it is loading gives way to the one with the form.
      await screen.findByLabelText("Offer amount");
      const dialog = screen.getByRole("dialog", { name: "Make an offer" });
      expect(within(dialog).getByText(/Offers last 7 days unless you pick another date/)).toBeInTheDocument();
    });

    it("sells it a used NAME, with no offer to make on it and no wallet to connect", async () => {
      const REGISTRAR = BOOK.registrar.contract.toLowerCase();
      const { view } = await visit({ contract: REGISTRAR, nft: { category: "ens", contractAddress: REGISTRAR, itemId: null, data: { ens: { subdomain: "nacho" } } } });
      fireEvent.click(await screen.findByTestId("cta-buy-ethereum"));
      await waitFor(() => expect(ethereumPay.props).toMatchObject({ open: true, subject: "This NAME", item: { name: "Nacho Hat.dcl.eth", kind: "NAME" }, listing: { contractAddress: REGISTRAR, price: ORDER_PRICE } }));
      expect(screen.queryByTestId("cta-make-offer")).toBeNull();
      expect(view.container).not.toHaveTextContent(/wallet/i);
    });

    it("offers a token sold by a signed trade, which no resale list names", async () => {
      await visit({ nft: { itemId: null }, tradeId: "trade-9" });
      fireEvent.click(await screen.findByTestId("cta-buy-ethereum"));
      await waitFor(() => expect(ethereumPay.props).toMatchObject({ subject: "This item", listing: { tradeId: "trade-9" } }));
      const { listing, manaQuote } = ethereumPay.props as unknown as { listing: { quoted: bigint }; manaQuote: bigint };
      expect(manaQuote).toBe(listing.quoted);
    });
  });

  it("a web2 session sees the token but no resale to buy: resales are the Marketplace's", async () => {
    tokenPage({ session: "web2", offers: { kind: "resale" } });
    expect(await screen.findByRole("heading", { level: 1, name: "Nacho Hat #42" })).toBeTruthy();
    expect(screen.queryByTestId("payment-panel")).toBeNull();
    expect(screen.queryByTestId("cta-buy")).toBeNull();
  });

  it("signed out, a resale shows its MANA price, and Buy asks to sign in", async () => {
    onTestFinished(marketplaceOn());
    const onSignIn = vi.fn();
    tokenPage({ offers: { kind: "resale" }, host: fixtureHost("signedOut", undefined, { onSignIn }) });
    const buy = await screen.findByTestId("cta-sign-in");
    expect(buy).toHaveTextContent("Buy with MANA");
    expect(screen.getByTestId("item-price")).toHaveTextContent("MANA");
    expect(screen.queryByTestId("pay-credits")).toBeNull();
    // A single copy, which can sell while it waits: it is bought or offered on here, never kept in a cart.
    expect(screen.queryByTestId("cta-add-to-cart")).toBeNull();
    expect(screen.queryByTestId("bar-add-to-cart")).toBeNull();
    // What the buyer needs is told once the account is known, never for a wallet that isn't there.
    expect(screen.queryByText("This purchase is paid in MANA")).toBeNull();
    fireEvent.click(buy);
    expect(onSignIn).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("cta-make-offer"));
    expect(onSignIn).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("web3 resale: MANA is the only choice", async () => {
    tokenPage({ session: "web3", offers: { kind: "resale" } });
    expect(await screen.findByTestId("cta-buy")).toHaveTextContent("Buy with MANA");
    expect(screen.queryByTestId("pay-credits")).toBeNull();
    expect(screen.getByTestId("cta-make-offer")).toBeTruthy();
    expect(screen.queryByTestId("cta-add-to-cart")).toBeNull();
    expect(screen.queryByTestId("bar-add-to-cart")).toBeNull();
  });

  it.each(["web3", "web2"] as const)("Buy with MANA buys the resale over the page, and the cart holds none of it (%s)", async (session) => {
    onTestFinished(marketplaceOn());
    const demo = createDemo({ session, resolvers: { trade: async () => resaleTrade({ id: RESALE_WEARABLE.tradeId! }) } });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
    const { reader, resolvers } = demo.services;
    render(
      <ShopManaHeldContext.Provider value={true}>
        <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} host={demo.host} offers={fixtureOfferSource({ kind: "resale" })}>
          <ShopServicesProvider value={{ reader, resolvers }}>
            <ItemDetailRoute />
          </ShopServicesProvider>
        </ShopHarness>
      </ShopManaHeldContext.Provider>,
    );
    const buy = await screen.findByTestId("cta-buy");
    await waitFor(() => expect(buy).toBeEnabled());
    fireEvent.click(buy);
    const dialog = await screen.findByTestId("buy-modal");
    expect(dialog).toHaveAccessibleName(/^Buy Item — /);
    await waitFor(() => expect(dialog).toHaveTextContent("Paid with MANA on Polygon."));
    expect(dialog).not.toHaveTextContent(/credit/i);
    expect(shopCart.getSnapshot().lines).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("buy-modal")).toBeNull();
    expect(screen.getByTestId("cta-buy")).toBeTruthy();
  });

  it("a resale bought from the page keeps its success up, and the page stops offering it once the dialog closes", async () => {
    onTestFinished(marketplaceOn());
    const demo = createDemo({
      session: "web3",
      lines: [{ offer: (x) => wearableResale(x), listing: { tradeId: RESALE_WEARABLE.tradeId! }, name: "Nacho Hat" }],
      resolvers: { trade: async () => resaleTrade({ id: RESALE_WEARABLE.tradeId! }) },
    });
    demo.cart.clear();
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
    let sold = false;
    const answers = defaultAnswers();
    const unified = answers["/v3/catalog/unified"];
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => {
        const owner = sold ? BOOK.buyer : RESELLER;
        const asked = url.searchParams.get("owner");
        return asked && asked.toLowerCase() !== owner.toLowerCase() ? { data: [], total: 0 } : { data: [tokenNft(owner, !sold)], total: 1 };
      },
      "/v3/catalog/unified": (url: URL) => (sold ? { data: [], total: 0 } : typeof unified === "function" ? (unified as (u: URL) => unknown)(url) : unified),
    });
    const offerSource = fixtureOfferSource({ kind: "resale" });
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} host={demo.host} client={client} offers={offerSource}>
        <ShopServicesProvider value={{ ...demo.services, offerSource }}>
          <ItemDetailRoute />
        </ShopServicesProvider>
      </ShopHarness>,
    );
    const buy = await screen.findByTestId("cta-buy");
    await waitFor(() => expect(buy).toBeEnabled());
    fireEvent.click(buy);
    const pay = await screen.findByTestId("buy-modal-buy");
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.click(pay);
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    await act(async () => fireEvent.click(approve));
    sold = true;
    const done = await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 });
    const reads = () => client.calls.filter((c) => c.url.includes("/v1/nfts")).length;
    const before = reads();
    // The success stays: nothing is read under it.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(reads()).toBe(before);
    expect(screen.getByTestId("buy-modal")).toContainElement(done);
    fireEvent.click(within(screen.getByTestId("buy-modal")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByTestId("cta-buy")).toBeNull());
    expect(demo.cart.getSnapshot().lines).toEqual([]);
  });

  it("with the NFT index down, the token page shows the failed read with its retry, and sells the resale once the index answers", async () => {
    // The token's own read decides which network's copy the catalogue resale is (an address can be shared), so until it
    // answers nothing is for sale, and nothing says "Not for Sale" either.
    const tokenId = encodeTokenId(ITEM_ID, 42n);
    const transport = catalogTransport("ok", {
      "/v3/catalog/token-resale": { ...RESALE_WEARABLE, tokenId },
    });
    const nftReads: string[] = [];
    let indexDown = true;
    const nftsDown = async (req: TransportRequest) => {
      if (!new URL(req.url, "http://shop.test").pathname.endsWith("/v1/nfts")) return transport(req);
      nftReads.push(req.url);
      if (indexDown) return { status: 503, body: JSON.stringify({ error: "Service Unavailable" }) };
      return { status: 200, body: JSON.stringify({ data: [], total: 0 }) };
    };
    tokenPage({ tokenId, session: "web3", offers: { kind: "resale" }, client: createShopClient({ base: "http://shop.test", mode: "canonical", transport: nftsDown, signer: null }) });
    // A direct link has no card to name the item meanwhile, so the whole page is the failed read.
    const failed = await screen.findByTestId("item-error");
    expect(nftReads.length).toBeGreaterThan(0);
    expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    expect(screen.queryByTestId("cta-buy")).toBeNull();

    indexDown = false;
    fireEvent.click(within(failed).getByRole("button"));
    const buy = await screen.findByTestId("cta-buy");
    expect(buy).toHaveTextContent("Buy with MANA");
    await waitFor(() => expect(buy).toBeEnabled());
    expect(screen.queryByTestId("payment-outage")).toBeNull();
  });

  it("an Ethereum collections-v1 token: the rail reads its own item, not the one its ID would shift to", async () => {
    // A v1 token ID doesn't carry its item: 42 would shift to item 0. The NFT row resolves it to item 7.
    expect(itemIdFromTokenId("42")).toBe("0");
    const row = tokenNft();
    const nft = { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: "42", itemId: ITEM_ID, network: "ETHEREUM", chainId: 1 };
    const ethereumRow = (itemId: string, name: string) => ({ ...L1_MINT, itemId, name, tradeId: `trade-ethereum-${itemId}` });
    const asked: { itemId: string | null; network: string | null }[] = [];
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [{ ...row, nft, order: null }], total: 1 } : { data: [], total: 0 }),
      "/v3/catalog/related": (url: URL) => {
        asked.push({ itemId: url.searchParams.get("itemId"), network: url.searchParams.get("network") });
        return { data: [ethereumRow("0", "Other Boots"), ethereumRow(ITEM_ID, "Self Boots")] };
      },
    });
    tokenPage({ tokenId: "42", session: "web2", client });
    const rail = await screen.findByTestId("detail-rail");
    expect(await within(rail).findByText("Other Boots")).toBeTruthy();
    expect(within(rail).queryByText("Self Boots")).toBeNull();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked).toEqual(asked.map(() => ({ itemId: ITEM_ID, network: "ETHEREUM" })));
  });

  it("an Ethereum collections-v1 token's details come from its own item, never from item 0, and from none while no row names one", async () => {
    // A v1 token ID doesn't carry its item: 42 would shift to item 0.
    const row = tokenNft();
    const itemReads: string[] = [];
    const answers = defaultAnswers();
    const reads = (itemId: string | null) => ({
      "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: "42", itemId, network: "ETHEREUM", chainId: 1 }, order: null }], total: 1 } : { data: [], total: 0 }),
      "/v1/items": (url: URL) => {
        if (url.searchParams.get("itemId")) itemReads.push(url.searchParams.get("itemId")!);
        return answers["/v1/items"]!(url);
      },
    });
    const photosOf: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const key = /\/api\/wearables\/([^/]+)\/images/.exec(String(input))?.[1];
      if (key) photosOf.push(key);
      return Response.json({ images: [] });
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    const named = tokenPage({ tokenId: "42", session: "web2", client: catalogClient("ok", reads(ITEM_ID)) });
    await screen.findByRole("heading", { level: 1 });
    await waitFor(() => expect(itemReads).toContain(ITEM_ID));
    expect(itemReads).not.toContain("0");
    await waitFor(() => expect(photosOf).toEqual([`${COLLECTION}-${ITEM_ID}`]));
    named.unmount();

    invalidateShopQueries();
    itemReads.length = 0;
    tokenPage({ tokenId: "42", session: "web2", client: catalogClient("ok", reads(null)) });
    await screen.findByRole("heading", { level: 1 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(itemReads).toEqual([]);
    expect(photosOf).toHaveLength(1);
  });

  /** Ethereum token 42 at the collection's address, whose NFT row names no catalogue item, and the rail's reads. */
  function itemlessEthereumToken() {
    const row = tokenNft();
    const nft = { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: "42", itemId: null, network: "ETHEREUM", chainId: 1 };
    const asked: { itemId: string | null; network: string | null }[] = [];
    const creatorReads: string[] = [];
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [{ ...row, nft, order: null }], total: 1 } : { data: [], total: 0 }),
      "/v3/catalog/items": (url: URL) => {
        if (url.searchParams.get("creator")) creatorReads.push(url.searchParams.get("creator")!);
        return answers["/v3/catalog/items"]!(url);
      },
      "/v3/catalog/related": (url: URL) => {
        asked.push({ itemId: url.searchParams.get("itemId"), network: url.searchParams.get("network") });
        return { data: [] };
      },
    });
    return { client, asked, creatorReads };
  }

  /** A card's item for token 42 at the collection's address, as the navigation hands it over. */
  const tokenCard = (network: string, chainId: number, itemId: string) => ({
    item: { id: `card-${network}-42`, name: "Card Boots", creator: CREATOR, contractAddress: COLLECTION, itemId, tokenId: "42", category: "wearable", rarity: "common", network, chainId, thumbnail: "", priceCredits: 0, gender: null, isSmart: false },
  });

  it("a token page's Offers are that copy's: read by its token, not its item", async () => {
    onTestFinished(marketplaceOn());
    const client = catalogClient("ok", { "/v1/bids": { results: [], total: 0 } });
    tokenPage({ session: "web3", client });
    const activity = await screen.findByTestId("item-activity");
    fireEvent.click(within(activity).getByRole("tab", { name: "Offers" }));
    await waitFor(() => expect(client.calls.some((c) => c.url.includes("/v1/bids"))).toBe(true));
    const bids = new URL(client.calls.find((c) => c.url.includes("/v1/bids"))!.url, "http://shop.test");
    expect(bids.searchParams.get("tokenId")).toBe(TOKEN_ID);
    expect(bids.searchParams.get("itemId")).toBeNull();
  });

  it("an Ethereum collections-v1 token whose item can't be named shows no item activity, never another item's", async () => {
    onTestFinished(marketplaceOn());
    const { client } = itemlessEthereumToken();
    tokenPage({ tokenId: "42", session: "web3", client, state: tokenCard("ETHEREUM", 1, ITEM_ID) });
    expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
    await waitFor(() => expect(client.calls.some((c) => c.url.includes("/v1/nfts"))).toBe(true));
    expect(screen.queryByTestId("item-activity")).toBeNull();
    // Neither its owners nor its offers are read under the token ID's collections-v2 decoding.
    expect(client.calls.some((c) => c.url.includes("/v1/owners") || c.url.includes("/v1/bids"))).toBe(false);
  });

  it("an Ethereum token with no catalogue item and a Polygon card for the same token ID: the related read waits", async () => {
    const { client, asked, creatorReads } = itemlessEthereumToken();
    tokenPage({ tokenId: "42", session: "web2", client, state: tokenCard("MATIC", 137, "9") });
    await waitFor(() => expect(creatorReads.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(asked).toEqual([]);
  });

  it("an Ethereum token with no catalogue item and an Ethereum card for it: the rail reads the card's item", async () => {
    const { client, asked } = itemlessEthereumToken();
    tokenPage({ tokenId: "42", session: "web2", client, state: tokenCard("ETHEREUM", 1, ITEM_ID) });
    await waitFor(() => expect(asked.length).toBeGreaterThan(0));
    expect(asked).toEqual(asked.map(() => ({ itemId: ITEM_ID, network: "ETHEREUM" })));
  });

  it("before the quote answers, a resale still shows MANA only", async () => {
    tokenPage({ session: "web3" });
    const panel = await screen.findByTestId("payment-panel");
    expect(panel.dataset.manaOnly).toBeDefined();
    expect(panel.textContent).not.toMatch(/Credit/);
  });

  it("the owner of a listed copy edits its price or takes it off sale (Figma owner-remove), instead of a purchase", async () => {
    tokenPage({ host: fixtureHost("web3", RESELLER) });
    const manage = await screen.findByTestId("manage-actions");
    expect(within(manage).getByTestId("owner-edit-price")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/sell`);
    expect(within(manage).getByTestId("owner-edit-price").textContent).toBe("Edit price");
    expect(within(manage).getByTestId("owner-remove")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/cancel`);
    expect(within(manage).getByTestId("owner-remove").textContent).toBe("Remove from sale");
    expect(within(manage).queryByTestId("owner-transfer")).toBeNull();
    expect(screen.queryByTestId("payment-panel")).toBeNull();
    expect(within(manage).getByTestId("owner-price").textContent).toMatch(/\d/);
  });

  it("the owner of a copy not on sale transfers it or resells it (Figma owner-sale)", async () => {
    const answers = catalogFixtures.defaultAnswers();
    const nfts = answers["/v1/nfts"]!;
    tokenPage({
      host: fixtureHost("web3", RESELLER),
      overrides: { "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") ? { data: [catalogFixtures.tokenNft(RESELLER, false)], total: 1 } : nfts(url)) },
    });
    const manage = await screen.findByTestId("manage-actions");
    expect(within(manage).getByTestId("owner-transfer")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/transfer`);
    expect(within(manage).getByTestId("owner-resell")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/sell`);
    expect(within(manage).getByTestId("owner-resell").textContent).toBe("Resell item");
    expect(within(manage).queryByTestId("owner-remove")).toBeNull();
    expect(within(manage).queryAllByRole("link")).toHaveLength(2);
    expect(screen.queryByTestId("cta-make-offer")).toBeNull();
  });

  describe("once its owner changed its sale here, over reads from before it", () => {
    const [NEW, OLD] = ["trade-just-signed", "trade-token-42"];
    const token = { contractAddress: COLLECTION, tokenId: TOKEN_ID };
    /** What the server answers now: on sale under a trade at a price, off sale, or in someone else's hands. */
    let served: { trade: string | null; order?: string; mana?: number; owner?: string };
    let reads = 0;
    const qc = new QueryClient();
    const listed = (mana: number) => patchManageCaches(qc, { address: RESELLER, ...token }, { kind: "listed", price: { kind: "mana", wei: (BigInt(mana) * 10n ** 18n) as ManaWei }, tradeId: NEW });
    const open = async (viewer: EvmAddress = RESELLER) => {
      const nfts = catalogFixtures.defaultAnswers()["/v1/nfts"]!;
      tokenPage({
        host: fixtureHost("web3", viewer),
        overrides: {
          "/v1/nfts": (url: URL) => {
            if (!url.searchParams.get("tokenId")) return nfts(url);
            const owner = served.owner ?? RESELLER;
            const asked = url.searchParams.get("owner");
            if (asked && asked.toLowerCase() !== owner.toLowerCase()) return { data: [], total: 0 };
            reads++;
            const row = catalogFixtures.tokenNft(owner, true) as { order: object };
            // An on-chain order comes with an empty trade ID.
            return { data: [{ ...row, order: served.trade === null ? null : { ...row.order, id: served.order ?? served.trade, tradeId: served.trade, price: `${served.mana}${"0".repeat(18)}` } }], total: 1 };
          },
          "/v3/catalog/unified": () => ({ data: [], total: 0 }),
        },
      });
      return screen.findByTestId("manage-actions");
    };
    const later = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const onSale = (mana: number) => {
      expect(screen.getByTestId("owner-price")).toHaveTextContent(String(mana));
      expect(screen.getByTestId("owner-edit-price")).toBeInTheDocument();
      expect(screen.getByTestId("owner-remove")).toBeInTheDocument();
      expect(screen.queryByTestId("owner-transfer")).toBeNull();
      expect(screen.queryByTestId("owner-resell")).toBeNull();
    };
    const offSale = () => {
      expect(screen.getByTestId("owner-resell")).toBeInTheDocument();
      expect(screen.queryByTestId("owner-price")).toBeNull();
      expect(screen.queryByTestId("owner-remove")).toBeNull();
    };
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onTestFinished(() => void vi.useRealTimers());
      onTestFinished(resetConfirmedForTests);
    });

    it("should show a new listing at once, until the server has it, and then what the server says", async () => {
      served = { trade: null };
      await open();
      offSale();
      act(() => listed(11));
      onSale(11);
      await later(20_000);
      onSale(11);
      served = { trade: NEW, mana: 11 };
      await later(30_000);
      onSale(11);
      // Taken down in another browser: nothing confirmed here holds the page any more.
      served = { trade: null };
      act(() => invalidateShopQueries());
      await waitFor(offSale);
    });

    it("should show it on a page opened after it, too", async () => {
      served = { trade: null };
      listed(11);
      await open();
      onSale(11);
      await later(10_000);
      onSale(11);
    });

    it("should show the new price, not the one it replaced", async () => {
      served = { trade: OLD, mana: 5 };
      await open();
      onSale(5);
      act(() => markListingCancelled(qc, OLD));
      act(() => listed(8));
      onSale(8);
      await later(10_000);
      onSale(8);
    });

    it("should show a listing taken down as off sale, and one just signed too", async () => {
      served = { trade: OLD, mana: 5 };
      await open();
      act(() => markListingCancelled(qc, OLD));
      offSale();
      await later(10_000);
      offSale();
      act(() => listed(8));
      onSale(8);
      act(() => markListingCancelled(qc, NEW));
      offSale();
    });

    it("should show an on-chain order taken down as off sale, and stop asking in the end", async () => {
      served = { trade: "", order: "order-on-chain", mana: 5 };
      await open();
      onSale(5);
      act(() => markListingCancelled(qc, "order-on-chain"));
      offSale();
      const before = reads;
      await later(10_000);
      offSale();
      expect(reads).toBeGreaterThan(before);
      await later(11 * 60_000);
      const asked = reads;
      await later(5 * 60_000);
      expect(reads).toBe(asked);
      offSale();
    });

    it("should stop being its owner's once an offer on it was accepted", async () => {
      served = { trade: null };
      await open();
      act(() => patchManageCaches(qc, { address: RESELLER, ...token, chainId: 137 }, { kind: "gone" }));
      expect(screen.queryByTestId("manage-actions")).toBeNull();
      await later(10_000);
      expect(screen.queryByTestId("manage-actions")).toBeNull();
      served = { trade: null, owner: BOOK.buyer };
      await later(30_000);
      expect(screen.queryByTestId("manage-actions")).toBeNull();
      expect(screen.getByTestId("detail-meta")).toHaveAttribute("data-owner");
    });

    it("should be the next owner's, when the account it was sent to signs in here", async () => {
      served = { trade: null };
      await open();
      act(() => patchManageCaches(qc, { address: RESELLER, ...token, chainId: 137 }, { kind: "gone" }));
      expect(screen.queryByTestId("manage-actions")).toBeNull();
      cleanup();
      served = { trade: null, owner: BOOK.buyer };
      act(() => invalidateShopQueries());
      purchasesChangeHands(BOOK.buyer, RESELLER);
      await open(BOOK.buyer);
      offSale();
      await later(200_000);
      offSale();
    });

    it("should not be its owner's again after a reload, once the chain names another", async () => {
      served = { trade: null };
      let owner: string | null = null;
      onTestFinished(setRpcTransport(async (_chain, method) => (method === "eth_call" && owner ? `0x${owner.slice(2).toLowerCase().padStart(64, "0")}` : Promise.reject(new Error("down")))));
      sessionStorage.setItem("dcl-shop-sent:v1", JSON.stringify([{ ...token, chainId: 137, account: RESELLER.toLowerCase(), at: Date.now() }]));
      await open();
      await later(5_000);
      offSale();
      owner = BOOK.buyer;
      await later(30_000);
      expect(screen.queryByTestId("manage-actions")).toBeNull();
    });

    it("should go by the server again when it never has the change", async () => {
      served = { trade: null };
      await open();
      act(() => listed(11));
      await later(11 * 60_000);
      await waitFor(offSale);
    });
  });

  describe("a NAME, for its owner", () => {
    const REGISTRAR = BOOK.registrar.contract.toLowerCase();
    const at = (action: string) => `/shop/token/${REGISTRAR}/${TOKEN_ID}/${action}`;
    const SELL = ["Put on sale", at("sell")];
    const TRANSFER = ["Transfer", at("transfer")];
    const EDIT = ["Edit price", at("sell")];
    const REMOVE = ["Remove from sale", at("cancel")];
    const HUB = ["Manage in Creator Hub", "/download/creator-hub"];
    const nameOf = (owner: string, onSale: boolean) => {
      const nfts = catalogFixtures.defaultAnswers()["/v1/nfts"]!;
      const row = catalogFixtures.tokenNft(owner, onSale);
      const nft = { ...row.nft, chainId: 1, network: "ETHEREUM", category: "ens", contractAddress: REGISTRAR, itemId: null, data: { ens: { subdomain: "nacho" } } };
      return {
        "/v1/nfts": (url: URL) => {
          if (!url.searchParams.get("tokenId")) return nfts(url);
          const asked = url.searchParams.get("owner");
          return asked && asked.toLowerCase() !== owner.toLowerCase() ? { data: [], total: 0 } : { data: [{ ...row, nft }], total: 1 };
        },
      };
    };

    it.each([
      ["a wallet, not on sale", "web3", false, false, false, [SELL, TRANSFER, HUB]],
      ["a wallet, on sale", "web3", false, true, false, [EDIT, REMOVE, HUB]],
      ["a wallet, reported as stolen", "web3", false, false, true, [TRANSFER, HUB]],
      ["an email account that sends on Ethereum, not on sale", "web2", true, false, false, [TRANSFER, HUB]],
      ["an email account that sends on Ethereum, on sale", "web2", true, true, false, [REMOVE, HUB]],
      ["an email account that doesn't send on Ethereum", "web2", false, false, false, [HUB]],
    ] as const)("%s: its actions are on its page, each with a look of its own", async (_, session, sends, onSale, reported, actions) => {
      capability.on = sends;
      onTestFinished(() => void (capability.on = false));
      tokenPage({
        session,
        host: fixtureHost(session, RESELLER),
        contract: REGISTRAR,
        overrides: { ...nameOf(RESELLER, onSale), [`/v1/reported-tokens/1/${REGISTRAR}/${TOKEN_ID}`]: { ok: true, data: { reported } } },
      });
      const manage = await screen.findByTestId("manage-actions");
      if (reported) await within(manage).findByTestId("token-reported");
      await waitFor(() => expect(within(manage).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual(actions));
      const looks = within(manage).getAllByRole("link").map((link) => link.dataset.variant);
      expect(new Set(looks).size).toBe(looks.length);
      expect(manage).not.toHaveTextContent("You own this copy.");
    });

    it.each([
      ["a wallet", "web3", false],
      ["an email account that sends on Ethereum", "web2", true],
    ] as const)("%s: takes over its ENS record while another account has it", async (_, session, sends) => {
      capability.on = sends;
      ensRecord.now = "open";
      onTestFinished(() => void Object.assign(ensRecord, { now: "taken" }, (capability.on = false)));
      tokenPage({ session, host: fixtureHost(session, RESELLER), contract: REGISTRAR, overrides: nameOf(RESELLER, false) });
      const manage = await screen.findByTestId("manage-actions");
      expect(await within(manage).findByText("Another account decides where this NAME points.")).toBeInTheDocument();
      fireEvent.click(within(manage).getByRole("button", { name: "Take over ENS record" }));
      expect(await screen.findByTestId("take-record")).toHaveTextContent("Nacho Hat.dcl.eth");
    });

    it("says nothing of a record for a contract that isn't the registrar of the NAME's chain", async () => {
      ensRecord.now = "open";
      ensRecord.asked = [];
      onTestFinished(() => void (ensRecord.now = "taken"));
      const other = `0x${"0f".repeat(20)}`;
      const row = catalogFixtures.tokenNft(RESELLER, false);
      const nft = { ...row.nft, chainId: 1, network: "ETHEREUM", category: "ens", contractAddress: other, itemId: null, data: { ens: { subdomain: "nacho" } } };
      tokenPage({ session: "web3", host: fixtureHost("web3", RESELLER), contract: other, overrides: { "/v1/nfts": { data: [{ ...row, nft }], total: 1 } } });
      await screen.findByTestId("manage-actions");
      expect(screen.queryByRole("button", { name: "Take over ENS record" })).toBeNull();
      expect(ensRecord.asked.filter(Boolean)).toEqual([]);
    });

    it.each([
      ["it is the account's", "web3", false, "taken"],
      ["it couldn't be read", "web3", false, "unread"],
      ["the account can't send on Ethereum", "web2", false, "open"],
    ] as const)("says nothing of its ENS record when %s", async (_, session, sends, record) => {
      capability.on = sends;
      ensRecord.now = record;
      ensRecord.asked = [];
      onTestFinished(() => void Object.assign(ensRecord, { now: "taken" }, (capability.on = false)));
      tokenPage({ session, host: fixtureHost(session, RESELLER), contract: REGISTRAR, overrides: nameOf(RESELLER, false) });
      const manage = await screen.findByTestId("manage-actions");
      await within(manage).findByText("Manage in Creator Hub");
      expect(within(manage).queryByRole("button", { name: "Take over ENS record" })).toBeNull();
      if (session === "web2") expect(ensRecord.asked.filter(Boolean)).toEqual([]);
    });

    it("its actions show together once the Marketplace's switch is read, and none before", async () => {
      window.__SHOP_FLAGS__ = { ...window.__SHOP_FLAGS__, marketplaceFeatures: undefined };
      onTestFinished(() => primeRemoteFlags(null));
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => (String(input).endsWith("/dapps.json") ? new Promise(() => {}) : Promise.resolve(new Response("[]", { status: 200 })))));
      tokenPage({ session: "web3", host: fixtureHost("web3", RESELLER), contract: REGISTRAR, overrides: nameOf(RESELLER, false), remoteFlags: null });
      const manage = await screen.findByTestId("manage-actions");
      expect(within(manage).queryAllByRole("link")).toEqual([]);
      act(() => primeRemoteFlags({ "dapps-shop-marketplace-features": true }));
      expect(within(manage).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([SELL, TRANSFER, HUB]);
    });

    it("anyone else has none of them", async () => {
      tokenPage({ session: "web3", contract: REGISTRAR, overrides: nameOf(RESELLER, false) });
      await screen.findByTestId("detail-tags");
      await screen.findByRole("link", { name: /^Owner / });
      expect(screen.queryByTestId("manage-actions")).toBeNull();
      expect(screen.queryByRole("link", { name: "Manage in Creator Hub" })).toBeNull();
    });
  });

  describe("a copy reported as stolen", () => {
    const REPORT = `/v1/reported-tokens/137/${COLLECTION}/${TOKEN_ID}`;
    const answer = (reported: boolean | null) => ({ [REPORT]: { ok: true, data: { reported } } });

    it("says so, and offers no way to buy it or make an offer", async () => {
      tokenPage({ overrides: answer(true) });
      expect(await screen.findByTestId("token-reported")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
      expect(screen.queryByTestId("payment-panel")).toBeNull();
      expect(screen.queryByTestId("cta-make-offer")).toBeNull();
    });

    it("its owner may still take it off sale, but not reprice it", async () => {
      tokenPage({ host: fixtureHost("web3", RESELLER), overrides: answer(true) });
      const manage = await screen.findByTestId("manage-actions");
      await within(manage).findByTestId("token-reported");
      expect(within(manage).getByTestId("owner-remove")).toBeInTheDocument();
      expect(within(manage).queryByTestId("owner-edit-price")).toBeNull();
    });

    it("leaves its offers to be read, with no way to make one", async () => {
      tokenPage({ overrides: { ...answer(true), "/v1/bids": { results: [], total: 0 } } });
      await screen.findByTestId("token-reported");
      fireEvent.click(screen.getByRole("tab", { name: "Offers" }));
      expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
      expect(screen.queryByTestId("activity-make-offer")).toBeNull();
    });

    it("says so in a purchase opened before the report was read, and buys nothing", async () => {
      const wallet = fakeWallet({ chainId: 1 });
      manaOnEthereum(wallet.address);
      const restore = fakeChain({ contracts: { [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n } } });
      let release = (): void => undefined;
      const held = new Promise<void>((r) => (release = r));
      try {
        const row = catalogFixtures.tokenNft();
        const order = { id: "order-42", marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address, price: "4000000000000000000000", chainId: 1, tradeId: null, owner: RESELLER, status: "open" };
        tokenPage({
          host: fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet }),
          offers: { kind: "parcel" },
          overrides: {
            "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, chainId: 1, network: "ETHEREUM", activeOrderId: order.id }, order }], total: 1 } : { data: [], total: 0 }),
            "/v3/catalog/unified": { data: [], total: 0 },
            [`/v1/reported-tokens/1/${COLLECTION}/${TOKEN_ID}`]: async () => (await held, { ok: true, data: { reported: true } }),
          },
        });
        const buy = await screen.findByTestId("cta-buy");
        await waitFor(() => expect(buy).toBeEnabled());
        fireEvent.click(buy);
        const dialog = await screen.findByTestId("legacy-order-buy");
        await waitFor(() => expect(within(dialog).getByTestId("order-buy")).toBeEnabled());
        await act(async () => release());
        expect(await within(dialog).findByTestId("purchase-changed")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
        expect(within(dialog).getByTestId("order-buy")).toBeDisabled();
        await act(async () => fireEvent.click(within(dialog).getByTestId("order-buy")));
        expect(wallet.sent).toEqual([]);
      } finally {
        restore();
      }
    });

    it.each([
      ["leaves its owner the way to an acceptance under way", true],
      ["takes its owner to no offers", false],
    ])("%s", async (_, under) => {
      if (under) reserveOfferAccept(tokenKey({ chainId: 137, contractAddress: COLLECTION, tokenId: TOKEN_ID }), { offer: "t-1" });
      onTestFinished(resetCancelledOffersForTests);
      tokenPage({ host: fixtureHost("web3", RESELLER), overrides: { ...answer(true), "/v1/bids": { results: [bid({ id: "b-1", tradeId: "t-1", seller: RESELLER, tokenId: TOKEN_ID })], total: 1 } } });
      await screen.findByTestId("token-reported");
      fireEvent.click(screen.getByRole("tab", { name: "Offers" }));
      await screen.findByTestId("activity-offer");
      expect(screen.queryAllByTestId("activity-review-offers")).toHaveLength(under ? 1 : 0);
    });

    it("shows no warning while the node can't tell", async () => {
      tokenPage({ overrides: answer(null) });
      expect(await screen.findByTestId("payment-panel")).toBeInTheDocument();
      expect(screen.queryByTestId("token-reported")).toBeNull();
    });
  });

  it("names who holds the copy, linked to their account (Figma pdp-info, DesktopToken)", async () => {
    tokenPage();
    const link = await within(await screen.findByTestId("detail-meta")).findByRole("link", { name: /^Owner / });
    expect(link).toHaveAttribute("href", expect.stringMatching(new RegExp(`/${RESELLER}$`, "i")));
  });

  it("a copy not on sale offers no alert: the alert is the item's", async () => {
    const nfts = catalogFixtures.defaultAnswers()["/v1/nfts"]!;
    tokenPage({
      host: fixtureHost("signedOut", undefined, { onSignIn: () => undefined }),
      overrides: { "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") ? { data: [catalogFixtures.tokenNft(RESELLER, false)], total: 1 } : nfts(url)) },
    });
    await screen.findByTestId("detail-not-for-sale");
    expect(screen.queryByText("Notify me when available")).toBeNull();
    expect(screen.queryByTestId("notify-signin")).toBeNull();
  });

  it("an item's page names its creator, never an owner", async () => {
    itemPage({ offers: { kind: "storeMint" } });
    expect(await within(await screen.findByTestId("detail-meta")).findByRole("link", { name: /^By / })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Owner / })).toBeNull();
  });

  it("the owner of a copy with offers reviews them from the Offers tab, and anyone else makes one there", async () => {
    const bid = { id: "b1", bidder: BOOK.buyer, price: "5000000000000000000", expiresAt: Date.now() + 864e5 };
    const view = tokenPage({ host: fixtureHost("web3", RESELLER), overrides: { "/v1/bids": () => ({ results: [bid], total: 1 }) } });
    await screen.findByTestId("manage-actions");
    fireEvent.click(await screen.findByRole("tab", { name: "Offers" }));
    expect(await screen.findByTestId("activity-review-offers")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/bids`);
    expect(screen.queryByTestId("activity-make-offer")).toBeNull();
    view.unmount();
    invalidateShopQueries();
    tokenPage({ overrides: { "/v1/bids": () => ({ results: [bid], total: 1 }) } });
    fireEvent.click(await screen.findByRole("tab", { name: "Offers" }));
    expect(await screen.findByTestId("activity-make-offer")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/bid`);
  });

  describe("a web2 owner (an email account), holding no MANA", () => {
    const owned = (onSale: boolean, chain: { chainId: number; network: string; category?: string; contractAddress?: string } = { chainId: 137, network: "MATIC" }) => {
      const nfts = catalogFixtures.defaultAnswers()["/v1/nfts"]!;
      const row = catalogFixtures.tokenNft(RESELLER, onSale);
      return { "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") ? { data: [{ ...row, nft: { ...row.nft, ...chain } }], total: 1 } : nfts(url)) };
    };

    it("transfers a Polygon copy through the relay, but doesn't resell it: selling stays web3", async () => {
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false) });
      const manage = await screen.findByTestId("manage-actions");
      expect(within(manage).getByTestId("owner-transfer")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/transfer`);
      expect(within(manage).queryByTestId("owner-resell")).toBeNull();
      expect(screen.queryByTestId("payment-panel")).toBeNull();
    });

    it("sees a listed copy's price, without editing it or taking it off sale", async () => {
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(true) });
      const manage = await screen.findByTestId("manage-actions");
      expect(within(manage).getByTestId("owner-price").textContent).toMatch(/\d/);
      expect(within(manage).queryByTestId("owner-edit-price")).toBeNull();
      expect(within(manage).queryByTestId("owner-remove")).toBeNull();
    });

    it("a Polygon token that isn't a wearable or an emote has no relayed transfer, so it shows no Transfer", async () => {
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false, { chainId: 137, network: "MATIC", category: "ens" }) });
      const manage = await screen.findByTestId("manage-actions");
      await waitFor(() => expect(within(manage).queryByTestId("owner-transfer")).toBeNull());
      expect(within(manage).getAllByRole("link").map((link) => link.textContent)).toEqual(["Manage in Creator Hub"]);
    });

    it.each([
      // 3LAUBasics, one of the collections with tokens on Ethereum that the Shop sends; the NAME registrar.
      ["a wearable", "wearable", "0xe1ecb4e5130f493551c7d6df96ad19e5b431a0a9"],
      ["a NAME", "ens", BOOK.registrar.contract.toLowerCase()],
    ])("with the switch on, an email account transfers %s on Ethereum from its own address, and still can't resell it", async (_, category, contract) => {
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), contract, overrides: owned(false, { chainId: 1, network: "ETHEREUM", category, contractAddress: contract }) });
      const manage = await screen.findByTestId("manage-actions");
      expect(await within(manage).findByTestId("owner-transfer")).toHaveAttribute("href", expect.stringMatching(/\/transfer$/));
      expect(within(manage).queryByTestId("owner-resell")).toBeNull();
    });

    it.each([
      ["takes a NAME it has on sale off it, and can't give it another price", true, "a NAME"],
      ["has no way to take a NAME it has on sale off it with the switch off", false, "a NAME"],
      ["has none from Ethereum's switch to take off sale what it lists on Polygon", true, "a wearable on Polygon"],
    ])("an email account %s", async (_, on, token) => {
      capability.on = on;
      onTestFinished(() => void (capability.on = false));
      const contract = token === "a NAME" ? BOOK.registrar.contract.toLowerCase() : COLLECTION;
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), contract, overrides: owned(true, token === "a NAME" ? { chainId: 1, network: "ETHEREUM", category: "ens", contractAddress: contract } : undefined) });
      const manage = await screen.findByTestId("manage-actions");
      await within(manage).findByTestId("owner-price");
      if (on && token === "a NAME") expect(await within(manage).findByTestId("owner-remove")).toHaveAttribute("href", `/shop/token/${contract}/${TOKEN_ID}/cancel`);
      else expect(within(manage).queryByTestId("owner-remove")).toBeNull();
      expect(within(manage).queryByTestId("owner-edit-price")).toBeNull();
    });

    it("with the switch on, still transfers a wearable on Ethereum that was reported as stolen, and can't resell it", async () => {
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      const contract = "0xe1ecb4e5130f493551c7d6df96ad19e5b431a0a9";
      const reported = { [`/v1/reported-tokens/1/${contract}/${TOKEN_ID}`]: { ok: true, data: { reported: true } } };
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), contract, overrides: { ...owned(false, { chainId: 1, network: "ETHEREUM", category: "wearable", contractAddress: contract }), ...reported } });
      const manage = await screen.findByTestId("manage-actions");
      await within(manage).findByTestId("token-reported");
      expect(within(manage).getByTestId("owner-transfer")).toHaveAttribute("href", expect.stringMatching(/\/transfer$/));
      expect(within(manage).queryByTestId("owner-resell")).toBeNull();
    });

    it("with the switch on, a collection on Ethereum the Shop doesn't send keeps the wallet's way: no Transfer", async () => {
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false, { chainId: 1, network: "ETHEREUM" }) });
      const manage = await screen.findByTestId("manage-actions");
      await waitFor(() => expect(within(manage).queryByTestId("owner-transfer")).toBeNull());
      expect(manage.textContent).toContain("You own this");
    });

    it("an Ethereum copy needs a web3 wallet to move, so the page only says it is theirs", async () => {
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false, { chainId: 1, network: "ETHEREUM" }) });
      const manage = await screen.findByTestId("manage-actions");
      await waitFor(() => expect(within(manage).queryByTestId("owner-transfer")).toBeNull());
      expect(within(manage).queryByTestId("owner-resell")).toBeNull();
      expect(manage.textContent).toContain("You own this");
    });

    it("takes what it listed on Ethereum off sale where it can send there, without editing its price", async () => {
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(true, { chainId: 1, network: "ETHEREUM" }) });
      const manage = await screen.findByTestId("manage-actions");
      expect(await within(manage).findByTestId("owner-remove")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/cancel`);
      expect(within(manage).queryByTestId("owner-edit-price")).toBeNull();
    });

    it("takes an older listing on Ethereum off sale too, without editing its price", async () => {
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      const row = catalogFixtures.tokenNft(RESELLER, true);
      const nfts = catalogFixtures.defaultAnswers()["/v1/nfts"]!;
      const legacy = { ...row, nft: { ...row.nft, chainId: 1, network: "ETHEREUM" }, order: { ...row.order!, tradeId: null } };
      tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: { "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") ? { data: [legacy], total: 1 } : nfts(url)) } });
      const manage = await screen.findByTestId("manage-actions");
      expect(within(manage).getByTestId("owner-price")).toBeInTheDocument();
      expect(await within(manage).findByTestId("owner-remove")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/cancel`);
      expect(within(manage).queryByTestId("owner-edit-price")).toBeNull();
    });

    describe("while the web Shop lets email accounts trade their resales (dapps-shop-email-trading)", () => {
      const trading = { "dapps-shop-email-trading": true };
      beforeEach(() => {
        setThirdwebSession({ token: "example-session-1", address: RESELLER });
        return () => {
          primeRemoteFlags(null);
          setThirdwebSession(null);
        };
      });

      it("resells a Polygon wearable it signed in with here", async () => {
        tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false), remoteFlags: trading });
        const manage = await screen.findByTestId("manage-actions");
        expect(await within(manage).findByTestId("owner-resell")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/sell`);
        expect(within(manage).getByTestId("owner-transfer")).toBeInTheDocument();
      });

      it("resells its copy on Ethereum while it can send there", async () => {
        capability.on = true;
        onTestFinished(() => void (capability.on = false));
        tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false, { chainId: 1, network: "ETHEREUM", contractAddress: soldCollections(1)[2]! }), remoteFlags: trading });
        const manage = await screen.findByTestId("manage-actions");
        expect(await within(manage).findByTestId("owner-resell")).toHaveAttribute("href", expect.stringMatching(/\/sell$/));
      });

      it("neither sells nor takes offers on a copy of an Ethereum collection it doesn't sell from", async () => {
        capability.on = true;
        onTestFinished(() => void (capability.on = false));
        tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false, { chainId: 1, network: "ETHEREUM" }), remoteFlags: trading });
        const manage = await screen.findByTestId("manage-actions");
        expect(manage).toHaveTextContent("You own this");
        expect(within(manage).queryByTestId("owner-resell")).toBeNull();
      });

      it("takes a listed copy on Ethereum off sale while it can send there, and has no new price for it", async () => {
        capability.on = true;
        onTestFinished(() => void (capability.on = false));
        tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(true, { chainId: 1, network: "ETHEREUM", contractAddress: soldCollections(1)[2]! }), remoteFlags: trading });
        const manage = await screen.findByTestId("manage-actions");
        await within(manage).findByTestId("owner-remove");
        expect(within(manage).queryByTestId("owner-edit-price")).toBeNull();
      });

      it("edits a listed copy's price or takes it off sale", async () => {
        tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(true), remoteFlags: trading });
        const manage = await screen.findByTestId("manage-actions");
        expect(await within(manage).findByTestId("owner-edit-price")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/sell`);
        expect(within(manage).getByTestId("owner-remove")).toHaveAttribute("href", `/shop/token/${COLLECTION}/${TOKEN_ID}/cancel`);
      });

      it("offers neither without the account's in-app sign-in on this page, nor for an Ethereum copy", async () => {
        setThirdwebSession(null);
        const view = tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(true), remoteFlags: trading });
        await screen.findByTestId("owner-price");
        expect(screen.queryByTestId("owner-edit-price")).toBeNull();
        view.unmount();
        setThirdwebSession({ token: "example-session-1", address: RESELLER });
        tokenPage({ session: "web2", host: fixtureHost("web2", RESELLER), overrides: owned(false, { chainId: 1, network: "ETHEREUM" }), remoteFlags: trading });
        const manage = await screen.findByTestId("manage-actions");
        await waitFor(() => expect(manage.textContent).toContain("You own this"));
        expect(within(manage).queryByTestId("owner-resell")).toBeNull();
      });
    });
  });
});

describe("a LAND token", () => {
  beforeEach(() => marketplaceOn());
  const PARCEL = {
    nft: {
      id: `${BOOK.land}-${TOKEN_ID}`,
      activeOrderId: "order-1",
      category: "parcel",
      chainId: 1,
      contractAddress: BOOK.land,
      createdAt: 0,
      data: { parcel: { x: "12", y: "-4", description: null, estate: null } },
      image: "",
      issuedId: null,
      itemId: null,
      name: "Parcel 12,-4",
      network: "ETHEREUM",
      openRentalId: null,
      owner: RESELLER,
      tokenId: TOKEN_ID,
      soldAt: 0,
      updatedAt: 0,
      url: "",
    },
    order: { id: "order-1", marketplaceAddress: "0x8e5660b4ab70168b5a6feea0e0315cb49c8cd539", contractAddress: BOOK.land, tokenId: TOKEN_ID, owner: RESELLER, buyer: null, price: "4000000000000000000000", status: "open", expiresAt: 1_900_000_000_000, createdAt: 1_780_000_000_000, updatedAt: 1_780_000_000_000, network: "ETHEREUM", chainId: 1, issuedId: null, tradeId: null },
    rental: null,
  };

  it("shows the LAND sections and MANA only, with no credit wording, to a web3 session", async () => {
    const nfts = (url: URL) => (url.searchParams.get("owner") && url.searchParams.get("owner") !== RESELLER ? { data: [], total: 0 } : { data: [PARCEL], total: 1 });
    const client = catalogClient("ok", { "/v1/nfts": nfts, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 } });
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${BOOK.land}/${TOKEN_ID}`} session="web3" client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
        <ItemDetailRoute />
      </ShopHarness>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Parcel 12,-4" })).toBeTruthy();
    expect(await screen.findByTestId("land-branch")).toBeTruthy();
    const panel = await screen.findByTestId("payment-panel");
    expect(within(panel).getByTestId("price-network")).toHaveAttribute("data-network", "ethereum");
    expect(panel.textContent).not.toMatch(/Credit/);
    expect(screen.queryByTestId("item-activity")).toBeNull();
  });

  it("shows a LAND registry token's skeleton in the LAND page's layout while the token is on its way", async () => {
    const client = catalogClient("ok", { "/v1/nfts": new Promise(() => {}), "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 } });
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${landNetwork(1).land}/${TOKEN_ID}`} session="web3" client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
        <ItemDetailRoute />
      </ShopHarness>,
    );
    const page = await screen.findByTestId("land-branch");
    expect(page).toHaveAttribute("data-state", "loading");
    expect(await screen.findByTestId("land-preview-skeleton")).toBeInTheDocument();
  });

  it("a web2 session sees the LAND page, which anyone may browse, with its price but nothing to buy or bid on: LAND is Ethereum, web3 only", async () => {
    const nfts = (url: URL) => (url.searchParams.get("owner") && url.searchParams.get("owner") !== RESELLER ? { data: [], total: 0 } : { data: [PARCEL], total: 1 });
    const client = catalogClient("ok", { "/v1/nfts": nfts, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, "/v1/bids": { results: [], total: 0 }, "/v1/rentals-listings": { data: [], total: 0 } });
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${BOOK.land}/${TOKEN_ID}`} session="web2" client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
        <ItemDetailRoute />
      </ShopHarness>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Parcel 12,-4" })).toBeTruthy();
    expect(await screen.findByTestId("land-branch")).toBeInTheDocument();
    expect(await screen.findByTestId("payment-panel")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Buy|Connect)/ })).toBeNull();
    expect(screen.queryByTestId("make-offer")).toBeNull();
    // Nor the offers tab's invitation to make one.
    await waitFor(() => expect(screen.queryByTestId("land-activity")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "Make an offer" })).toBeNull();
  });

  it("follows an email account's purchase of it once: the LAND page does, not the item's around it", async () => {
    onTestFinished(marketplaceOn());
    capability.on = true;
    onTestFinished(() => {
      capability.on = false;
      localStorage.clear();
    });
    const purchase = purchaseKey({ kind: "legacy", order: { contractAddress: BOOK.land, tokenId: TOKEN_ID, price: "1", chainId: 1 }, item: { name: "", kind: "" } }, 1);
    localStorage.setItem(`dcl:shop:eth-sends:v1:${BOOK.buyer.toLowerCase()}`, JSON.stringify([{ purchase, step: "buy", attempt: "a", hash: `0x${"1".repeat(64)}`, nonce: 1, maxFee: "1", sentAt: vi.getRealSystemTime() }]));
    const nfts = (url: URL) => (url.searchParams.get("owner") && url.searchParams.get("owner") !== RESELLER ? { data: [], total: 0 } : { data: [PARCEL], total: 1 });
    const client = catalogClient("ok", { "/v1/nfts": nfts, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, "/v1/bids": { results: [], total: 0 }, "/v1/rentals-listings": { data: [], total: 0 } });
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${BOOK.land}/${TOKEN_ID}`} session="web2" client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
        <ItemDetailRoute />
      </ShopHarness>,
    );
    expect(await screen.findByRole("button", { name: "View purchase" })).toBeInTheDocument();
    await screen.findAllByTestId("ethereum-following");
    await act(async () => {});
    expect(screen.getAllByTestId("ethereum-following")).toHaveLength(1);
  });
});

describe("a LAND legacy order, bought from its token page", () => {
  beforeEach(() => marketplaceOn());
  const ORDER = { id: "order-1", marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address, contractAddress: BOOK.land, tokenId: TOKEN_ID, owner: RESELLER, buyer: null, price: "4000000000000000000000", status: "open", expiresAt: 1_900_000_000_000, createdAt: 1_780_000_000_000, updatedAt: 1_780_000_000_000, network: "ETHEREUM", chainId: 1, issuedId: null, tradeId: null };
  /** The order as its marketplace keeps it, and the parcel as its seller holds it, letting that marketplace take it. */
  const LISTED = { [ORDER.marketplaceAddress]: orderedBy(RESELLER, BigInt(ORDER.price)), [BOOK.land]: heldBy(RESELLER, ORDER.marketplaceAddress) };
  const PARCEL_ROW = {
    nft: { id: `${BOOK.land}-${TOKEN_ID}`, activeOrderId: "order-1", category: "parcel", chainId: 1, contractAddress: BOOK.land, createdAt: 0, data: { parcel: { x: "12", y: "-4", description: null, estate: null } }, image: "", issuedId: null, itemId: null, name: "Parcel 12,-4", network: "ETHEREUM", openRentalId: null, owner: RESELLER, tokenId: TOKEN_ID, soldAt: 0, updatedAt: 0, url: "" },
    order: ORDER,
    rental: null,
  };

  it("web3: approves the legacy marketplace for the order's exact MANA, then executes the order; never the cart", async () => {
    const wallet = fakeWallet({ chainId: 1 });
    manaOnEthereum(wallet.address);
    const restore = fakeChain({ contracts: { ...LISTED, [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n } } });
    try {
      const nfts = (url: URL) => (url.searchParams.get("owner") && url.searchParams.get("owner") !== RESELLER ? { data: [], total: 0 } : { data: [PARCEL_ROW], total: 1 });
      const client = catalogClient("ok", { "/v1/nfts": nfts, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 } });
      const host = fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet });
      render(
        <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${BOOK.land}/${TOKEN_ID}`} session="web3" host={host} client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
          <ItemDetailRoute />
        </ShopHarness>,
      );
      const buy = await within(await screen.findByTestId("land-sale-box")).findByRole("button", { name: /buy/i });
      await waitFor(() => expect(buy).toBeEnabled());
      fireEvent.click(buy);
      const dialog = await screen.findByTestId("legacy-order-buy");
      expect(within(dialog).getByTestId("order-price")).toHaveTextContent("4,000 MANA");
      expect(dialog.textContent).not.toMatch(/Credit/);
      const confirm = within(dialog).getByTestId("order-buy");
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => fireEvent.click(confirm));
      // The success screen (its title and the status region both say so).
      expect(await within(dialog).findByTestId("order-complete")).toBeTruthy();
      const calls = wallet.sent.map((tx) => [tx.to.toLowerCase(), decodeFunctionData({ abi: [...ERC20_ABI, ...LEGACY_MARKETPLACE_ABI], data: tx.data as Hex })]);
      expect(calls.map(([to, d]) => [to, (d as { functionName: string }).functionName])).toEqual([
        [manaToken(CHAIN.ETHEREUM).address.toLowerCase(), "approve"],
        [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address.toLowerCase(), "executeOrder"],
      ]);
      expect((calls[0]![1] as { args: readonly unknown[] }).args[1]).toBe(4000n * 10n ** 18n);
      expect((calls[1]![1] as { args: readonly unknown[] }).args).toEqual([BOOK.land, BigInt(TOKEN_ID), 4000n * 10n ** 18n]);
      expect(shopCart.getSnapshot().lines).toEqual([]);
    } finally {
      restore();
    }
  });

  it("web3: an order dialog left open while the token's resales read lands with a trade asks for review again, and its Buy stays off", async () => {
    const wallet = fakeWallet({ chainId: 1 });
    manaOnEthereum(wallet.address);
    const restore = fakeChain({ contracts: { ...LISTED, [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n } } });
    let releaseResales = (): void => undefined;
    const resalesHeld = new Promise<void>((r) => (releaseResales = r));
    try {
      const nfts = (url: URL) => (url.searchParams.get("owner") && url.searchParams.get("owner") !== RESELLER ? { data: [], total: 0 } : { data: [PARCEL_ROW], total: 1 });
      // A signed resale of this very token, on its chain, that the item's resales read only now answers with.
      const resale = { ...RESALE_WEARABLE, contractAddress: BOOK.land, tokenId: TOKEN_ID, itemId: "0", chainId: 1, network: "ETHEREUM", tradeId: "trade-new", category: "parcel" };
      const client = catalogClient("ok", {
        "/v1/nfts": nfts,
        "/v1/items": { data: [], total: 0 },
        "/v3/catalog/token-resale": async () => {
          await resalesHeld;
          return resale;
        },
      });
      const host = fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet });
      render(
        <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${BOOK.land}/${TOKEN_ID}`} session="web3" host={host} client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
          <ItemDetailRoute />
        </ShopHarness>,
      );
      const buy = await screen.findByTestId("cta-buy");
      await waitFor(() => expect(buy).toBeEnabled());
      fireEvent.click(buy);
      const dialog = await screen.findByTestId("legacy-order-buy");
      const confirm = within(dialog).getByTestId("order-buy");
      await waitFor(() => expect(confirm).toBeEnabled());
      expect(within(dialog).queryByTestId("purchase-changed")).toBeNull();
      await act(async () => releaseResales());
      expect(await within(dialog).findByTestId("purchase-changed")).toHaveTextContent("This listing changed. Close and review it again.");
      expect(within(dialog).getByTestId("order-buy")).toBeDisabled();
      await act(async () => fireEvent.click(within(dialog).getByTestId("order-buy")));
      expect(wallet.sent).toEqual([]);
    } finally {
      restore();
    }
  });

  describe("a signed resale on Ethereum, bought from its page", () => {
    const PRICE = 12n * 10n ** 18n;
    const listing = (tokenId: string) =>
      resaleTrade({
        id: "trade-eth-42",
        chainId: CHAIN.ETHEREUM,
        network: "ETHEREUM",
        contract: BOOK.ethMarketplace.contract,
        sent: [{ assetType: TRADE_ASSET.ERC721, contractAddress: COLLECTION, tokenId, extra: "0x" }],
        received: [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(CHAIN.ETHEREUM).address, amount: PRICE.toString(), extra: "0x", beneficiary: RESELLER as EvmAddress }],
      });

    /** The token's page with the purchase open on its trade. `sells` is the token that trade gives; `later` answers once released. */
    const openPurchase = async ({ sells = TOKEN_ID, later = {} }: { sells?: string; later?: CatalogAnswers } = {}) => {
      const wallet = fakeWallet({ chainId: 1 });
      manaOnEthereum(wallet.address);
      onTestFinished(fakeChain({ contracts: { [COLLECTION]: heldBy(RESELLER, BOOK.ethMarketplace.contract), [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n } } }));
      let release = (): void => undefined;
      const held = new Promise<void>((r) => (release = r));
      const row = catalogFixtures.tokenNft();
      const order = { id: "order-eth", marketplaceAddress: BOOK.ethMarketplace.contract, price: PRICE.toString(), chainId: 1, tradeId: "trade-eth-42", owner: RESELLER, status: "open" };
      const offers: OfferSource = async (queries, session) => {
        const offer = serverOffer({ asset: tokenAsset(CHAIN.ETHEREUM, BOOK.collection, TOKEN_ID), kind: "wearable", sale: "secondary", price: { manaWei: PRICE as ManaWei }, venues: { mana: BOOK.ethMarketplace }, call: { kind: "accept" } }, session);
        return Object.fromEntries(queries.map((q) => [q.key, offer]));
      };
      const client = catalogClient("ok", {
        "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [{ ...row, nft: { ...row.nft, chainId: 1, network: "ETHEREUM", activeOrderId: order.id }, order }], total: 1 } : { data: [], total: 0 }),
        "/v1/trades/trade-eth-42": { ok: true, data: { ...listing(sells), createdAt: Date.now() } },
        "/v3/catalog/unified": { data: [], total: 0 },
        ...Object.fromEntries(Object.entries(later).map(([route, answer]) => [route, async () => (await held, answer)])),
      });
      render(
        <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} session="web3" host={fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet })} client={client} offers={offers}>
          <ItemDetailRoute />
        </ShopHarness>,
      );
      const buy = await screen.findByTestId("cta-buy");
      await waitFor(() => expect(buy).toBeEnabled());
      fireEvent.click(buy);
      return { wallet, dialog: await screen.findByRole("dialog", { name: /^Buy Item/ }), release };
    };
    const pressesNothing = async (dialog: HTMLElement, wallet: ReturnType<typeof fakeWallet>) => {
      expect(within(dialog).getByTestId("order-buy")).toBeDisabled();
      await act(async () => fireEvent.click(within(dialog).getByTestId("order-buy")));
      expect(wallet.sent).toEqual([]);
    };

    it("refuses a trade that sells another token, and asks the wallet nothing", async () => {
      const { wallet, dialog } = await openPurchase({ sells: "43" });
      expect(await within(dialog).findByText("This listing is for another item and cannot be bought here.")).toBeInTheDocument();
      await pressesNothing(dialog, wallet);
    });

    it("turns Buy off once the page moves to another listing", async () => {
      const resale = { ...RESALE_WEARABLE, tokenId: TOKEN_ID, chainId: 1, network: "ETHEREUM", tradeId: "trade-new" };
      const { wallet, dialog, release } = await openPurchase({ later: { "/v3/catalog/token-resale": resale } });
      await waitFor(() => expect(within(dialog).getByTestId("order-buy")).toBeEnabled());
      await act(async () => release());
      expect(await within(dialog).findByTestId("purchase-changed")).toHaveTextContent("This listing changed. Close and review it again.");
      await pressesNothing(dialog, wallet);
    });

    it("turns Buy off once the token turns out to be reported", async () => {
      const { wallet, dialog, release } = await openPurchase({ later: { [`/v1/reported-tokens/1/${COLLECTION}/${TOKEN_ID}`]: { ok: true, data: { reported: true } } } });
      await waitFor(() => expect(within(dialog).getByTestId("order-buy")).toBeEnabled());
      await act(async () => release());
      expect(await within(dialog).findByTestId("purchase-changed")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
      await pressesNothing(dialog, wallet);
    });
  });

  it("web3: a bought order keeps its success up, and the page reads the token again only once it closes", async () => {
    const wallet = fakeWallet({ chainId: 1 });
    manaOnEthereum(wallet.address);
    const restore = fakeChain({ contracts: { ...LISTED, [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n } } });
    let tokenReads = 0;
    try {
      const nfts = (url: URL) => {
        if (url.searchParams.get("tokenId")) tokenReads += 1;
        return url.searchParams.get("owner") && url.searchParams.get("owner") !== RESELLER ? { data: [], total: 0 } : { data: [PARCEL_ROW], total: 1 };
      };
      const client = catalogClient("ok", { "/v1/nfts": nfts, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 } });
      const host = fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet });
      render(
        <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${BOOK.land}/${TOKEN_ID}`} session="web3" host={host} client={client} offers={fixtureOfferSource({ kind: "parcel" })}>
          <ItemDetailRoute />
        </ShopHarness>,
      );
      const buy = await within(await screen.findByTestId("land-sale-box")).findByRole("button", { name: /buy/i });
      await waitFor(() => expect(buy).toBeEnabled());
      fireEvent.click(buy);
      const dialog = await screen.findByTestId("legacy-order-buy");
      const confirm = within(dialog).getByTestId("order-buy");
      await waitFor(() => expect(confirm).toBeEnabled());
      const before = tokenReads;
      await act(async () => fireEvent.click(confirm));
      // The success screen (its title and the status region both say so).
      expect(await within(dialog).findByTestId("order-complete")).toBeTruthy();
      // Not read under the success: the read drops the token until it answers, and would take the dialog with it.
      // A whole task later (the page's reads answer as promises), still only what My items asked to show it at once.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(tokenReads).toBe(before + 1);
      expect(screen.getByTestId("legacy-order-buy")).toBeTruthy();

      fireEvent.click(within(dialog).getByRole("button", { name: "Continue shopping" }));
      await waitFor(() => expect(tokenReads).toBeGreaterThan(before + 1));
      expect(screen.queryByTestId("legacy-order-buy")).toBeNull();
    } finally {
      restore();
    }
  });
});

describe("the seed a card passes", () => {
  it("renders the passed item at once and pins identity to the route", async () => {
    await act(async () => {
      itemPage({ offers: { kind: "creatorOrder" } });
    });
    expect(document.querySelector<HTMLElement>(".shop-pdp[data-route]")!.dataset.route).toBe("item");
  });
});

describe("latest sales and owners", () => {
  beforeEach(() => marketplaceOn());
  const BUYER = "0x00000000000000000000000000000000000000b1";
  const sale = (n: number) => ({
    id: `sale-${n}`,
    itemId: ITEM_ID,
    contractAddress: COLLECTION,
    buyer: BUYER,
    chainId: 137,
    network: "MATIC",
    price: "2500000000000000000",
    seller: RESELLER,
    timestamp: Date.now() - 30 * 86_400_000,
    tokenId: TOKEN_ID,
    txHash: `0x${n}`,
    type: n === 0 ? "mint" : "order",
  });
  const owner = (n: number) => ({ issuedId: String(n + 1), ownerId: BUYER, tokenId: String(1000 + n) });

  function answers(seen: { sales: URL[]; owners: URL[] }, totals = { sales: 2, owners: 2 }): CatalogAnswers {
    return {
      "/v1/sales": (url: URL) => {
        seen.sales.push(url);
        const skip = Number(url.searchParams.get("skip") ?? 0);
        const rows = Array.from({ length: Math.max(0, Math.min(5, totals.sales - skip)) }, (_, i) => sale(skip + i));
        return { data: rows, total: totals.sales };
      },
      "/v1/owners": (url: URL) => {
        seen.owners.push(url);
        return { data: Array.from({ length: Math.min(5, totals.owners) }, (_, i) => owner(i)), total: totals.owners };
      },
    };
  }

  it("the item route lists the item's owners by issue number and the sales of all its tokens", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    itemPage({ overrides: answers(seen) });
    // Figma pdp-activity, Owners: read once the tab is picked, by issue number, each row to its copy's page.
    const activity = await screen.findByTestId("item-activity");
    expect(seen.owners).toHaveLength(0);
    fireEvent.click(within(activity).getByRole("tab", { name: "Owners" }));
    const owners = await within(activity).findAllByTestId("activity-owner");
    expect(owners).toHaveLength(2);
    expect(within(activity).getByText("Showing 1-2 of 2")).toBeTruthy();
    expect(within(owners[0]!).getByRole("link", { name: /^View copy/ }).getAttribute("href")).toBe(`/shop/token/${COLLECTION}/1000`);
    expect(seen.owners[0]!.searchParams.get("itemId")).toBe(ITEM_ID);
    expect(seen.owners[0]!.searchParams.get("sortBy")).toBe("issuedId");
    expect(seen.owners[0]!.searchParams.get("orderDirection")).toBe("asc");

    const sales = await screen.findByTestId("latest-sales");
    const rows = within(sales).getAllByTestId("sale-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Mint");
    expect(rows[1]).toHaveTextContent("Listing");
    expect(rows[1]).toHaveTextContent("2.5");
    expect(within(rows[1]!).getAllByRole("link")[1]!.getAttribute("href")).toBe(`/shop/accounts/${BUYER}`);
    expect(seen.sales[0]!.searchParams.get("itemId")).toBe(ITEM_ID);
    expect(seen.sales[0]!.searchParams.get("tokenId")).toBeNull();
  });

  it("a web2 account holding no MANA sees the owners and the sales, but no listings or offers to act on", async () => {
    itemPage({ session: "web2", overrides: answers({ sales: [], owners: [] }) });
    const activity = await screen.findByTestId("item-activity");
    expect(within(activity).getByRole("heading", { name: "Owners" })).toBeInTheDocument();
    expect(within(activity).queryByRole("tab")).toBeNull();
    expect(await within(activity).findAllByTestId("activity-owner")).toHaveLength(2);
    expect(within(await screen.findByTestId("latest-sales")).getAllByTestId("sale-row")).toHaveLength(2);
  });

  it.each(["web3", "signedOut"] as const)("a %s visitor sees Listings, Owners and Offers", async (session) => {
    itemPage({ session, overrides: answers({ sales: [], owners: [] }) });
    const activity = await screen.findByTestId("item-activity");
    expect(within(activity).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Listings", "Owners", "Offers"]);
  });

  it("signed out, Make an offer on an item on Ethereum leads to its owners, from the button and from the Offers tab", async () => {
    onTestFinished(marketplaceOn());
    itemPage({
      session: "signedOut",
      overrides: { ...answers({ sales: [], owners: [] }), "/v3/catalog/unified": { data: [], total: 0 }, "/v3/catalog/items": { data: [{ ...PRIMARY_WEARABLE, chainId: 1, network: "ETHEREUM" }], total: 1 }, "/v1/items": { data: [{ ...ITEM_META, chainId: 1, network: "ETHEREUM" }], total: 1 }, "/v1/bids": () => ({ results: [], total: 0 }) },
      host: fixtureHost("signedOut", undefined, { onSignIn: () => undefined }),
    });
    const tab = (name: string) => within(screen.getByTestId("item-activity")).getByRole("tab", { name });
    const offers = async () => {
      fireEvent.click(tab("Offers"));
      await waitFor(() => expect(tab("Offers")).toHaveAttribute("aria-selected", "true"));
    };
    const button = await screen.findByTestId("cta-make-offer");
    await offers();
    fireEvent.click(button);
    await waitFor(() => expect(tab("Owners")).toHaveAttribute("aria-selected", "true"));
    await offers();
    fireEvent.click(await screen.findByTestId("activity-make-offer"));
    await waitFor(() => expect(tab("Owners")).toHaveAttribute("aria-selected", "true"));
  });

  describe("for an email account with no MANA on Polygon", () => {
    const item = (chainId: number) => ({ "/v1/items": { data: [{ ...ITEM_META, chainId, network: chainId === 1 ? "ETHEREUM" : "MATIC" }], total: 1 } });
    const tabs = async (chainId: number, sends: boolean) => {
      onTestFinished(marketplaceOn());
      capability.on = sends;
      onTestFinished(() => void (capability.on = false));
      itemPage({ session: "web2", overrides: { ...answers({ sales: [], owners: [] }), ...item(chainId) } });
      return () => within(screen.getByTestId("item-activity")).queryAllByRole("tab").map((tab) => tab.textContent);
    };

    it("shows the copies on sale of an item on Ethereum where it can pay for one there", async () => {
      const shown = await tabs(1, true);
      await waitFor(() => expect(shown()).toEqual(["Listings", "Owners", "Offers"]));
    });

    /** The item's page and its offer link, `entry` under it, for an account that can pay on Ethereum. */
    const offerPages = (chainId: number, entry = "") => {
      onTestFinished(marketplaceOn());
      capability.on = true;
      onTestFinished(() => void (capability.on = false));
      const row = { ...PRIMARY_WEARABLE, chainId, network: chainId === 1 ? "ETHEREUM" : "MATIC" };
      const client = catalogClient("ok", { ...answers({ sales: [], owners: [] }), ...item(chainId), "/v3/catalog/items": { data: [row], total: 1 }, "/v3/catalog/unified": { data: [], total: 0 }, "/v1/bids": () => ({ results: [], total: 0 }) });
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ShopHarness path="/shop/*" entry={`/shop/item/${COLLECTION}/${ITEM_ID}${entry}`} session="web2" client={client}>
            <Routes>
              <Route path="item/:contractAddress/:itemId" element={<span data-testid="item-page"><ItemDetailRoute /></span>} />
              <Route path="item/:contractAddress/:itemId/bid" element={<TokenBid />} />
            </Routes>
          </ShopHarness>
        </QueryClientProvider>,
      );
    };

    it("leaves an offer link of an item on Polygon on the item's page", async () => {
      offerPages(137, "/bid");
      expect(await screen.findByTestId("item-page")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("opens the offer dialog from Make an offer, which says where offers on any copy are taken", async () => {
      offerPages(1);
      fireEvent.click(await screen.findByRole("tab", { name: "Offers" }));
      fireEvent.click(await screen.findByTestId("activity-make-offer"));
      expect(await screen.findByTestId("shop-item-bid-unsupported")).toBeInTheDocument();
    });

    it("leads from Make offer to the owners of an item on Ethereum: its offers are made on one copy", async () => {
      offerPages(1);
      fireEvent.click(await screen.findByTestId("cta-make-offer"));
      expect(screen.getByRole("tab", { name: "Owners" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByText(/made on one copy/)).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it.each([
      ["of an item on Polygon", 137, true],
      ["where it can't pay on Ethereum", 1, false],
    ])("shows its owners alone %s", async (_which, chainId, sends) => {
      const shown = await tabs(chainId, sends);
      await screen.findByTestId("item-activity");
      await act(async () => {});
      expect(shown()).toEqual([]);
      expect(within(screen.getByTestId("item-activity")).getByRole("heading", { name: "Owners" })).toBeInTheDocument();
    });
  });

  it("the offers tab says there are none yet and links to making one on the item", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    itemPage({ overrides: { ...answers(seen), "/v1/bids": () => ({ results: [], total: 0 }) } });
    const activity = await screen.findByTestId("item-activity");
    fireEvent.click(within(activity).getByRole("tab", { name: "Offers" }));
    expect(await within(activity).findByText("There are no offers yet")).toBeTruthy();
    expect(within(activity).getByText("Be the first one to make an offer for this item.")).toBeTruthy();
    expect(within(activity).getByTestId("activity-make-offer")).toHaveAttribute("href", `/shop/item/${COLLECTION}/${ITEM_ID}/bid`);
  });

  it("the token route lists that token's sales only, and no owners table", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    tokenPage({ client: catalogClient("ok", answers(seen)) });
    expect(await screen.findByTestId("latest-sales")).toBeTruthy();
    expect(seen.sales[0]!.searchParams.get("tokenId")).toBe(TOKEN_ID);
    expect(seen.sales[0]!.searchParams.get("itemId")).toBeNull();
    // The activity opens on Listings: the owners are not read until their tab is picked.
    expect(within(await screen.findByTestId("item-activity")).getByRole("tab", { name: "Listings" })).toHaveAttribute("aria-selected", "true");
    expect(seen.owners).toHaveLength(0);
  });

  it("pages the sales five at a time", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    itemPage({ overrides: answers(seen, { sales: 7, owners: 1 }) });
    const sales = await screen.findByTestId("latest-sales");
    expect(within(sales).getAllByTestId("sale-row")).toHaveLength(5);
    expect(within(sales).getByRole("button", { name: "1" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(within(sales).getByRole("button", { name: "Next" }));
    await waitFor(() => expect(within(screen.getByTestId("latest-sales")).getAllByTestId("sale-row")).toHaveLength(2));
    expect(seen.sales.at(-1)!.searchParams.get("skip")).toBe("5");
    expect(seen.sales.at(-1)!.searchParams.get("first")).toBe("5");
  });

  it("the token route shows no sales until its token is known (LAND and the chain come from it)", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    const client = catalogClient("ok", { ...answers(seen), "/v1/nfts": { data: [], total: 0 } });
    tokenPage({ client });
    await waitFor(() => expect(client.calls.some((c) => c.url.includes("/v1/nfts"))).toBe(true));
    await act(async () => {});
    expect(screen.queryByTestId("latest-sales")).toBeNull();
    expect(seen.sales).toHaveLength(0);
  });

  it("pages the owners and goes back with Previous", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    itemPage({ overrides: answers(seen, { sales: 0, owners: 7 }) });
    const activity = await screen.findByTestId("item-activity");
    fireEvent.click(within(activity).getByRole("tab", { name: "Owners" }));
    fireEvent.click(await within(activity).findByRole("button", { name: "Next page" }));
    await waitFor(() => expect(seen.owners.at(-1)!.searchParams.get("skip")).toBe("5"));
    fireEvent.click(within(screen.getByTestId("item-activity")).getByRole("button", { name: "Previous page" }));
    await waitFor(() => expect(within(screen.getByTestId("item-activity")).getByRole("button", { name: "1" }).getAttribute("aria-current")).toBe("page"));
  });

  it("keeps the pager when a later page comes back empty, so the first page is still reachable", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    const overrides = answers(seen, { sales: 7, owners: 0 });
    const real = overrides["/v1/sales"] as (url: URL) => { data: unknown[]; total: number };
    overrides["/v1/sales"] = (url: URL) => (url.searchParams.get("skip") === "5" ? { data: [], total: 7 } : real(url));
    itemPage({ overrides });
    const sales = await screen.findByTestId("latest-sales");
    fireEvent.click(within(sales).getByRole("button", { name: "Next" }));
    await waitFor(() => expect(within(screen.getByTestId("latest-sales")).queryAllByTestId("sale-row")).toHaveLength(0));
    fireEvent.click(within(screen.getByTestId("latest-sales")).getByRole("button", { name: "Previous" }));
    await waitFor(() => expect(within(screen.getByTestId("latest-sales")).getAllByTestId("sale-row")).toHaveLength(5));
  });

  it("prices each sale in its own chain's MANA", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    itemPage({ overrides: { ...answers(seen), "/v1/sales": () => ({ data: [{ ...sale(1), chainId: 1, network: "ETHEREUM" }, sale(2)], total: 2 }) } });
    const rows = within(await screen.findByTestId("latest-sales")).getAllByTestId("sale-row");
    const ethereum = render(<GeneralMana />).container.firstElementChild!;
    const polygon = render(<GeneralPolygonMana />).container.firstElementChild!;
    // The price's MANA mark is the row's last icon (a phone card draws an arrow between the two accounts first).
    const mark = (row: HTMLElement) => Array.from(row.querySelectorAll("svg")).at(-1)?.innerHTML;
    expect(mark(rows[0]!)).toBe(ethereum.innerHTML);
    expect(mark(rows[1]!)).toBe(polygon.innerHTML);
  });

  it("says a later page failed, with a retry, instead of an empty table", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    const overrides = answers(seen, { sales: 7, owners: 0 });
    const real = overrides["/v1/sales"] as (url: URL) => unknown;
    let fail = true;
    overrides["/v1/sales"] = (url: URL) => {
      if (url.searchParams.get("skip") === "5" && fail) throw new Error("upstream down");
      return real(url);
    };
    itemPage({ overrides });
    fireEvent.click(within(await screen.findByTestId("latest-sales")).getByRole("button", { name: "Next" }));
    const error = await screen.findByTestId("history-error");
    fail = false;
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(screen.getByTestId("latest-sales")).getAllByTestId("sale-row")).toHaveLength(2));
    expect(screen.queryByTestId("history-error")).toBeNull();
  });

  it("Owners says a page failed, with a retry, over the rows kept from the page before", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    const overrides = answers(seen, { sales: 0, owners: 7 });
    const real = overrides["/v1/owners"] as (url: URL) => unknown;
    let fail = true;
    overrides["/v1/owners"] = (url: URL) => {
      if (url.searchParams.get("skip") === "5" && fail) throw new Error("owners down");
      return real(url);
    };
    itemPage({ overrides });
    const activity = await screen.findByTestId("item-activity");
    fireEvent.click(within(activity).getByRole("tab", { name: "Owners" }));
    expect(await within(activity).findAllByTestId("activity-owner")).not.toHaveLength(0);
    fireEvent.click(within(activity).getByRole("button", { name: "Next page" }));
    const alert = await within(activity).findByRole("alert");
    expect(alert.textContent).toContain("This page could not be loaded.");
    // The failed page's read keeps no rows from the page before (useShopQuery keeps them only while loading).
    expect(within(activity).queryAllByTestId("activity-owner")).toHaveLength(0);
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(activity).queryByRole("alert")).toBeNull());
    expect(within(activity).getByText("Showing 6-7 of 7")).toBeTruthy();
  });

  it("shows no sales section while there are no sales, and says so in the activity's owners tab", async () => {
    const seen = { sales: [] as URL[], owners: [] as URL[] };
    itemPage({ overrides: answers(seen, { sales: 0, owners: 0 }) });
    expect(await screen.findByRole("heading", { level: 1, name: "Nacho Hat" })).toBeTruthy();
    await waitFor(() => expect(seen.sales.length).toBeGreaterThan(0));
    expect(screen.queryByTestId("latest-sales")).toBeNull();
    fireEvent.click(within(screen.getByTestId("item-activity")).getByRole("tab", { name: "Owners" }));
    expect(await screen.findByText("There are no owners yet")).toBeTruthy();
  });
});

describe("the purchase is bound to the displayed listing's network", () => {
  /** An offer source that answers every query for its own asset, and records what was quoted. */
  function quoting() {
    const quoted: AssetId[] = [];
    const source: OfferSource = async (queries, session) => {
      quoted.push(...queries.map((q) => q.asset));
      return Object.fromEntries(queries.map((q) => [q.key, { ...storeMint(session), asset: q.asset }]));
    };
    return { quoted, source };
  }

  /** The cart page and an item or token route, rendered over `client` with `source` quoting. */
  function purchasePage(entry: string | { pathname: string; state?: unknown }, client: ShopClient, source: OfferSource, session: "web2" | "web3" = "web3") {
    return render(
      <ShopHarness path="/shop/*" entry={entry} session={session} offers={source} client={client}>
        <Routes>
          <Route path="item/:contractAddress/:itemId" element={<ItemDetailRoute />} />
          <Route path="token/:contractAddress/:tokenId" element={<ItemDetailRoute />} />
          <Route path="cart" element={<output data-testid="cart-page" />} />
        </Routes>
      </ShopHarness>,
    );
  }

  it("a Polygon store mint whose metadata read finds its Ethereum twin (same address, same item ID): the page shows the listing, and the quote, the cart line, the live store, the purchase target and the MANA settlement are all on Polygon", async () => {
    const mint = catalogFixtures.STORE_EMOTE;
    const quote = offerQuote(storeMint(web3()), "mana");
    if (quote?.method !== "mana") throw new Error("the fixture offer has no MANA quote");
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      // The metadata read names no network: here it answers with the Ethereum twin.
      "/v1/items": {
        data: [{ ...ITEM_META, name: "Ethereum Twin", urn: undefined, chainId: 1, network: "ETHEREUM", data: { wearable: { ...ITEM_META.data.wearable, description: "The other network's item." } } }],
        total: 1,
      },
      // The live store rows: the Polygon store sells at the quoted price; a row for the Ethereum twin comes first.
      "/v3/catalog/unified": (url: URL) =>
        url.searchParams.get("source") === "legacy"
          ? { data: [{ ...mint, chainId: 1, network: "ETHEREUM", manaWei: "1000000000000000000" }, { ...mint, manaWei: quote.amount.toString() }], total: 2 }
          : answers["/v3/catalog/unified"]!(url),
    });
    const { quoted, source } = quoting();
    purchasePage(`/shop/item/${COLLECTION}/${mint.itemId}`, client, source);
    expect(await screen.findByRole("heading", { level: 1, name: mint.name })).toBeTruthy();
    expect(screen.queryByText("The other network's item.")).toBeNull();
    fireEvent.click(await screen.findByTestId("cta-add-to-cart"));
    await waitFor(() => expect(shopCart.getSnapshot().lines).toHaveLength(1));

    const asset = { chainId: 137, contract: COLLECTION.toLowerCase(), token: { kind: "item", itemId: mint.itemId } };
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted).toEqual(quoted.map(() => asset));
    const line = shopCart.getSnapshot().lines[0]!;
    expect(line.asset).toEqual(asset);
    expect(line.display.name).toBe(mint.name);

    const session = web3();
    const offer = { ...storeMint(session), asset: line.asset };
    expect(offerSettlementKey(offer, "mana")?.chainId).toBe(137);
    const outcome = await resolveLine({ ...line, method: "mana" }, offer, session, BOOK.buyer, liveResolvers(client));
    if (outcome.status !== "buyable") throw new Error(`not buyable: ${outcome.status} (${outcome.detail ?? ""})`);
    expect(outcome.resolved).toMatchObject({ acquisition: "store", priceWei: quote.amount.toString() });
    expect(purchaseTargetFor(outcome.resolved)).toEqual({ kind: "store", mint: { chainId: 137, item: { collection: COLLECTION.toLowerCase(), itemId: mint.itemId, priceWei: quote.amount.toString() } } });
  });

  it.each(["web2", "web3"] as const)("an item on Ethereum is not for sale, whatever a listing says: nothing sells it new there (%s)", async (kind) => {
    onTestFinished(marketplaceOn());
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      "/v3/catalog/unified": (url: URL) => (url.searchParams.get("source") === "legacy" ? { data: [catalogFixtures.L1_MINT], total: 1 } : answers["/v3/catalog/unified"]!(url)),
    });
    const { quoted, source } = quoting();
    purchasePage(`/shop/item/${COLLECTION}/${catalogFixtures.L1_MINT.itemId}`, client, source, kind);
    expect(await screen.findByTestId("detail-not-for-sale")).toHaveTextContent("Not for Sale");
    expect(screen.queryByTestId("payment-panel")).toBeNull();
    expect(screen.queryByTestId("cta-add-to-cart")).toBeNull();
    expect(quoted).toEqual([]);
  });

  it("a token whose NFT row is on Ethereum and whose card from the navigation is Polygon's same token: the heading, the preview's URN, the purchase's label and the quote are all the Ethereum token's", async () => {
    onTestFinished(marketplaceOn());
    const row = catalogFixtures.tokenNft();
    const ethereumUrn = `urn:decentraland:ethereum:collections-v1:${COLLECTION}:resolved-boots`;
    const ethereumToken = { ...row, nft: { ...row.nft, name: "Resolved Ethereum Boots", image: "https://example.com/resolved.png", urn: ethereumUrn, network: "ETHEREUM", chainId: 1 } };
    const polygonCard = {
      ...unifiedListingToItem(catalogFixtures.RESALE_WEARABLE, false),
      name: "Other Polygon Hat",
      thumbnail: "https://example.com/other.png",
      urn: `urn:decentraland:matic:collections-v2:${COLLECTION}:${ITEM_ID}`,
    };
    const { quoted, source } = quoting();
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [ethereumToken], total: 1 } : { data: [], total: 0 }),
    });
    purchasePage({ pathname: `/shop/token/${COLLECTION}/${TOKEN_ID}`, state: { item: polygonCard } }, client, source);
    expect(await screen.findByRole("heading", { level: 1, name: /Resolved Ethereum Boots/ })).toBeTruthy();
    expect(screen.queryByText(/Other Polygon Hat/)).toBeNull();
    const buy = await screen.findByTestId("cta-buy");
    await waitFor(() => expect(buy).toBeEnabled());
    fireEvent.click(buy);
    // Bought over the page, from the wallet: the cart takes no resale.
    const dialog = await screen.findByTestId("land-trade-buy");
    expect(dialog).toHaveAccessibleName("Buy Item — Resolved Ethereum Boots");
    expect(dialog.querySelector('img[src="https://example.com/resolved.png"]')).toBeTruthy();
    expect(shopCart.getSnapshot().lines).toEqual([]);
    expect(screen.queryByTestId("cart-page")).toBeNull();
    const asset = { chainId: 1, contract: COLLECTION.toLowerCase(), token: { kind: "token", tokenId: TOKEN_ID } };
    expect(quoted).toEqual(quoted.map(() => asset));
  });

  it("a token route reads its item's resales and quotes only once the token's own read answers, by its item and on its chain", async () => {
    onTestFinished(marketplaceOn());
    let releaseToken = (): void => undefined;
    const tokenHeld = new Promise<void>((r) => (releaseToken = r));
    const row = catalogFixtures.tokenNft();
    const ethereumToken = { ...row, nft: { ...row.nft, network: "ETHEREUM", chainId: 1 } };
    const answers = defaultAnswers();
    const resaleReads: string[] = [];
    const client = catalogClient("ok", {
      "/v1/nfts": async (url: URL) => {
        if (!url.searchParams.get("tokenId") || url.searchParams.get("owner")) return { data: [], total: 0 };
        await tokenHeld;
        return { data: [ethereumToken], total: 1 };
      },
      "/v3/catalog/unified": answers["/v3/catalog/unified"],
      "/v3/catalog/token-resale": (url: URL) => {
        resaleReads.push(url.searchParams.get("itemId")!);
        expect(url.searchParams.get("network")).toBe("ETHEREUM");
        return null;
      },
    });
    const { quoted, source } = quoting();
    purchasePage(`/shop/token/${COLLECTION}/${TOKEN_ID}`, client, source);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    // Which item's sales to read is the token row's to say: nothing is read, or quoted, before it answers.
    expect(resaleReads).toEqual([]);
    expect(quoted).toEqual([]);
    expect(screen.queryByTestId("cta-buy")).toBeNull();
    expect(screen.queryByTestId("cta-add-to-cart")).toBeNull();
    await act(async () => releaseToken());
    await waitFor(() => expect(quoted.length).toBeGreaterThan(0));
    expect(resaleReads.length).toBeGreaterThan(0);
    expect(resaleReads).toEqual(resaleReads.map(() => ethereumToken.nft.itemId));
    expect(quoted).toEqual(quoted.map(() => ({ chainId: 1, contract: COLLECTION.toLowerCase(), token: { kind: "token", tokenId: TOKEN_ID } })));
  });

  it("a token read's empty answer counts for its own visit only: a revisit over the cached one quotes nothing until its read answers", async () => {
    onTestFinished(marketplaceOn());
    const row = catalogFixtures.tokenNft();
    const ethereumToken = { ...row, nft: { ...row.nft, network: "ETHEREUM", chainId: 1 } };
    // The token's read: empty on the first visit; on the revisit it finds the Ethereum token, once the test releases it.
    let tokenHeld: Promise<void> | null = null;
    let releaseToken = (): void => undefined;
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      "/v1/nfts": async (url: URL) => {
        if (!url.searchParams.get("tokenId") || url.searchParams.get("owner")) return { data: [], total: 0 };
        if (!tokenHeld) return { data: [], total: 0 };
        await tokenHeld;
        return { data: [ethereumToken], total: 1 };
      },
      "/v3/catalog/unified": answers["/v3/catalog/unified"],
      "/v3/catalog/token-resale": (url: URL) => url.searchParams.get("network") === "MATIC" ? { ...RESALE_WEARABLE, itemId: "0" } : null,
    });
    const polygonToken = { chainId: 137, contract: COLLECTION.toLowerCase(), token: { kind: "token", tokenId: TOKEN_ID } };
    const ethereumAsset = { ...polygonToken, chainId: 1 };
    const tokenPath = `/shop/token/${COLLECTION}/${TOKEN_ID}`;
    let go: (to: string) => void = () => {};
    function Nav() {
      const navigate = useNavigate();
      go = navigate;
      return null;
    }
    const { quoted, source } = quoting();
    render(
      <ShopHarness path="/shop/*" entry={tokenPath} session="web3" offers={source} client={client}>
        <Nav />
        <Routes>
          <Route path="token/:contractAddress/:tokenId" element={<ItemDetailRoute />} />
          <Route path="cart" element={<output data-testid="cart-page" />} />
        </Routes>
      </ShopHarness>,
    );

    // Cold: the read settles empty, so the one resale of that token ID is what the page sells.
    await waitFor(() => expect(quoted.length).toBeGreaterThan(0));
    expect(quoted).toEqual(quoted.map(() => polygonToken));
    expect(await screen.findByTestId("cta-buy")).toBeTruthy();

    // Away and back: the cached empty answer is the last visit's, and the read is out again.
    act(() => go("/shop/cart"));
    expect(await screen.findByTestId("cart-page")).toBeTruthy();
    tokenHeld = new Promise<void>((r) => (releaseToken = r));
    quoted.length = 0;
    act(() => go(tokenPath));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(quoted).toEqual([]);
    expect(screen.queryByTestId("cta-buy")).toBeNull();
    await act(async () => releaseToken());
    await waitFor(() => expect(quoted.length).toBeGreaterThan(0));
    expect(quoted).toEqual(quoted.map(() => ethereumAsset));
  });

  it("a direct item link whose listing read fails shows the failed state with a retry, not \"Not for Sale\"", async () => {
    const answers = defaultAnswers();
    let failing = true;
    itemPage({
      offers: { kind: "storeMint" },
      overrides: {
        "/v3/catalog/unified": (url: URL) => {
          if (url.searchParams.get("itemId") && failing) throw new Error("the listings read failed");
          return answers["/v3/catalog/unified"]!(url);
        },
      },
    });
    const outage = await screen.findByTestId("payment-outage");
    expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    failing = false;
    fireEvent.click(within(outage).getByRole("button"));
    expect(await screen.findByTestId("cta-add-to-cart")).toBeTruthy();
  });

  it("an item page whose only listing is a resale quotes that NFT, not the item", async () => {
    onTestFinished(marketplaceOn());
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      "/v3/catalog/unified": (url: URL) => (url.searchParams.get("itemId") === ITEM_ID ? { data: [catalogFixtures.RESALE_WEARABLE], total: 1 } : answers["/v3/catalog/unified"]!(url)),
    });
    const { quoted, source } = quoting();
    purchasePage(`/shop/item/${COLLECTION}/${ITEM_ID}`, client, source);
    await waitFor(() => expect(quoted.length).toBeGreaterThan(0));
    expect(quoted).toEqual(quoted.map(() => ({ chainId: 137, contract: COLLECTION.toLowerCase(), token: { kind: "token", tokenId: TOKEN_ID } })));
  });

  it("a failed listing read is no \"Sold out\", even with the metadata at 0 left: the failed state and its retry, and nothing to buy until it answers", async () => {
    const answers = defaultAnswers();
    let failing = true;
    itemPage({
      offers: { kind: "storeMint" },
      overrides: {
        "/v3/catalog/unified": (url: URL) => {
          if (url.searchParams.get("itemId") && failing) throw new Error("the listings read failed");
          return answers["/v3/catalog/unified"]!(url);
        },
        "/v1/items": (url: URL) => (url.searchParams.get("itemId") === ITEM_ID ? { data: [{ ...ITEM_META, available: "0" }], total: 1 } : answers["/v1/items"]!(url)),
      },
    });
    const outage = await screen.findByTestId("payment-outage");
    expect(screen.queryByText("Sold out")).toBeNull();
    expect(screen.queryByTestId("detail-not-for-sale")).toBeNull();
    for (const cta of ["cta-buy", "cta-buy-now", "cta-add-to-cart"]) {
      const button = screen.queryByTestId(cta);
      if (button) expect(button).toBeDisabled();
    }
    failing = false;
    fireEvent.click(within(outage).getByRole("button"));
    expect(await screen.findByTestId("cta-add-to-cart")).toBeTruthy();
  });

  it("an Ethereum collections-v1 token's signed resale is found under its own item, never the one its ID would shift to", async () => {
    onTestFinished(marketplaceOn());
    // Token 42 of item 7 on Ethereum: its ID would shift to item 0.
    const row = catalogFixtures.tokenNft();
    const ethereumToken = { ...row, nft: { ...row.nft, id: `${COLLECTION}-42`, tokenId: "42", issuedId: "42", itemId: ITEM_ID, network: "ETHEREUM", chainId: 1 }, order: null };
    const resale = { ...RESALE_WEARABLE, tokenId: "42", chainId: 1, network: "ETHEREUM", tradeId: "trade-ethereum-42" };
    const asked: string[] = [];
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") === "42" && !url.searchParams.get("owner") ? { data: [ethereumToken], total: 1 } : { data: [], total: 0 }),
      "/v3/catalog/unified": answers["/v3/catalog/unified"],
      "/v3/catalog/token-resale": (url: URL) => {
        const itemId = url.searchParams.get("itemId")!;
        asked.push(itemId);
        return itemId === ITEM_ID ? resale : null;
      },
    });
    const { quoted, source } = quoting();
    purchasePage(`/shop/token/${COLLECTION}/42`, client, source);
    expect(await screen.findByTestId("cta-buy")).toBeTruthy();
    expect(asked).toContain(ITEM_ID);
    expect(asked).not.toContain("0");
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted).toEqual(quoted.map(() => ({ chainId: 1, contract: COLLECTION.toLowerCase(), token: { kind: "token", tokenId: "42" } })));
  });

  it("a direct item link whose listing read fails and whose metadata answers empty shows the failed read and its retry, not a missing item", async () => {
    const answers = defaultAnswers();
    let failing = true;
    itemPage({
      offers: { kind: "storeMint" },
      overrides: {
        "/v3/catalog/unified": (url: URL) => {
          if (url.searchParams.get("itemId") && failing) throw new Error("the listings read failed");
          return answers["/v3/catalog/unified"]!(url);
        },
        "/v1/items": (url: URL) => (url.searchParams.get("itemId") ? { data: [], total: 0 } : answers["/v1/items"]!(url)),
      },
    });
    const failed = await screen.findByTestId("item-error");
    expect(screen.queryByTestId("item-not-found")).toBeNull();
    failing = false;
    fireEvent.click(within(failed).getByRole("button"));
    expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
    expect(screen.queryByTestId("item-not-found")).toBeNull();
  });

  it("a token on Ethereum whose item's resales list the Polygon twin's copy of the same token ID: the page sells the Ethereum token", async () => {
    onTestFinished(marketplaceOn());
    const row = catalogFixtures.tokenNft();
    const ethereumToken = { ...row, nft: { ...row.nft, network: "ETHEREUM", chainId: 1 } };
    const { quoted, source } = quoting();
    const answers = defaultAnswers();
    const client = catalogClient("ok", {
      "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") && !url.searchParams.get("owner") ? { data: [ethereumToken], total: 1 } : { data: [], total: 0 }),
      // The item's resales (by the item the token ID shifts to): the Polygon twin's open resale of token 42.
      "/v3/catalog/unified": (url: URL) => (url.searchParams.get("itemId") ? { data: [RESALE_WEARABLE], total: 1 } : answers["/v3/catalog/unified"]!(url)),
    });
    render(
      <ShopHarness path="/shop/token/:contractAddress/:tokenId" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}`} session="web3" offers={source} client={client}>
        <ItemDetailRoute />
      </ShopHarness>,
    );
    expect(await screen.findByTestId("cta-buy")).toBeTruthy();
    expect(screen.queryByTestId("purchase-refused")).toBeNull();
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted).toEqual(quoted.map(() => ({ chainId: 1, contract: COLLECTION.toLowerCase(), token: { kind: "token", tokenId: TOKEN_ID } })));
  });

  it("a listing the Shop can't name a sale for (here, on an unsupported chain): the page refuses to sell, and says so", async () => {
    const answers = defaultAnswers();
    const { quoted, source } = quoting();
    const client = catalogClient("ok", {
      "/v3/catalog/unified": (url: URL) => (url.searchParams.get("itemId") === ITEM_ID ? { data: [{ ...catalogFixtures.PRIMARY_WEARABLE, chainId: 56 }], total: 1 } : answers["/v3/catalog/unified"]!(url)),
    });
    render(
      <ShopHarness path="/shop/item/:contractAddress/:itemId" entry={`/shop/item/${COLLECTION}/${ITEM_ID}`} session="web3" offers={source} client={client}>
        <ItemDetailRoute />
      </ShopHarness>,
    );
    expect(await screen.findByTestId("purchase-refused")).toHaveTextContent("This listing can't be bought right now.");
    expect(screen.queryByTestId("cta-buy-now")).toBeNull();
    expect(screen.queryByTestId("cta-add-to-cart")).toBeNull();
    expect(quoted).toEqual([]);
  });

  /** A card's item for item 7, on sale, as the navigation hands it over. */
  const seededCard = () => ({ item: unifiedListingToItem(catalogFixtures.PRIMARY_WEARABLE, false) });

  it("a card seeded on sale whose listing read finds no row: the page says it's not for sale rather than waiting forever", async () => {
    const answers = defaultAnswers();
    itemPage({
      offers: { kind: "storeMint" },
      state: seededCard(),
      overrides: { "/v3/catalog/unified": (url: URL) => (url.searchParams.get("itemId") ? { data: [], total: 0 } : answers["/v3/catalog/unified"]!(url)) },
    });
    expect(await screen.findByTestId("detail-not-for-sale")).toBeTruthy();
    expect(screen.queryByTestId("payment-loading")).toBeNull();
  });

  it("a card seeded on sale whose listing read fails: the panel says so, and its retry reads the listing again", async () => {
    const answers = defaultAnswers();
    let failing = true;
    itemPage({
      offers: { kind: "storeMint" },
      state: seededCard(),
      overrides: {
        "/v3/catalog/unified": (url: URL) => {
          if (url.searchParams.get("itemId") && failing) throw new Error("the listings read failed");
          return answers["/v3/catalog/unified"]!(url);
        },
      },
    });
    const outage = await screen.findByTestId("payment-outage");
    expect(screen.queryByTestId("payment-loading")).toBeNull();
    failing = false;
    fireEvent.click(within(outage).getByRole("button"));
    expect(await screen.findByTestId("cta-add-to-cart")).toBeTruthy();
  });
});
