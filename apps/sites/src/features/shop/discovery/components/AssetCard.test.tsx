// @vitest-environment jsdom
import "../../test-setup";
// The product card's own parts: the rarity flap, the creator line while its profile loads and when its
// picture fails, the sale price with what a screen reader hears, and which row the cart button replaces.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { shopCartDrawer } from "@shop/cart/drawer";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { shopCart, ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { marketplaceOn } from "../../market/testing-flags";
import { catalogClient, catalogRow, COLLECTION, CREATOR, ethereumRow, fixtureHost, PRIMARY_WEARABLE, ShopHarness, STORE_EMOTE, type HarnessProps, type SessionKind } from "../fixtures";
import { RESOLD_OTHERWISE, unifiedListingToItem, type UnifiedListingRaw } from "@shop/discovery/api";
import { toCatalogItem, type CatalogItem } from "@shop/discovery/lib/catalogItem";
import { rarityCardPalette, rarityColor } from "@shop/discovery/lib/rarity";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import AssetCard, { CardCreator } from "./AssetCard";
import { toMyAsset } from "@shop/market/lib/api";
import { nftRow } from "../../market/fixtures";
import AssetTile from "../../market/components/AssetTile";
import ItemCard from "../../market/components/ItemCard";
import CategoryFlap from "./CategoryFlap";

const capability = vi.hoisted(() => ({ on: false }));
vi.mock("../../market/ethereum/capability", () => ({ useEthereumByEmail: () => capability.on }));

const FACE = "https://profile-images.example/face.png";

function profileAnswer(picture: boolean) {
  return {
    avatars: [{ ethAddress: CREATOR, userId: CREATOR, name: "nacho", hasClaimedName: true, avatar: picture ? { snapshots: { face256: FACE, body: FACE } } : {} }],
  };
}

let profiles: (() => unknown) | null = null;
beforeEach(() => {
  profiles = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/shop-api/v1/profiles/faces") && profiles) return new Response(JSON.stringify([profiles()]), { status: 200, headers: { "content-type": "application/json" } });
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  invalidateShopQueries();
});
afterEach(() => vi.unstubAllGlobals());

const item = (over: Partial<CatalogItem> = {}): CatalogItem => ({ ...toCatalogItem(catalogRow(PRIMARY_WEARABLE)), ...over });

function card(it: CatalogItem, session: SessionKind = "signedOut", props: Partial<Parameters<typeof AssetCard>[0]> = {}) {
  return render(
    <ShopHarness path="*" entry="/shop/items" session={session}>
      <AssetCard item={it} {...props} />
    </ShopHarness>,
  );
}

vi.mock("../../detail/components/ItemPreview", () => ({ CardPreview: () => <span data-testid="hovered-item" /> }));

describe("3D previews on catalogue cards", () => {
  beforeEach(() => {
    vi.stubGlobal("WebGLRenderingContext", function WebGLRenderingContext() {});
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: !query.includes("max-width") }));
  });

  function pointAtCard(testId = "card") {
    const node = screen.getByTestId(testId);
    const matches = node.matches.bind(node);
    vi.spyOn(node, "matches").mockImplementation((query) => query === ":hover" || matches(query));
    return node;
  }

  it.each([PRIMARY_WEARABLE, STORE_EMOTE])("previews a $category only on sustained mouse hover until leave", async (row) => {
    card(toCatalogItem(catalogRow(row)));
    const node = pointAtCard();
    fireEvent.pointerOver(node, { pointerType: "mouse" });
    expect(screen.getByTestId("card-skeleton").getAttribute("aria-hidden")).toBe("true");
    fireEvent.pointerOut(node, { pointerType: "mouse" });
    expect(screen.queryByTestId("card-skeleton")).toBeNull();
    fireEvent.pointerOver(node, { pointerType: "touch" });
    expect(screen.queryByTestId("card-skeleton")).toBeNull();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 220)));
    expect(screen.queryByTestId("hovered-item")).toBeNull();
    fireEvent.pointerOver(node, { pointerType: "mouse" });
    expect(screen.queryByTestId("hovered-item")).toBeNull();
    const loader = screen.getByTestId("card-skeleton");
    expect(loader.previousElementSibling?.getAttribute("data-card-preview")).toBe("loading");
    await screen.findByTestId("hovered-item");
    expect(screen.getByTestId("card-skeleton")).toBe(loader);
    fireEvent.pointerOut(node, { pointerType: "mouse" });
    expect(screen.queryByTestId("hovered-item")).toBeNull();
  });

  it.each(["trending", "deals", "new_creations", "suggested", "related", "recently_viewed"] as const)(
    "previews items in the %s row",
    async (source) => {
      card(item(), "signedOut", { source });
      fireEvent.pointerOver(pointAtCard(), { pointerType: "mouse" });
      expect(screen.getByTestId("card-skeleton")).toBeTruthy();
      await screen.findByTestId("hovered-item");
    },
  );

  it.each(["shop-item-card", "shop-asset-tile"])("previews the %s and cancels on pointer exit", async (testId) => {
    const row = item();
    render(
      <ShopHarness path="*" entry="/shop/items" session="signedOut">
        {testId === "shop-item-card" ? (
          <ItemCard item={{ ...row, key: row.id, itemId: "1", available: 1, isOnSale: false }} />
        ) : (
          <AssetTile asset={toMyAsset(nftRow({ tokenId: "1", itemId: "0", name: "Dance", category: "emote" }))} />
        )}
      </ShopHarness>,
    );
    const node = pointAtCard(testId);
    fireEvent.pointerOver(node, { pointerType: "mouse" });
    await screen.findByTestId("hovered-item");
    fireEvent.pointerOut(node, { pointerType: "mouse" });
    expect(screen.queryByTestId("hovered-item")).toBeNull();
  });

  it("skips the loader when a wearable has no preview URN or item ID", () => {
    card(item({ urn: undefined, itemId: null }));
    fireEvent.pointerOver(pointAtCard(), { pointerType: "mouse" });
    expect(screen.queryByTestId("card-skeleton")).toBeNull();
  });

  it("skips the loader and preview on devices without WebGL", () => {
    vi.stubGlobal("WebGLRenderingContext", undefined);
    card(item());
    fireEvent.pointerOver(pointAtCard(), { pointerType: "mouse" });
    expect(screen.queryByTestId("card-skeleton")).toBeNull();
  });

  it("does not start a card preview when the pointer or motion preference rules it out", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    card(item());
    fireEvent.pointerOver(pointAtCard(), { pointerType: "mouse" });
    expect(screen.queryByTestId("card-skeleton")).toBeNull();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 220)));
    expect(screen.queryByTestId("hovered-item")).toBeNull();
  });
});

/** Lets the batched profile read land inside act. */
const settle = () => act(async () => new Promise((r) => setTimeout(r, 120)));

/**
 * VIEW and the round arrow, as upstream's ViewCtaLink and ViewRoundLink: links to the detail page (so VIEW
 * takes the cart button's hover), hidden from assistive tech and out of the tab order, which the card's
 * overlay link already covers.
 */
function expectViewLinks() {
  const detail = screen.getByTestId("card-link").getAttribute("href");
  expect(detail).toBeTruthy();
  expect(screen.getByTestId("card-view")).toHaveTextContent("View");
  for (const id of ["card-view", "card-view-round"]) {
    const el = screen.getByTestId(id);
    expect(el.tagName).toBe("A");
    expect(el).toHaveAttribute("href", detail);
    expect(el).toHaveAttribute("aria-hidden", "true");
    expect(el).toHaveAttribute("tabindex", "-1");
  }
}

describe("an item on Ethereum, which only its owners sell", () => {
  const unpriced = { priceCredits: 0, onSale: false, hasPrimaryListing: false, tradeId: undefined, manaWei: null };
  const onEthereum = (over: Partial<CatalogItem> = {}) => item({ chainId: 1, network: "ETHEREUM", ...unpriced, ...over });
  const resold = () => ({ data: [ethereumRow("7", "Hat", 60), ethereumRow("8", "Other Hat", null)], total: 2 });
  beforeEach(() => marketplaceOn());

  /** The cards on one page, with the reads of their copies. */
  function cards(shown: CatalogItem[], answer: unknown = resold, { session, manaHeld = false, primed, outdated }: { session?: SessionKind; manaHeld?: boolean | null; primed?: HarnessProps["primed"]; outdated?: boolean } = {}) {
    const client = catalogClient("ok", { "/v2/catalog": answer });
    render(
      <ShopHarness path="*" entry="/shop/items" client={client} session={session} primed={primed}>
        <ShopManaHeldContext.Provider value={manaHeld}>{shown.map((it, n) => <AssetCard key={n} item={it} outdated={outdated} />)}</ShopManaHeldContext.Provider>
      </ShopHarness>,
    );
    return () => client.calls.map((c) => new URL(c.url)).filter((u) => u.pathname.endsWith("/v2/catalog"));
  }

  it("shows what the cheapest copy costs, read once for the cards of a page, and still leads to its page", async () => {
    const reads = cards([onEthereum({ itemId: "7" }), onEthereum({ itemId: "8" })]);
    // Neither is said to be out of sale while that is being read.
    expect(screen.queryByTestId("card-nfs")).toBeNull();
    expect(await screen.findByTestId("card-price")).toHaveTextContent("60 MANA");
    expect(screen.getByTestId("card-price").closest("[data-price-align]")).toHaveAttribute("data-price-align", "bottom");
    expect(screen.getAllByTestId("card-nfs")).toHaveLength(1);
    expect(reads()).toHaveLength(1);
    // Asked for what is on sale, it fails rather than leave out a listing it can't read.
    expect([reads()[0]!.searchParams.get("network"), reads()[0]!.searchParams.get("isOnSale")]).toEqual(["ETHEREUM", "true"]);
    expect(reads()[0]!.searchParams.getAll("id")).toEqual([`${COLLECTION}-7`.toLowerCase(), `${COLLECTION}-8`.toLowerCase()]);
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expect(screen.getAllByTestId("card-view")).toHaveLength(2);
  });

  it.each([
    ["holds MANA", false, true],
    ["can send the transaction from its own address", true, false],
  ])("shows it to an email account that %s", async (_, sends, manaHeld) => {
    capability.on = sends;
    onTestFinished(() => void (capability.on = false));
    const reads = cards([onEthereum({ itemId: "7" })], resold, { session: "web2", manaHeld });
    expect(await screen.findByTestId("card-price")).toHaveTextContent("60 MANA");
    expect(reads()).toHaveLength(1);
  });

  it("takes the row's own answer, also when it says that no copy is on sale", async () => {
    const reads = cards([onEthereum({ resaleFromWei: "90000000000000000000" }), onEthereum({ resaleFromWei: null })]);
    expect(await screen.findByTestId("card-price")).toHaveTextContent("90 MANA");
    expect(screen.getByTestId("card-nfs")).toHaveTextContent("Not for Sale");
    await settle();
    expect(reads()).toEqual([]);
  });

  it("says nothing of the price of a copy that isn't on sale in MANA, by its row or by its own read, rather than Not for Sale", async () => {
    const reads = cards([onEthereum({ resaleFromWei: RESOLD_OTHERWISE }), onEthereum({ itemId: "7" })], { data: [{ ...ethereumRow("7", "Hat", 60), minListingPriceCurrency: "USD" }], total: 1 });
    await waitFor(() => expect(reads()).toHaveLength(1));
    await settle();
    expect(screen.getAllByTestId("card")).toHaveLength(2);
    expect([screen.queryByTestId("card-nfs"), screen.queryByTestId("card-price")]).toEqual([null, null]);
  });

  it("says Not for Sale once the read answers that no copy is, and nothing of its price when the read fails", async () => {
    const answered = cards([onEthereum()], { data: [], total: 0 });
    expect(await screen.findByTestId("card-nfs")).toHaveTextContent("Not for Sale");
    expect(answered()).toHaveLength(1);
    cleanup();
    invalidateShopQueries();
    const failed = cards([onEthereum(), onEthereum({ itemId: "8" })], () => Promise.reject(new Error("down")));
    await waitFor(() => expect(failed().length).toBeGreaterThan(0));
    await settle();
    expect(screen.getAllByTestId("card")).toHaveLength(2);
    expect(screen.queryByTestId("card-nfs")).toBeNull();
    expect(screen.queryByTestId("card-price")).toBeNull();
  });

  it.each([
    ["no copy on sale", null, "card-nfs"],
    ["80 MANA", `${80n * 10n ** 18n}`, "card-price"],
  ])("says nothing of its price once reading it again fails, whatever it said a while ago: %s", async (_, before, said) => {
    const primed: HarnessProps["primed"] = [[["ethereum-resale-price", `${COLLECTION}-7`.toLowerCase()], before, Date.now() - 31_000]];
    let fail = () => {};
    const reads = cards([onEthereum({ itemId: "7" })], () => new Promise((_, reject) => (fail = () => reject(new Error("down")))), { primed });
    expect(await screen.findByTestId(said)).toBeInTheDocument();
    await waitFor(() => expect(reads()).toHaveLength(1));
    fail();
    await waitFor(() => expect(screen.queryByTestId(said)).toBeNull());
    expect([screen.queryByTestId("card-nfs"), screen.queryByTestId("card-price")]).toEqual([null, null]);
  });

  it("still says nothing of it on another page after that, until it is read", async () => {
    const primed: HarnessProps["primed"] = [[["ethereum-resale-price", `${COLLECTION}-7`.toLowerCase()], `${80n * 10n ** 18n}`, Date.now() - 31_000]];
    let read: () => unknown = () => Promise.reject(new Error("down"));
    const client = catalogClient("ok", { "/v2/catalog": () => read() });
    const [first, again] = [onEthereum({ itemId: "7" }), onEthereum({ itemId: "7", name: "Again" })];
    const page = (shown: CatalogItem | null) => (
      <ShopHarness path="*" entry="/shop/items" client={client} primed={primed}>
        {shown ? <AssetCard item={shown} /> : null}
      </ShopHarness>
    );
    const { rerender } = render(page(first));
    expect(await screen.findByTestId("card-price")).toHaveTextContent("80 MANA");
    await waitFor(() => expect(screen.queryByTestId("card-price")).toBeNull());
    rerender(page(null));
    let answer = () => {};
    const held = new Promise((resolve) => (answer = () => resolve(resold())));
    read = () => held;
    rerender(page(again));
    await settle();
    expect(screen.getByText("Again")).toBeInTheDocument();
    expect([screen.queryByTestId("card-nfs"), screen.queryByTestId("card-price")]).toEqual([null, null]);
    answer();
    expect(await screen.findByTestId("card-price")).toHaveTextContent("60 MANA");
  });

  it.each([
    ["who sees resales", {}],
    ["an account whose MANA isn't read yet", { session: "web2", manaHeld: null }],
  ] as const)("says nothing of what its row said once its grid couldn't be read again, to %s", async (_, visitor) => {
    const reads = cards([onEthereum({ resaleFromWei: "90000000000000000000" }), onEthereum({ resaleFromWei: null })], resold, { ...visitor, outdated: true });
    await settle();
    expect(screen.getAllByTestId("card")).toHaveLength(2);
    expect([screen.queryByTestId("card-nfs"), screen.queryByTestId("card-price")]).toEqual([null, null]);
    expect(reads()).toEqual([]);
  });

  it("keeps what its own read says when its grid couldn't be read again, and an item on Polygon as it was", async () => {
    cards([onEthereum({ itemId: "7" }), item(unpriced)], resold, { outdated: true });
    expect(await screen.findByTestId("card-price")).toHaveTextContent("60 MANA");
    expect(screen.getAllByTestId("card-nfs")).toHaveLength(1);
  });

  it("doesn't say Not for Sale before it knows whether the account sees resales, except of one with no copy on sale and of one on Polygon", async () => {
    // A managed account whose MANA isn't read yet.
    const reads = cards([onEthereum({ resaleFromWei: "90000000000000000000" }), onEthereum(), onEthereum({ resaleFromWei: null }), item(unpriced)], resold, { session: "web2", manaHeld: null });
    await settle();
    expect(screen.getAllByTestId("card-nfs")).toHaveLength(2);
    expect(screen.queryByTestId("card-price")).toBeNull();
    expect(reads()).toEqual([]);
  });

  it("asks nothing and shows no resale price to who doesn't see resales", async () => {
    onTestFinished(marketplaceOn(false));
    const reads = cards([onEthereum({ resaleFromWei: "90000000000000000000" }), onEthereum()]);
    await settle();
    expect(screen.getAllByTestId("card-nfs")).toHaveLength(2);
    expect(reads()).toEqual([]);
  });

  it("leaves an item on Polygon as it was: Not for Sale, whatever its owners resell", async () => {
    const reads = cards([item({ ...unpriced, resaleFromWei: "90000000000000000000" }), item(unpriced)]);
    await settle();
    expect(screen.getAllByTestId("card-nfs")).toHaveLength(2);
    expect(reads()).toEqual([]);
  });
});

describe("rarityCardPalette", () => {
  it("gives a rarity its tile, flap and label colours, and anything else the neutral tile", () => {
    const epic = rarityCardPalette("Epic");
    expect(epic.flap).toBe(rarityColor("epic"));
    expect(epic.label).toBe("#438fff");
    expect(epic.labelBg).toBe("rgba(67, 143, 255, 0.2)");
    expect(epic.background).toMatch(/^radial-gradient\(ellipse 135.5% 135.5% at 50% 50%/);
    for (const none of [null, undefined, "", "legendaryish"]) {
      expect(rarityCardPalette(none)).toEqual({ flap: "#a09ba8", stroke: "#a09ba8", label: "#cfcdd4", labelBg: "rgba(236, 235, 237, 0.2)", background: "#ecebed" });
    }
  });
});

describe("CategoryFlap", () => {
  it("is drawn in the rarity's colour with the category's glyph, and hidden from assistive tech", () => {
    render(<CategoryFlap item={{ category: "wearable", wearableCategory: "hat", rarity: "epic" }} />);
    const flap = screen.getByTestId("category-flap");
    expect(flap.style.getPropertyValue("--flap-color")).toBe(rarityColor("epic"));
    expect(flap).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("category-flap-icon")).toBeTruthy();
  });
});

describe("the card's creator line", () => {
  it("stays blank while the profile loads, then shows the avatar and the name, read as by its creator", async () => {
    profiles = () => profileAnswer(true);
    render(
      <ShopHarness>
        <CardCreator address={CREATOR} />
      </ShopHarness>,
    );
    expect(screen.queryByTestId("creator")).toBeNull();
    await settle();
    expect(screen.getByTestId("creator-display")).toHaveTextContent("Nacho");
    expect(screen.getByTestId("creator-ava").getAttribute("src")).toBeTruthy();
    expect(within(screen.getByTestId("creator-name")).getByText("By Nacho")).toBeTruthy();
  });

  it("falls back to the coloured initial when the picture fails", async () => {
    profiles = () => profileAnswer(true);
    render(
      <ShopHarness>
        <CardCreator address={CREATOR} />
      </ShopHarness>,
    );
    await settle();
    fireEvent.error(screen.getByTestId("creator-ava"));
    expect(screen.queryByTestId("creator-ava")).toBeNull();
    expect(screen.getByTestId("creator-ava-letter")).toHaveTextContent("N");
  });

  it("shows the short address for an empty profile the feed carries, and asks for none", async () => {
    profiles = () => profileAnswer(true);
    card(item({ creatorProfile: { name: "", face: null, claimed: false } }));
    expect(screen.getByTestId("creator-display")).toHaveTextContent(`${CREATOR.slice(0, 6)}…${CREATOR.slice(-4)}`);
    expect(screen.queryByTestId("creator-ava")).toBeNull();
    await settle();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes("/shop-api/v1/profiles/faces"))).toBe(false);
  });

  it("paints a profile the feed carries at once and asks for none", async () => {
    profiles = () => profileAnswer(true);
    card(item({ creatorProfile: { name: "nacho", face: FACE, claimed: true } }));
    expect(screen.getByTestId("creator-display")).toHaveTextContent("Nacho");
    expect(screen.getByTestId("creator-ava").getAttribute("src")).toBe(FACE);
    await settle();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes("/shop-api/v1/profiles/faces"))).toBe(false);
  });

  it("shows a name it is given at once, without waiting for the profile", () => {
    render(
      <ShopHarness>
        <CardCreator address={CREATOR} name="Studio Nacho" />
      </ShopHarness>,
    );
    expect(screen.getByTestId("creator-display")).toHaveTextContent("Studio Nacho");
    expect(screen.getByTestId("creator-ava-letter")).toHaveTextContent("S");
  });
});

describe("the card's badges", () => {
  it.each<[string, UnifiedListingRaw, string[]]>([
    ["a wearable", PRIMARY_WEARABLE, []],
    ["a smart wearable", { ...PRIMARY_WEARABLE, isSmart: true }, ["Smart"]],
    ["an emote that plays once", { ...STORE_EMOTE, emoteLoop: false }, ["Play once"]],
    ["an emote that loops", { ...STORE_EMOTE, emoteLoop: true }, ["Play loop"]],
  ])("%s, from the row the grid reads", (_, row, badges) => {
    card(unifiedListingToItem(row, false));
    expect([screen.queryByTestId("chip-smart")?.textContent, screen.queryByTestId("chip-play-mode")?.title].filter(Boolean)).toEqual(badges);
  });
});

describe("the card's price row", () => {
  const sale = { compareAtCredits: 20, priceCredits: 14, saleEndsAt: Date.now() + 86_400_000 };

  it("on sale: the new and the struck price, each read with its unit, and no MANA, a web3 wallet's card included", async () => {
    card(item({ ...sale, manaWei: "4020000000000000000" }), "web3");
    await settle();
    const now = screen.getByTestId("card-price-now");
    const was = screen.getByTestId("card-price-was");
    expect(now).toHaveTextContent("14");
    expect(within(now).getByText("14 Credits")).toBeTruthy();
    expect(within(was).getByText("was 20 Credits")).toBeTruthy();
    // The unit is for assistive technology only: clipped, never drawn beside the coin.
    for (const unit of [within(now).getByText("14 Credits"), within(was).getByText("was 20 Credits")]) {
      expect(getComputedStyle(unit)).toMatchObject({ position: "absolute", width: "1px", height: "1px", overflow: "hidden" });
    }
    expect(screen.queryByTestId("card-price-mana")).toBeNull();
    expect(now.parentElement).not.toHaveTextContent("MANA");
  });

  it("on sale with few units left at the price, says nothing about them: the hint is the item page's, not the card's", async () => {
    card(item({ ...sale, saleUnitsLeft: 3 }));
    await settle();
    expect(screen.getByTestId("card-price-was")).toBeTruthy();
    expect(screen.queryByText(/left at this price/i)).toBeNull();
  });

  it.each(["web3", "web2", "signedOut"] as const)("a resale leads to its page, where it is bought: no cart button (%s)", async (session) => {
    card(item({ listingType: "secondary", tokenId: "7", manaWei: "4020000000000000000" }), session);
    await settle();
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expect(screen.queryByTestId("card-add-round")).toBeNull();
    expectViewLinks();
  });

  it("a resale never shows the sale: no badge over its Resale tag and no struck price", async () => {
    card(item({ ...sale, listingType: "secondary", tokenId: "7", manaWei: "4020000000000000000" }), "web3");
    await settle();
    expect(screen.getByTestId("card-resale")).toBeTruthy();
    expect(screen.queryByTestId("card-sale-badge")).toBeNull();
    expect(screen.queryByTestId("card-price-was")).toBeNull();
  });

  it("the cart button takes the chips row's place on a card that has something to buy, VIEW on one that has not", async () => {
    const { unmount } = card(item());
    await settle();
    expect(screen.getByTestId("card-cart")).toBeTruthy();
    expect(screen.queryByTestId("card-view")).toBeNull();
    expect(screen.getByTestId("card-price").closest("[data-chips]")).not.toBeNull();
    unmount();
    card(item({ available: 0 }));
    await settle();
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expect(screen.queryByTestId("card-add-round")).toBeNull();
    expectViewLinks();
    expect(screen.getByTestId("card-nfs").closest("[data-chips]")).not.toBeNull();
  });

  it("says NOT FOR SALE for a mint with no copies left, as upstream's browse card", async () => {
    card(item({ available: 0 }));
    await settle();
    expect(screen.getByTestId("card-nfs")).toHaveTextContent("Not for Sale");
    expect(screen.queryByTestId("card-sold-out")).toBeNull();
    // The design's NOT FOR SALE label, drawn by the shared price as every card's (My Items' too).
    expect(screen.getByTestId("card-nfs")).toHaveClass("shop-price");
    expect(screen.getByTestId("card-nfs")).toHaveAttribute("data-kind", "not-for-sale");
    expect(screen.getByTestId("card-nfs").closest("[data-rarity]")).not.toBeNull();
  });

  it("a view card, as a creator's unlisted item, says NOT FOR SALE and shows VIEW too, as upstream's", async () => {
    card(item({ available: 0 }), "signedOut", { mode: "view" });
    await settle();
    expect(screen.getByTestId("card-nfs")).toHaveTextContent("Not for Sale");
    expect(screen.queryByTestId("card-sold-out")).toBeNull();
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expectViewLinks();
  });

  it("a store mint is for sale by its stock, not by a trade: none counted shows VIEW, some shows Add to cart", async () => {
    // A store row carries no trade id; its price row still prices it, so only the store rule keeps it off sale.
    const unknownStock = item({ acquisition: "store", available: undefined });
    delete unknownStock.tradeId;
    const { unmount } = card(unknownStock);
    await settle();
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expectViewLinks();
    unmount();
    const inStock = item({ acquisition: "store", available: 5 });
    delete inStock.tradeId;
    card(inStock);
    await settle();
    expect(screen.getByTestId("card-cart")).toBeTruthy();
    expect(screen.queryByTestId("card-view")).toBeNull();
  });

  it("a priced item with no listing to buy keeps its price and shows VIEW, never an Add to cart it could not honour", async () => {
    const unlisted = item({ priceCredits: 14, available: 5 });
    delete unlisted.tradeId;
    card(unlisted);
    await settle();
    expect(screen.getByTestId("card-price")).toHaveTextContent("14");
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expect(screen.queryByTestId("card-add-round")).toBeNull();
    expectViewLinks();
  });

  it("an item on Ethereum shows VIEW: nothing sells it new there, so the cart never takes it", async () => {
    card(item({ available: 5, chainId: 1, network: "ETHEREUM", priceCredits: 0, manaWei: "12000000000000000000" }), "web3");
    await settle();
    // Nor a price, which its page doesn't offer either.
    const article = screen.getByTestId("card-link").closest("article") ?? document.body;
    expect(article).toHaveTextContent(/not for sale/i);
    expect(article).not.toHaveTextContent("12");
    expect(screen.queryByTestId("card-cart")).toBeNull();
    expect(screen.queryByTestId("card-add-round")).toBeNull();
    expectViewLinks();
  });

  it("Add to cart puts the item in the cart and opens the drawer over the page, as upstream's card", async () => {
    shopCart.clear();
    shopCartDrawer.close();
    card(item({ available: 5 }));
    await settle();
    fireEvent.click(screen.getByTestId("card-cart"));
    expect(shopCart.getSnapshot().lines).toHaveLength(1);
    expect(shopCart.getSnapshot().lines[0]!.available).toBe(5);
    expect(shopCartDrawer.getSnapshot()).toEqual({ open: true, justAdded: 1 });
    expect(window.location.pathname).not.toBe("/shop/cart");
    shopCart.clear();
    shopCartDrawer.close();
  });

  it("keeps the thumbnail decorative: the link and the title already name the item", async () => {
    card(item());
    await settle();
    expect(screen.getByTestId("card-media").querySelector("img")?.getAttribute("alt")).toBe("");
  });
});

describe("the card's links", () => {
  it("preload the detail page's code once one is in view, a view card's included", async () => {
    const seen: { callback: IntersectionObserverCallback; el: Element }[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(readonly callback: IntersectionObserverCallback) {}
        observe(el: Element) {
          seen.push({ callback: this.callback, el });
        }
        disconnect() {}
      },
    );
    for (const asset of [item(), item({ available: 0 })]) {
      seen.length = 0;
      const Stub = createRoutesStub([
        {
          path: "/shop/items",
          Component: () => (
            <ShopWalletProvider host={fixtureHost("signedOut")} cart={shopCart}>
              <AssetCard item={asset} />
            </ShopWalletProvider>
          ),
        },
        { path: "/shop/item/:contractAddress/:itemId", Component: () => null },
      ]);
      const { unmount } = render(<Stub initialEntries={["/shop/items"]} />);
      await settle();
      expect(document.querySelector('link[rel="modulepreload"]')).toBeNull();
      const link = screen.getByTestId(asset.available === 0 ? "card-view" : "card-link");
      const watched = seen.find((s) => s.el === link);
      expect(watched).toBeDefined();
      act(() => watched!.callback([{ isIntersecting: true, target: link } as unknown as IntersectionObserverEntry], {} as IntersectionObserver));
      await waitFor(() => expect(document.querySelector('link[rel="modulepreload"]')).not.toBeNull());
      unmount();
    }
  });
});
