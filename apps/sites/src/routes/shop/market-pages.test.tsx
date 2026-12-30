// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, type Hex } from "viem";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { invalidateShopQueries } from "@shop/discovery/queryCache";

import salesEmptyArt from "@/features/shop/components/empty-art/sales-empty.svg?url";
import { sameAddress } from "@shop/model/address";
import { CHAIN } from "@shop/model/chain";
import { formatMana } from "@shop/model/money";
import { formatDate } from "@/features/shop/market/components/kit";
import { dateInputMs } from "@/features/shop/market/pages/tokenActionUi";
import { bidPrice } from "@/features/shop/market/purchase/bids";
import { offerKey, reserveOfferAccept, reserveOfferCancel, resetCancelledOffersForTests, tokenKey } from "@/features/shop/market/store/cancelledOffers";
import { BOOK, RATE } from "@shop/payment/fixtures";
import { manaRateQueryOptions } from "@dcl/one-ui/apps/shop/checkout/lib/mana-rate";
import { resetArchivedBidsForTests } from "@/features/shop/market/store/archivedBids";
import { FIXTURE_NOW, LEGACY_BID_ROW, MADE_BIDS, MANA, nftRow, OWNED_NAMES, OWNED_WEARABLES, RECEIVED_BIDS } from "@/features/shop/market/fixtures";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import type { Bid } from "@shop/market/lib/api";
import { PENDING, STALL, fakeChain, fakeWallet, legacyBidStub, openListings, type FakeRoute } from "@/features/shop/market/testing";
import { WalletSignInEndedError } from "@/data/lib/auth/wallet";
import { patchManageCaches } from "@/features/shop/seller/lib/manage-cache";
import { mountShop, testIdentity } from "./market-test-harness";
import { payTheFee } from "../../features/shop/market/components/payFee.testing";
import { resetUnconfirmedApprovalsForTests } from "@/features/shop/market/lib/mana";
import { createBidTrade, resetPendingPermissionsForTests } from "@/features/shop/market/lib/trades";
import { resetShopQueries } from "@shop/discovery/queryCache";
import { reviewAttempt } from "@shop/model/review";
import { createFakeLocks } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { primeRemoteFlags, REMOTE_FLAG } from "@dcl/one-ui/apps/shop/remote-flags";
import { failureProperties, reportShopFailure } from "@/features/shop/market/lib/failureReport";

vi.mock("@/features/shop/market/lib/failureReport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/shop/market/lib/failureReport")>()),
  reportShopFailure: vi.fn(async () => {}),
}));

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const MANA_POLYGON = manaToken(CHAIN.POLYGON).address;
let restoreChain: (() => void) | null = null;
const originalFetch = globalThis.fetch;
let relayed: Hex[] = [];

// An offer goes out under a Web Lock, which jsdom has none of.
// A permission kept in page memory by one test is not the next one's.
beforeEach(() => {
  resetPendingPermissionsForTests();
  resetUnconfirmedApprovalsForTests();
  resetApprovalQueueForTests();
});
beforeEach(() => void Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true }));
afterEach(() => void Reflect.deleteProperty(navigator, "locks"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: FIXTURE_NOW, shouldAdvanceTime: true });
  localStorage.clear();
  resetArchivedBidsForTests();
  // What a page sent for offers lasts as long as the page: each test is a page of its own.
  resetCancelledOffersForTests();
  resetShopQueries();
  relayed = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/transactions")) {
      relayed.push((JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params[1]);
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }));
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  }) as typeof fetch;
});

afterEach(() => {
  // A timer still waiting under a fake clock would never fire: the one that sends the next batch of names is shared, and
  // no later test would get a name.
  cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  restoreChain?.();
  restoreChain = null;
  globalThis.fetch = originalFetch;
});

function chain(overrides: { legacy?: Bid; approved?: boolean | typeof STALL; balance?: bigint | (() => bigint | typeof STALL); allowance?: bigint | (() => bigint); pending?: boolean | (() => boolean) } = {}) {
  restoreChain = fakeChain({
    ...(overrides.pending ? { pending: { has: typeof overrides.pending === "function" ? overrides.pending : () => true } as unknown as Set<string> } : {}),
    contracts: {
      ...legacyBidStub(overrides.legacy ?? LEGACY_BID_ROW),
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" || fn === "globalMinters" ? (overrides.approved ?? true) : 0n) },
      [MANA_POLYGON]: {
        abi: [...ERC20_ABI, ...COLLECTION_V2_ABI.filter((f) => f.name === "getNonce")],
        // Who made the offers can pay them; the rest is the signed-in account's.
        answer: (fn, [owner]) => (fn !== "getNonce" && [BOOK.reseller, BOOK.creator].some((bidder) => sameAddress(bidder, String(owner))) ? 10n ** 24n : fn === "balanceOf" ? (typeof overrides.balance === "function" ? overrides.balance() : (overrides.balance ?? 10n ** 20n)) : fn === "allowance" ? (typeof overrides.allowance === "function" ? overrides.allowance() : (overrides.allowance ?? 0n)) : 0n),
      },
    },
  });
}

/** What the newest relayed approval allows, as the chain reads it once it is in. */
const granted = (): bigint => {
  const last = relayed.at(-1);
  if (!last) return 0n;
  const call = decodeFunctionData({ abi: ERC20_ABI, data: decodeFunctionData({ abi: COLLECTION_V2_ABI, data: last }).args![1] as Hex });
  return call.functionName === "approve" ? call.args[1] : 0n;
};

const nfts = (rows = OWNED_WEARABLES): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/nfts$/,
  reply: ({ url }) => {
    const tokenId = url.searchParams.get("tokenId");
    const cat = url.searchParams.get("category");
    const all = [...rows, ...OWNED_NAMES];
    const data = tokenId ? all.filter((r) => r.nft.tokenId === tokenId) : all.filter((r) => !cat || r.nft.category === cat);
    return { body: { data, total: data.length } };
  },
});
/** Tokens as a list of bids reads them, by id. */
const tokensById = (rows: ReturnType<typeof nftRow>[]): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/nfts$/,
  reply: ({ url }) => {
    const data = rows.filter((r) => url.searchParams.getAll("id").includes(`${r.nft.contractAddress.toLowerCase()}-${r.nft.tokenId}`));
    return { body: { data, total: data.length } };
  },
});
/** The profiles read answers with these names, for one test. */
function profilesNamed(names: Record<string, string>) {
  const before = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).includes("/profiles")) return before(url, init);
    const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
    return new Response(JSON.stringify(ids.filter((id) => names[id]).map((id) => ({ avatars: [{ ethAddress: id, userId: id, name: names[id], hasClaimedName: true, avatar: {} }] }))));
  }) as typeof fetch;
  onTestFinished(() => {
    globalThis.fetch = before;
    localStorage.clear();
    invalidateShopQueries();
  });
}

const SEND = "Send offer";
/** One token as the API reads it: an owner's own lookup finds it only for that owner. */
const tokenOf = (row: ReturnType<typeof nftRow>): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/nfts$/,
  reply: ({ url }) => {
    const owner = url.searchParams.get("owner");
    const data = owner && owner !== row.nft.owner.toLowerCase() ? [] : [row];
    return { body: { data, total: data.length } };
  },
});
const importable = (creations = 0): FakeRoute => ({
  method: "GET",
  path: /^\/v3\/catalog\/importable$/,
  reply: () => ({ body: { data: Array.from({ length: creations }, (_, i) => ({ oldTradeId: `o${i}`, listingType: "primary", contractAddress: BOOK.collection, itemId: String(i), tokenId: null, name: "x", thumbnail: "", rarity: "rare", category: "wearable", wearableCategory: null, manaWei: MANA(1), available: 1, network: "MATIC", chainId: 137 })) } }),
});
const quotes: FakeRoute = { method: "POST", path: /^\/v1\/credit-quotes$/, reply: () => ({ body: { items: [], amounts: ["10"] } }) };

describe("My items", () => {
  it("a link to LAND waits while the Marketplace has not answered, rather than mounting the wearables", async () => {
    primeRemoteFlags(null);
    const real = globalThis.fetch;
    // A flag request that does not answer, and ends when its caller aborts it.
    const held = (init?: RequestInit) => new Promise<Response>((_, fail) => init?.signal?.addEventListener("abort", () => fail(init.signal?.reason)));
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => (/\/dapps\.json$|\/internal\/feature-flags\b/.test(String(input)) ? held(init) : real(input, init))));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts(), importable(0)], marketplace: null });
    // The page's frame with the grid's skeleton cards, announced as loading, never a spinner.
    const loading = await screen.findByRole("status", { name: "Loading your items…" });
    expect(within(loading).getAllByTestId("skeleton-card").length).toBeGreaterThan(0);
    expect(screen.getByTestId("my-items-browse")).toBeInTheDocument();
    expect(m.shop.requests.some((r) => r.url.pathname.endsWith("/v1/nfts"))).toBe(false);
  });

  it("signed out: the sign-in gate, no request for anyone's items", async () => {
    const m = mountShop({ path: "/shop/my-items", who: "signedOut", routes: [nfts()] });
    expect(await screen.findByTestId("shop-signin-gate")).toBeInTheDocument();
    expect(m.shop.requests).toHaveLength(0);
  });

  it("lists owned wearables with their MANA listing price, never a credit price, and VIEW to the token's page", async () => {
    const m = mountShop({ path: "/shop/my-items", who: "web3", routes: [nfts(), importable(0)] });
    const tiles = await screen.findAllByTestId("shop-asset-tile");
    expect(tiles).toHaveLength(3);
    const listed = within(tiles[0]!);
    expect(listed.getByTestId("shop-asset-price")).toHaveTextContent("12.5");
    expect(listed.getByTestId("shop-asset-price")).toHaveTextContent("MANA");
    expect(document.body.textContent).not.toMatch(/credit/i);
    // The card is the catalogue's: VIEW on hover opens the token's page, which holds Sell, Transfer and the rest.
    expect(listed.getByTestId("card-view")).toHaveAttribute("href", `/shop/token/${BOOK.collection}/105312`);
    expect(listed.queryByRole("link", { name: "Update price" })).toBeNull();
    expect(listed.queryByRole("link", { name: "Remove from sale" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "On Sale" }));
    await waitFor(() => expect(m.shop.requests.some((r) => r.url.searchParams.get("isOnSale") === "true")).toBe(true));
  });

  it("LAND and Bids are anyone's sections (a bidder always reaches its own bids); none with the rollout off", async () => {
    const web2 = mountShop({ path: "/shop/my-items?section=land", who: "web2", routes: [nfts(), importable(0)] });
    expect(await screen.findByRole("button", { name: "Lands" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Bids" })).toBeInTheDocument();
    web2.unmount();
    const off = mountShop({ path: "/shop/my-items?section=land", who: "web3", marketplace: false, routes: [nfts(), importable(0)] });
    await screen.findAllByTestId("shop-asset-tile");
    expect(screen.queryByRole("button", { name: "Lands" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bids" })).toBeNull();
    off.unmount();
    mountShop({ path: "/shop/my-items", who: "web3", marketplace: false, routes: [nfts(), importable(0)] });
    expect(within((await screen.findAllByTestId("shop-asset-tile"))[0]!).queryByRole("link", { name: "Transfer" })).toBeNull();
  });

  it("the old Marketplace section names land on their Shop section; empty, error and outage each explain themselves", async () => {
    const m = mountShop({ path: "/shop/my-items?section=ens", who: "web3", routes: [nfts([]), importable(0)] });
    // The section nav is the Collectibles category nav, as upstream's: NAMEs is pressed.
    expect(await screen.findByRole("button", { name: "NAMEs" })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findAllByTestId("shop-asset-tile")).toHaveLength(1);
    m.unmount();
    const emotes = mountShop({ path: "/shop/my-items?section=emotes", who: "web3", routes: [nfts([]), importable(0)] });
    const empty = await screen.findByTestId("owned-empty");
    expect(within(empty).getByRole("heading", { level: 2, name: "Nothing here... yet!" })).toBeVisible();
    const explore = within(empty).getByRole("link", { name: "Explore Shop" });
    expect(explore).toHaveAttribute("href", "/shop/items");
    expect(screen.getByTestId("browse-count")).toHaveTextContent("0 Items");
    fireEvent.click(explore);
    await waitFor(() => expect(emotes.router.state.location.pathname).toBe("/shop/items"));
  });

  it("Wearables open to their sub-categories, as upstream's My Assets: one narrows the owned list and shows as a chip", async () => {
    const m = mountShop({ path: "/shop/my-items", who: "web3", routes: [nfts(), importable(0)] });
    await screen.findAllByTestId("shop-asset-tile");
    // The design's shop-filters: a section titled My Items, always open, holds the categories. My Store's way in is the
    // Shop's tab.
    const sidebar = within(screen.getByTestId("my-items-sidebar"));
    expect(sidebar.getByText("My Items")).toBeInTheDocument();
    expect(sidebar.queryByRole("button", { name: /^(My )?Items$/ })).toBeNull();
    expect(within(screen.getByTestId("my-items-sidebar")).queryByRole("link", { name: /my store/i })).toBeNull();
    const last = () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).at(-1)!.url.searchParams;
    // A group is its flag, as the catalog's: never a list of categories the server would narrow to the first.
    fireEvent.click(await screen.findByRole("button", { name: "Head" }));
    await waitFor(() => expect(last().get("isWearableHead")).toBe("true"));
    expect(last().getAll("wearableCategory")).toEqual([]);
    expect(within(screen.getByTestId("filter-chips")).getByRole("button", { name: /Head/ })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Accessories" }));
    await waitFor(() => expect(last().get("isWearableAccessory")).toBe("true"));
    expect(last().get("isWearableHead")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Upper Body" }));
    await waitFor(() => expect(last().getAll("wearableCategory")).toEqual(["upper_body"]));
    // The chip clears it, and so does Clear all.
    fireEvent.click(within(screen.getByTestId("filter-chips")).getByRole("button", { name: /Upper Body/ }));
    await waitFor(() => expect(last().getAll("wearableCategory")).toEqual([]));
    fireEvent.click(await screen.findByRole("button", { name: "Head" }));
    await waitFor(() => expect(last().get("isWearableHead")).toBe("true"));
    fireEvent.click(within(screen.getByTestId("filter-chips").parentElement!).getByRole("button", { name: /Clear all/i }));
    await waitFor(() => expect(last().get("isWearableHead")).toBeNull());
    // Wearables pressed closes its group, as the Shop's on decentraland.org: the list stays narrowed, and pressed again
    // it opens with the same row picked.
    fireEvent.click(await screen.findByRole("button", { name: "Upper Body" }));
    await waitFor(() => expect(last().getAll("wearableCategory")).toEqual(["upper_body"]));
    const wearables = screen.getByRole("button", { name: "Wearables" });
    const asked = m.shop.requests.length;
    fireEvent.click(wearables);
    expect(wearables).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(wearables);
    expect(wearables).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Upper Body" })).toHaveAttribute("aria-pressed", "true");
    expect(m.shop.requests.length).toBe(asked);
  });

  it("a sub-category stays with its section: a section change from outside the sidebar drops it, and Back finds the section as it was", async () => {
    const m = mountShop({ path: "/shop/my-items?section=emotes", who: "web3", routes: [nfts(), importable(0)] });
    const last = () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).at(-1)!.url.searchParams;
    fireEvent.click(await screen.findByRole("button", { name: "Dance" }));
    await waitFor(() => expect(last().getAll("emoteCategory")).toEqual(["dance"]));
    // The header's My Assets tab: /shop/my-items with no section, i.e. Wearables.
    await act(async () => void (await m.router.navigate("/shop/my-items")));
    await waitFor(() => expect(last().get("category")).toBe("wearable"));
    expect(last().getAll("wearableCategory")).toEqual([]);
    expect(last().get("emoteCategory")).toBeNull();
    expect(screen.queryByTestId("filter-chips")).toBeNull();
    await act(async () => void (await m.router.navigate(-1)));
    await waitFor(() => expect(last().get("category")).toBe("emote"));
    expect(last().getAll("emoteCategory")).toEqual(["dance"]);
    expect(within(screen.getByTestId("filter-chips")).getByRole("button", { name: /Dance/ })).toBeInTheDocument();
  });

  it("from LAND, Wearables opens its group and a sub-category narrows the wearables", async () => {
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts(), importable(0)] });
    expect(await screen.findByRole("button", { name: "Lands" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(await screen.findByRole("button", { name: "Wearables" }));
    fireEvent.click(await screen.findByRole("button", { name: "Head" }));
    await waitFor(() => expect(m.shop.requests.some((r) => r.url.searchParams.get("category") === "wearable" && r.url.searchParams.get("isWearableHead") === "true")).toBe(true));
  });

  it("the toolbar's Clear all clears the chips and keeps the search; Not for sale is asked of the server", async () => {
    const m = mountShop({ path: "/shop/my-items", who: "web3", routes: [nfts(), importable(0)] });
    const last = () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).at(-1)!.url.searchParams;
    await screen.findAllByTestId("shop-asset-tile");
    fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
    await waitFor(() => expect(last().get("isOnSale")).toBe("false"));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search your items" }), { target: { value: "hat" } });
    await waitFor(() => expect(last().get("search")).toBe("hat"));
    fireEvent.click(within(screen.getByTestId("filter-chips").parentElement!).getByRole("button", { name: /Clear all/i }));
    await waitFor(() => expect(last().get("isOnSale")).toBeNull());
    expect(last().get("search")).toBe("hat");
    expect(screen.getByRole("searchbox", { name: "Search your items" })).toHaveValue("hat");
  });

  describe("by pages, as the catalogue", () => {
    /** The account's `count` wearables and emotes, those left after a filter counted apart. */
    type State = { count: number; down?: boolean; held?: Promise<void>; gone?: string[] };
    const many = (state: State): FakeRoute => ({
      method: "GET",
      path: /^\/v1\/nfts$/,
      reply: async ({ url }) => {
        await state.held;
        if (state.down) return { status: 500, body: { ok: false, message: "boom" } };
        const [skip, category] = [Number(url.searchParams.get("skip")), url.searchParams.get("category") as "wearable" | "emote"];
        const ids = Array.from({ length: state.count }, (_, i) => `${i}`).filter((id) => !state.gone?.includes(id));
        return { body: { data: ids.slice(skip, skip + 48).map((tokenId) => nftRow({ tokenId, name: `${category} ${tokenId}`, category })), total: ids.length } };
      },
    });
    const pager = () => within(screen.getByRole("navigation", { name: /^(Wearables|Emotes) pages$/ }));
    const open = (path: string, state: State) => {
      const m = mountShop({ path, who: "web3", routes: [many(state), importable(0)] });
      const asked = () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).map((r) => r.url.searchParams);
      const account = () => m.client.getQueryCache().find({ queryKey: ["my-assets"], exact: false })!.queryKey[1] as string;
      return { ...m, asked, account, skips: () => asked().map((query) => query.get("skip")), address: () => m.router.state.location.search };
    };

    /** Presses Try again and waits for the page to say that it is being read, with no error; what it returns lets the answer in. */
    const readAgain = async (state: State) => {
      let answer = () => {};
      state.held = new Promise((resolve) => (answer = resolve));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByRole("status", { name: "Loading your wearables…" });
      expect(screen.queryByText("We couldn't load your wearables.")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      return answer;
    };

    it("opens the page picked, on its own and in the address; Back opens the one before at once", async () => {
      const m = open("/shop/my-items", { count: 110 });
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(48);
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
      expect(m.address()).toBe("");
      const toTop = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      fireEvent.click(pager().getByRole("button", { name: "3" }));
      // The page's own number of cards while it is read, under the count and the numbers of the whole list.
      expect(await screen.findByRole("status", { name: "Loading your wearables…" })).toBeInTheDocument();
      expect(within(screen.getByTestId("grid-loading")).getAllByTestId("skeleton-card")).toHaveLength(14);
      expect(screen.getByTestId("browse-count")).toHaveTextContent("110");
      expect(await screen.findByText("wearable 96")).toBeInTheDocument();
      expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(14);
      expect(screen.queryByText("wearable 0")).toBeNull();
      expect(toTop).toHaveBeenCalledOnce();
      expect(pager().getByRole("button", { name: "3" })).toHaveAttribute("aria-current", "page");
      expect([m.address(), m.skips()]).toEqual(["?page=3", ["0", "96"]]);
      await act(async () => void (await m.router.navigate(-1)));
      expect(screen.getByText("wearable 0")).toBeInTheDocument();
      expect(screen.queryByText("wearable 96")).toBeNull();
      expect(m.address()).toBe("");
    });

    it("has no numbers for a single page", async () => {
      open("/shop/my-items", { count: 48 });
      await screen.findByText("wearable 0");
      expect(screen.queryByRole("navigation", { name: "Wearables pages" })).toBeNull();
    });

    it("finds the list as it was, filters and page, when it is opened again from its address", async () => {
      const m = open("/shop/my-items?section=wearables&status=not_for_sale&rarities=epic,rare&subCategory=Head&search=hat&sort=cheapest&page=2", { count: 60 });
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      const query = m.asked()[0]!;
      expect([query.get("isOnSale"), query.getAll("itemRarity"), query.get("isWearableHead"), query.get("search"), query.get("sortBy"), query.get("skip")]).toEqual(["false", ["epic", "rare"], "true", "hat", "cheapest", "48"]);
      expect(screen.getByRole("searchbox", { name: "Search your items" })).toHaveValue("hat");
      expect(screen.getByRole("radio", { name: "Not for Sale" })).toBeChecked();
      expect(m.skips()).toEqual(["48"]);
    });

    it("leaves out of the address' filters what the section doesn't have", async () => {
      const m = open("/shop/my-items?section=emotes&status=constructor&rarities=epic,shiny&subCategory=Head&sort=oldest&page=0", { count: 3 });
      expect(await screen.findByText("emote 0")).toBeInTheDocument();
      const query = m.asked()[0]!;
      expect([query.get("isOnSale"), query.getAll("itemRarity"), query.get("isWearableHead"), query.get("sortBy"), query.get("skip")]).toEqual([null, ["epic"], null, "newest", "0"]);
      expect(within(screen.getByTestId("filter-chips")).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Remove Epic filter", "Clear all"]);
    });

    it("filters NAMEs by no rarity, which they don't have", async () => {
      const m = open("/shop/my-items?section=names&rarities=epic", { count: 1 });
      await waitFor(() => expect(m.asked()[0]?.get("category")).toBe("ens"));
      expect(m.asked()[0]!.getAll("itemRarity")).toEqual([]);
    });

    it("starts a list filtered otherwise, or another section, from its first page", async () => {
      const m = open("/shop/my-items?page=2", { count: 60 });
      await screen.findByText("wearable 48");
      fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      expect(m.address()).toBe("?status=not_for_sale");
      fireEvent.click(pager().getByRole("button", { name: "2" }));
      await screen.findByText("wearable 48");
      fireEvent.change(screen.getByRole("searchbox", { name: "Search your items" }), { target: { value: "hat" } });
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      expect(m.address()).toBe("?status=not_for_sale&search=hat");
      fireEvent.click(pager().getByRole("button", { name: "2" }));
      await screen.findByText("wearable 48");
      fireEvent.click(screen.getByRole("button", { name: "Emotes" }));
      expect(await screen.findByText("emote 0")).toBeInTheDocument();
      expect(m.address()).toBe("?section=emotes");
      expect([m.asked().at(-1)!.get("isOnSale"), m.asked().at(-1)!.get("search")]).toEqual([null, null]);
    });

    it("says nothing of a list filtered otherwise until it is read, whatever the one before had", async () => {
      const state: State = { count: 60 };
      open("/shop/my-items", state);
      await screen.findByText("wearable 0");
      let answer = () => {};
      state.held = new Promise((resolve) => (answer = resolve));
      fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
      expect(await screen.findByRole("status", { name: "Loading your wearables…" })).toBeInTheDocument();
      expect(screen.getByTestId("browse-count-skeleton")).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Wearables pages" })).toBeNull();
      state.count = 3;
      answer();
      expect(await screen.findByText("wearable 2")).toBeInTheDocument();
      expect(screen.getByTestId("browse-count")).toHaveTextContent("3");
    });

    it("opens the last page there is once the one it was on empties", async () => {
      const state = { count: 49 };
      const m = open("/shop/my-items?page=2", state);
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      state.count = 48;
      await act(() => m.client.invalidateQueries({ queryKey: ["my-assets"] }));
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      // In its place: Back doesn't lead to a page that is no more.
      expect([m.address(), m.router.state.historyAction]).toEqual(["", "REPLACE"]);
      expect(screen.queryByText("Nothing here... yet!")).toBeNull();
    });

    it("reads a page before it says that it is no more, however recent the count it had", async () => {
      const state: State = { count: 48 };
      const m = open("/shop/my-items?page=2", state);
      m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      expect(m.address()).toBe("");
      // One more item, which page 1 alone knows of: page 2 was read a moment ago.
      state.count = 49;
      await act(() => m.client.refetchQueries({ queryKey: ["my-assets"], type: "active" }));
      let answer = () => {};
      state.held = new Promise((resolve) => (answer = resolve));
      fireEvent.click(await screen.findByRole("button", { name: "2" }));
      const loading = await screen.findByRole("status", { name: "Loading your wearables…" });
      expect(within(loading).getAllByTestId("skeleton-card").length).toBeGreaterThan(0);
      expect([m.address(), m.skips().at(-1)]).toEqual(["?page=2", "48"]);
      expect(pager().getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
      answer();
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      expect(m.address()).toBe("?page=2");
    });

    it("says that a page couldn't be read when only an earlier count says that it is no more", async () => {
      const state: State = { count: 48 };
      const m = open("/shop/my-items?page=2", state);
      await screen.findByText("wearable 0");
      state.count = 49;
      await act(() => m.client.invalidateQueries({ queryKey: ["my-assets"] }));
      const second = await screen.findByRole("button", { name: "2" });
      state.down = true;
      fireEvent.click(second);
      expect(await screen.findByText("We couldn't load your wearables.", undefined, { timeout: 10_000 })).toBeInTheDocument();
      expect(m.address()).toBe("?page=2");
      state.down = false;
      const answer = await readAgain(state);
      answer();
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
    });

    it.each([
      ["the first card once it is read", false],
      ["Try again when it fails again", true],
    ])("takes the keyboard from Try again to %s", async (_, again) => {
      const state: State = { count: 3, down: true };
      open("/shop/my-items", state);
      const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 });
      retry.focus();
      state.down = again;
      let answer = () => {};
      state.held = new Promise((resolve) => (answer = resolve));
      fireEvent.click(retry, { detail: 0 });
      await screen.findByRole("status", { name: "Loading your wearables…" });
      expect(document.body).toHaveFocus();
      answer();
      if (again) expect(await screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 })).toHaveFocus();
      else expect(within((await screen.findAllByTestId("shop-asset-tile"))[0]!).getAllByRole("link")[0]).toHaveFocus();
    });

    it("takes the keyboard from Try again to the page before it, when the one read turns out to be no more", async () => {
      const state: State = { count: 48, down: true };
      const m = open("/shop/my-items?page=2", state);
      const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 });
      retry.focus();
      state.down = false;
      fireEvent.click(retry, { detail: 0 });
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      expect(m.address()).toBe("");
      expect(within(screen.getAllByTestId("shop-asset-tile")[0]!).getAllByRole("link")[0]).toHaveFocus();
    });

    it("moves no focus after a press of a card, which no read failed before", async () => {
      const state: State = { count: 3 };
      const m = open("/shop/my-items", state);
      await screen.findByText("wearable 0");
      const card = within(screen.getAllByTestId("shop-asset-tile")[1]!).getAllByRole("link")[0]!;
      card.addEventListener("click", (event) => event.preventDefault());
      fireEvent.click(card, { detail: 0 });
      let answer = () => {};
      state.held = new Promise((resolve) => (answer = resolve));
      act(() => void m.client.invalidateQueries({ queryKey: ["my-assets"] }));
      await waitFor(() => expect(m.skips()).toHaveLength(2));
      state.gone = ["2"];
      answer();
      await waitFor(() => expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(2));
      expect(document.body).toHaveFocus();
    });

    it("moves no focus after a mouse's press of Try again, nor once it is elsewhere", async () => {
      const state: State = { count: 3, down: true };
      open("/shop/my-items", state);
      const retry = () => screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 });
      let answer = () => {};
      const press = async (detail: number) => {
        const button = await retry();
        state.held = new Promise((resolve) => (answer = resolve));
        fireEvent.click(button, { detail });
        await screen.findByRole("status", { name: "Loading your wearables…" });
      };
      await press(1);
      answer();
      expect(await retry()).not.toHaveFocus();
      (await retry()).focus();
      await press(0);
      state.down = false;
      const box = screen.getByRole("searchbox", { name: "Search your items" });
      box.focus();
      answer();
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      expect(box).toHaveFocus();
    });

    it("reads one list for the rarities the address repeats or lists in another order, each with one chip", async () => {
      const m = open("/shop/my-items?rarities=rare,epic,epic", { count: 3 });
      await screen.findByText("wearable 0");
      expect(screen.getAllByRole("button", { name: /Remove .*(Epic|Rare)/ })).toHaveLength(2);
      await act(async () => void (await m.router.navigate("/shop/my-items?rarities=epic,rare")));
      await screen.findByText("wearable 0");
      expect(m.skips()).toEqual(["0"]);
    });

    it("keeps the space typed after a word that was searched meanwhile", async () => {
      const m = open("/shop/my-items", { count: 3 });
      await screen.findByText("wearable 0");
      const box = screen.getByRole("searchbox", { name: "Search your items" });
      fireEvent.change(box, { target: { value: "red " } });
      await waitFor(() => expect(m.address()).toBe("?search=red"));
      expect(box).toHaveValue("red ");
      fireEvent.change(box, { target: { value: "red hat" } });
      await waitFor(() => expect(m.address()).toBe("?search=red+hat"));
      // Another search, from the address, takes its place.
      await act(async () => void (await m.router.navigate("/shop/my-items?search=blue")));
      expect(box).toHaveValue("blue");
    });

    it("says that a page couldn't be read, and still leads to the others", async () => {
      const state = { count: 60, down: false };
      open("/shop/my-items", state);
      await screen.findByText("wearable 0");
      state.down = true;
      fireEvent.click(pager().getByRole("button", { name: "2" }));
      expect(await screen.findByText("We couldn't load your wearables.", undefined, { timeout: 10_000 })).toBeInTheDocument();
      expect(screen.queryAllByTestId("shop-asset-tile")).toHaveLength(0);
      fireEvent.click(pager().getByRole("button", { name: "1" }));
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
      state.down = false;
      fireEvent.click(pager().getByRole("button", { name: "2" }));
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("reads a page again when a transfer from another one stops its first read", async () => {
      const state: State = { count: 110 };
      const m = open("/shop/my-items", state);
      await screen.findByText("wearable 0");
      state.held = new Promise(() => {});
      fireEvent.click(pager().getByRole("button", { name: "2" }));
      await waitFor(() => expect(m.skips()).toEqual(["0", "48"]));
      state.held = undefined;
      state.count = 109;
      act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, { kind: "gone" }));
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(48);
      expect([m.address(), m.skips()]).toEqual(["?page=2", ["0", "48", "48"]]);
    });

    it("stays on the page it was reading again when an item of another one is put on sale", async () => {
      const state: State = { count: 48 };
      const m = open("/shop/my-items?page=2", state);
      m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
      await screen.findByText("wearable 0");
      // One more item, which page 1 alone knows of. Page 2 is read again, which had none.
      state.count = 49;
      await act(() => m.client.refetchQueries({ queryKey: ["my-assets"], type: "active" }));
      state.held = new Promise(() => {});
      fireEvent.click(await screen.findByRole("button", { name: "2" }));
      await screen.findByRole("status", { name: "Loading your wearables…" });
      const asked = m.skips().length;
      state.held = undefined;
      act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, { kind: "listed", price: { kind: "mana", wei: 5n as never }, tradeId: "t1" }));
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      expect([m.address(), m.skips().slice(asked)]).toEqual(["?page=2", ["48"]]);
    });

    it.each([
      ["while the page is read again", true],
      ["with nothing being read", false],
    ])("fills the page an item leaves with the next one of the list: %s", async (_, reading) => {
      const state: State = { count: 49 };
      const m = open("/shop/my-items?status=not_for_sale", state);
      await screen.findByText("wearable 0");
      if (reading) {
        state.held = new Promise(() => {});
        act(() => void m.client.invalidateQueries({ queryKey: ["my-assets"] }));
        await waitFor(() => expect(m.skips()).toHaveLength(2));
      }
      const asked = m.skips().length;
      state.held = undefined;
      state.gone = ["0"];
      act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, { kind: "listed", price: { kind: "mana", wei: 5n as never }, tradeId: "t1" }));
      expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      expect(screen.queryByText("wearable 0")).toBeNull();
      expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(48);
      expect(screen.getByTestId("browse-count")).toHaveTextContent("48");
      // Read once, and not page by page.
      expect(m.skips().slice(asked)).toEqual(["0"]);
    });

    describe("when the page an item left can't be read again", () => {
      const listed = { kind: "listed", price: { kind: "mana", wei: 5n as never }, tradeId: "t1" } as const;
      const left = async (state: State) => {
        const m = open("/shop/my-items?status=not_for_sale", state);
        await screen.findByText("wearable 0");
        Object.assign(state, { down: true, gone: ["0"] });
        act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, listed));
        await screen.findByText("We couldn't load more of your wearables.", undefined, { timeout: 10_000 });
        return m;
      };

      it("says so under the items it still has, and reads the one that is missing", async () => {
        const state: State = { count: 49 };
        await left(state);
        expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(47);
        expect(screen.getByTestId("browse-count")).toHaveTextContent("48");
        // Every item left is of this page: without the notice, nothing would lead to the last one.
        expect(screen.queryByRole("navigation", { name: "Wearables pages" })).toBeNull();
        state.down = false;
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("wearable 48")).toBeInTheDocument();
        expect(screen.getAllByTestId("shop-asset-tile")).toHaveLength(48);
        expect(screen.queryByRole("alert")).toBeNull();
      });

      it.each([
        ["the last item once it is read", false],
        ["Try again when it fails again", true],
      ])("takes the keyboard from Try again to %s", async (_, again) => {
        const state: State = { count: 49 };
        await left(state);
        const retry = screen.getByRole("button", { name: "Try again" });
        retry.focus();
        state.down = again;
        let answer = () => {};
        state.held = new Promise((resolve) => (answer = resolve));
        fireEvent.click(retry, { detail: 0 });
        await waitFor(() => expect(retry).not.toBeInTheDocument());
        expect(document.body).toHaveFocus();
        answer();
        if (again) expect(await screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 })).toHaveFocus();
        else {
          await screen.findByText("wearable 48");
          expect(within(screen.getAllByTestId("shop-asset-tile").at(-1)!).getAllByRole("link").at(-1)).toHaveFocus();
        }
      });

      it("reads it once more when another of its items changes", async () => {
        const state: State = { count: 49 };
        const m = open("/shop/my-items", state);
        await screen.findByText("wearable 0");
        Object.assign(state, { down: true, gone: ["0"] });
        act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, { kind: "gone" }));
        await screen.findByText("We couldn't load more of your wearables.", undefined, { timeout: 10_000 });
        state.down = false;
        act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "1" }, listed));
        expect(await screen.findByText("wearable 48")).toBeInTheDocument();
      });

      it("says that the list couldn't be read, and not that it is empty, when it has none of its items left", async () => {
        const state: State = { count: 1 };
        const m = open("/shop/my-items?status=not_for_sale", state);
        await screen.findByText("wearable 0");
        const [list] = m.client.getQueryCache().findAll({ queryKey: ["my-assets"] });
        state.down = true;
        // Two more items, which only the count knows of.
        act(() => void m.client.setQueryData(list!.queryKey, (page: { items: unknown[] }) => ({ ...page, total: 3 })));
        act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, listed));
        expect(await screen.findByText("We couldn't load your wearables.", undefined, { timeout: 10_000 })).toBeInTheDocument();
        expect(screen.queryByText("Nothing matches these filters")).toBeNull();
        Object.assign(state, { count: 3, down: false, gone: ["0"] });
        const answer = await readAgain(state);
        expect(screen.queryByText("Nothing matches these filters")).toBeNull();
        answer();
        expect(await screen.findByText("wearable 2")).toBeInTheDocument();
      });
    });

    it("shows what the read that a change stops was bringing, on the page that has the item", async () => {
      const state: State = { count: 48 };
      const m = open("/shop/my-items", state);
      await screen.findByText("wearable 0");
      // One more item, which the page is about to know of.
      state.count = 49;
      state.held = new Promise(() => {});
      act(() => void m.client.invalidateQueries({ queryKey: ["my-assets"] }));
      await waitFor(() => expect(m.skips()).toHaveLength(2));
      state.held = undefined;
      act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, { kind: "listed", price: { kind: "mana", wei: 5n as never }, tradeId: "t1" }));
      expect(await screen.findByRole("button", { name: "2" })).toBeInTheDocument();
      expect(m.skips()).toEqual(["0", "0", "0"]);
    });

    it("says that On Sale couldn't be read, and not that nothing is, when it fails after the only item is listed", async () => {
      const state: State = { count: 0 };
      const m = open("/shop/my-items?status=on_sale", state);
      expect(await screen.findByText("Nothing matches these filters")).toBeInTheDocument();
      state.count = 1;
      fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
      await screen.findByText("wearable 0");
      await act(async () => void (await m.router.navigate("/shop/my-items?section=bids")));
      act(() => patchManageCaches(m.client, { address: m.account(), contractAddress: BOOK.collection, tokenId: "0" }, { kind: "listed", price: { kind: "mana", wei: 5n as never }, tradeId: "t1" }));
      state.down = true;
      await act(async () => void (await m.router.navigate("/shop/my-items?status=on_sale")));
      expect(await screen.findByText("We couldn't load your wearables.", undefined, { timeout: 10_000 })).toBeInTheDocument();
      expect(screen.queryByText("Nothing matches these filters")).toBeNull();
      // It left Not for Sale, whose page is as it was but for it.
      fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
      expect(await screen.findByText("Nothing matches these filters")).toBeInTheDocument();
      expect(screen.queryByText("wearable 0")).toBeNull();
      state.down = false;
      fireEvent.click(screen.getByRole("radio", { name: "On Sale" }));
      expect(await screen.findByText("wearable 0")).toBeInTheDocument();
    });

    it("keeps the page it shows when reading it again fails", async () => {
      const state = { count: 60, down: false };
      const m = open("/shop/my-items?page=2", state);
      await screen.findByText("wearable 48");
      state.down = true;
      await act(() => m.client.invalidateQueries({ queryKey: ["my-assets"] }));
      expect(m.client.getQueryCache().findAll({ queryKey: ["my-assets"] }).map((q) => q.state.status)).toEqual(["error"]);
      expect(screen.getByText("wearable 48")).toBeInTheDocument();
      expect(screen.getByTestId("browse-count")).toHaveTextContent("60");
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("on a phone, Wearables opened from LAND keeps the filters drawer open to choose a sub-category", async () => {
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts(), importable(0)] });
    fireEvent.click(await screen.findByTestId("open-filters"));
    expect(screen.getByTestId("browse-sidebar")).toHaveAttribute("data-open", "true");
    fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
    await waitFor(() => expect(m.router.state.location.search).toContain("section=wearables"));
    expect(screen.getByTestId("browse-sidebar")).toHaveAttribute("data-open", "true");
    fireEvent.click(screen.getByRole("button", { name: "Head" }));
    await waitFor(() => expect(m.shop.requests.some((r) => r.url.searchParams.get("isWearableHead") === "true")).toBe(true));
    // A section without sub-categories closes the drawer on the way.
    fireEvent.click(screen.getByRole("button", { name: "NAMEs" }));
    await waitFor(() => expect(m.router.state.location.search).toContain("section=names"));
    expect(screen.getByTestId("browse-sidebar")).not.toHaveAttribute("data-open");
  });

  it("NAMEs show as the NAMEs page's resale cards: the NAME's art and full name, its price or Not for Sale", async () => {
    const unlisted = nftRow({ tokenId: "43", name: "Pepin", category: "ens" });
    mountShop({ path: "/shop/my-items?section=names", who: "web3", routes: [nfts([unlisted]), importable(0)] });
    const listed = await screen.findByRole("link", { name: "Nacho.dcl.eth" });
    const cards = screen.getAllByTestId("shop-asset-tile");
    expect(cards).toHaveLength(2);
    const [onSale, notOnSale] = ["Nacho.dcl.eth", "Pepin.dcl.eth"].map((name) => cards.find((c) => c.textContent?.includes(name))!);
    for (const card of [onSale!, notOnSale!]) {
      expect(within(card).getByTestId("name-card-art")).toBeInTheDocument();
      expect(within(card).getByText("Decentraland Name")).toBeInTheDocument();
      expect(within(card).queryByText(/^ens$/i)).toBeNull();
    }
    expect(within(onSale!).getByTestId("shop-asset-price")).toHaveTextContent("500");
    expect(within(onSale!).queryByText("Not for Sale")).toBeNull();
    expect(within(notOnSale!).getByText("Not for Sale")).toBeInTheDocument();
    expect(listed.getAttribute("href")).toContain("/42");
  });

  it("an empty list says what is empty: nothing owned, nothing matching the filters, nothing on sale", async () => {
    const none: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [], total: 0 } }) };
    const m = mountShop({ path: "/shop/my-items?section=names", who: "web3", routes: [none, importable(0)] });
    expect(await screen.findByTestId("owned-empty")).toHaveTextContent("No NAMEs yet");
    // A status with no match is no match, not "no NAMEs".
    fireEvent.click(screen.getByRole("radio", { name: "On Sale" }));
    await waitFor(() => expect(screen.getByTestId("owned-empty")).toHaveTextContent("Nothing matches these filters"));
    expect(screen.getByTestId("owned-empty").querySelector("img")!.getAttribute("src")).toBe(salesEmptyArt);
    fireEvent.click(within(screen.getByTestId("owned-empty")).getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(screen.getByTestId("owned-empty")).toHaveTextContent("No NAMEs yet"));
    m.unmount();
    // A search with no match offers to clear it, never to explore the Shop.
    const w = mountShop({ path: "/shop/my-items", who: "web3", routes: [none, importable(0)] });
    expect(await screen.findByTestId("owned-empty")).toHaveTextContent("Nothing here... yet!");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search your items" }), { target: { value: "zzz" } });
    await waitFor(() => expect(screen.getByTestId("owned-empty")).toHaveTextContent("Nothing matches these filters"));
    expect(within(screen.getByTestId("owned-empty")).queryByRole("link", { name: "Explore Shop" })).toBeNull();
    fireEvent.click(within(screen.getByTestId("owned-empty")).getByRole("button", { name: "Clear all" }));
    // At once, not after the pause a typed search waits for.
    expect(w.router.state.location.search).toBe("");
    await waitFor(() => expect(screen.getByTestId("owned-empty")).toHaveTextContent("Nothing here... yet!"));
    expect(screen.getByRole("searchbox", { name: "Search your items" })).toHaveValue("");
    expect(w.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).at(-1)!.url.searchParams.get("search")).toBeNull();
  });

  it("an index that has not caught up is an outage with its reason, not an empty page", async () => {
    mountShop({
      path: "/shop/my-items",
      who: "web3",
      routes: [{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "no pass yet", source: "nft-indexer" } }) }, importable(0)],
    });
    expect(await screen.findByTestId("shop-outage")).toHaveTextContent("We can't load your wearables right now: our index is still catching up");
    expect(screen.queryByTestId("owned-empty")).toBeNull();
    // No count over an outage: "0 Items" would read as an empty backpack.
    expect(screen.getByTestId("browse-count")).not.toHaveTextContent("0 Items");
  });

  it("with the store dashboard off, creations stay reachable from My items (as upstream)", async () => {
    const { setShopCapabilities } = await import("@dcl/one-ui/apps/shop/capabilities");
    setShopCapabilities({ myStore: false });
    try {
      mountShop({ path: "/shop/my-items?section=creations", who: "web3", routes: [nfts(), importable(0)] });
      expect(await screen.findByRole("button", { name: "My Creations" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByRole("link", { name: "My store" })).toBeNull();
      expect(await screen.findByRole("group", { name: "Period" })).toBeInTheDocument();
    } finally {
      act(() => setShopCapabilities(null));
    }
  });

  it("nudges a creator with MANA-only creations toward the import tool", async () => {
    mountShop({ path: "/shop/my-items", who: "web3", routes: [nfts(), importable(2), quotes] });
    const nudge = await screen.findByTestId("shop-import-nudge");
    expect(nudge).toHaveTextContent("2 of your creations");
    expect(within(nudge).getByRole("link")).toHaveAttribute("href", "/shop/activity?section=listings");
  });

  it("bids: received ones can be reviewed or archived locally; made ones cancelled", async () => {
    const wallet = fakeWallet();
    const [bidder, seller] = [`0x${"6b".repeat(20)}`, `0x${"7c".repeat(20)}`];
    profilesNamed({ [bidder]: "Ada", [seller]: "Bo" });
    const made = MADE_BIDS.map((b) => ({ ...b, bidder: wallet.address, seller }));
    const received = RECEIVED_BIDS.map((b) => ({ ...b, seller: wallet.address, bidder }));
    mountShop({
      path: "/shop/my-items?section=bids",
      who: "web3",
      wallet,
      routes: [
        importable(0),
        tokensById([nftRow({ tokenId: RECEIVED_BIDS[0]!.tokenId!, name: "Neon Jacket", contract: RECEIVED_BIDS[0]!.contractAddress })]),
        { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? made : received, total: 2, page: 0, pages: 1, limit: 1000 } } }) },
      ],
    });
    const rows = await screen.findAllByTestId("shop-bid-row");
    expect(rows).toHaveLength(2);
    // Bids come from both networks, so the line that covers them all takes Ethereum's mark.
    expect(screen.getByText(/^Bids are paid in/).querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    expect(within(rows[0]!).getByText("8")).toBeInTheDocument();
    // What it is on and who it is from, each a link.
    expect(await within(rows[0]!).findByRole("link", { name: "Neon Jacket" })).toHaveAttribute("href", `/shop/token/${RECEIVED_BIDS[0]!.contractAddress}/${RECEIVED_BIDS[0]!.tokenId}`);
    expect(await within(rows[0]!).findByRole("link", { name: "Ada" })).toBeInTheDocument();
    expect(within(rows[0]!).getByRole("link", { name: "Review" })).toHaveAttribute("href", `/shop/token/${RECEIVED_BIDS[0]!.contractAddress}/${RECEIVED_BIDS[0]!.tokenId}/bids`);
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(screen.getAllByTestId("shop-bid-row")).toHaveLength(1));
    fireEvent.click(screen.getByRole("tab", { name: "Made" }));
    expect(await screen.findByRole("button", { name: "Cancel bid" })).toBeInTheDocument();
    expect(await within(screen.getByTestId("shop-bid-row")).findByRole("link", { name: "Bo" })).toBeInTheDocument();
    // A token the server doesn't know keeps its number.
    expect(await within(screen.getByTestId("shop-bid-row")).findByRole("link", { name: "Token #77" })).toBeInTheDocument();
  });
});

describe("bids on the same contract and number of two chains", () => {
  it("never shows one's item for the other while its own is read", async () => {
    const wallet = fakeWallet();
    const contract = RECEIVED_BIDS[0]!.contractAddress;
    const polygon = nftRow({ tokenId: "123", name: "On Polygon", contract, chainId: 137 });
    polygon.nft.image = "https://images.test/polygon.png";
    const ethereum = nftRow({ tokenId: "123", name: "On Ethereum", contract, chainId: 1 });
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    let reads = 0;
    mountShop({
      path: "/shop/my-items?section=bids",
      who: "web3",
      wallet,
      routes: [
        importable(0),
        {
          method: "GET",
          path: /^\/v1\/nfts$/,
          reply: async () => {
            if (++reads > 1) await held;
            // The id says no chain: both come back.
            return { body: { data: [polygon, ethereum], total: 2 } };
          },
        },
        {
          method: "GET",
          path: /^\/v1\/bids$/,
          reply: ({ url }) => {
            const bid = url.searchParams.get("bidder")
              ? { ...MADE_BIDS[0]!, bidder: wallet.address, contractAddress: contract, tokenId: "123", chainId: 1, network: "ETHEREUM" }
              : { ...RECEIVED_BIDS[0]!, seller: wallet.address, tokenId: "123" };
            return { body: { ok: true, data: { results: [bid], total: 1, page: 0, pages: 1, limit: 1000 } } };
          },
        },
      ],
    });
    expect(await screen.findByRole("link", { name: "On Polygon" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Made" }));
    const made = await screen.findByTestId("shop-bid-row");
    await waitFor(() => expect(reads).toBe(2));
    expect(made).not.toHaveTextContent("On Polygon");
    expect(made.querySelector('img[src*="polygon.png"]')).toBeNull();
    release();
    expect(await screen.findByRole("link", { name: "On Ethereum" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Received" }));
    expect(await screen.findByRole("link", { name: "On Polygon" })).toBeInTheDocument();
    expect(screen.queryByText("On Ethereum")).toBeNull();
  });
});

describe("old links naming a bid", () => {
  it("My items with ?bid= opens that received bid's review on its token's bids page", async () => {
    const wallet = fakeWallet();
    chain();
    const received = RECEIVED_BIDS.map((b) => ({ ...b, seller: wallet.address }));
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    mountShop({
      path: "/shop/my-items?section=bids&bid=b2",
      who: "web3",
      wallet,
      routes: [
        importable(0),
        nfts([token]),
        { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? [] : received, total: 2, page: 0, pages: 1, limit: 1000 } } }) },
      ],
    });
    const confirm = await screen.findByTestId("shop-accept-confirm");
    expect(within(confirm).getByTestId("shop-accept-price")).toHaveTextContent("9.75 MANA");
  });

  it("My items finds the bid its link names past the first hundred", async () => {
    const wallet = fakeWallet();
    chain();
    const received = Array.from({ length: 130 }, (_, i) => ({ ...RECEIVED_BIDS[1]!, id: `b-${i}`, seller: wallet.address }));
    const m = mountShop({
      path: "/shop/my-items?section=bids&bid=b-120",
      who: "web3",
      wallet,
      routes: [
        importable(0),
        nfts([nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address })]),
        {
          method: "GET",
          path: /^\/v1\/bids$/,
          reply: ({ url }) => {
            const offset = Number(url.searchParams.get("offset"));
            const rows = url.searchParams.get("bidder") ? [] : received;
            return { body: { ok: true, data: { results: rows.slice(offset, offset + 100), total: rows.length } } };
          },
        },
      ],
    });
    await waitFor(() => expect(m.router.state.location.search).toBe("?bid=b-120"));
    expect(m.router.state.location.pathname).toBe(`/shop/token/${received[0]!.contractAddress.toLowerCase()}/${received[0]!.tokenId}/bids`);
  });

  it("a bid that is no longer open says so on My items", async () => {
    const wallet = fakeWallet();
    mountShop({
      path: "/shop/my-items?section=bids&bid=gone",
      who: "web3",
      wallet,
      routes: [importable(0), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) }],
    });
    expect(await screen.findByTestId("shop-bid-from-link")).toHaveTextContent("The bid from your link is no longer open.");
  });
});

describe("Transfer", () => {
  /** A recipient with a key of its own: the book's synthetic addresses are low ones, where a token is lost. */
  const FRIEND = `0x${"5e".repeat(20)}`;
  const owned = (owner: string) => nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner });
  const path = `/shop/token/${BOOK.collection}/105312/transfer`;
  const dialog = (name = /^Transfer Wearable/) => screen.findByRole("dialog", { name });
  /** Types the address and goes on to read it once more. */
  const address = async (to: string) => {
    fireEvent.change(await screen.findByPlaceholderText("0x..."), { target: { value: to } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    return screen.findByTestId("shop-transfer-confirm");
  };
  /** Confirms it, once what is at the address was read. */
  const confirm = async (review: HTMLElement) => {
    const transfer = within(review).getByRole("button", { name: "Transfer" });
    await waitFor(() => expect(transfer).toBeEnabled());
    fireEvent.click(transfer);
  };

  it("the owner transfers a Polygon wearable gasless, over its page, once they confirm the address", async () => {
    const wallet = fakeWallet();
    chain();
    const m = mountShop({ path, who: "web3", wallet, routes: [nfts([owned(wallet.address)])] });
    expect(await dialog()).toBeInTheDocument();
    const input = await screen.findByPlaceholderText("0x...");
    fireEvent.change(input, { target: { value: wallet.address } });
    expect(screen.getByText(/your own address/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();

    const review = await address(FRIEND);
    expect(within(review).getByTestId("shop-transfer-address").textContent).toBe(FRIEND);
    expect(within(review).getByTestId("shop-transfer-warning")).toHaveTextContent("We'll try it with no network fee first. If that isn't available, you can choose to pay one on Polygon.");
    expect(within(review).getByTestId("shop-transfer-warning")).toHaveTextContent("It can take a few minutes to show up in their items.");
    // Back keeps what was typed, and nothing went out yet.
    fireEvent.click(within(review).getByRole("button", { name: "Back" }));
    expect(await screen.findByPlaceholderText("0x...")).toHaveValue(FRIEND);
    expect(relayed).toHaveLength(0);

    await confirm(await address(FRIEND));
    const done = await screen.findByTestId("shop-transfer-done");
    expect(done).toHaveTextContent("Neon Jacket is on its way to");
    expect(done).toHaveTextContent("It can take a few minutes to show up in their items.");
    const inner = decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]! }).args![1] as Hex;
    const call = decodeFunctionData({ abi: ERC721_ABI, data: inner });
    expect(call.functionName).toBe("safeTransferFrom");
    expect(String(call.args![1]).toLowerCase()).toBe(FRIEND.toLowerCase());
    fireEvent.click(within(done).getByRole("button", { name: "Go to my items" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe("/shop/my-items"));
  });

  it("closing it leaves the token's page", async () => {
    const wallet = fakeWallet();
    const m = mountShop({ path, who: "web3", wallet, routes: [nfts([owned(wallet.address)])] });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/105312`));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("not the owner: says so, with no form", async () => {
    mountShop({ path, who: "web3", routes: [nfts([owned(BOOK.reseller)])] });
    expect(await screen.findByTestId("shop-transfer-blocked")).toHaveTextContent("You don't own Neon Jacket, so you can't transfer it.");
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
  });

  it("on sale: no transfer until the listing is removed, one click away", async () => {
    const wallet = fakeWallet();
    const listed = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(3).toString() } });
    const m = mountShop({ path, who: "web3", wallet, routes: [nfts([listed])] });
    const blocked = await screen.findByTestId("shop-transfer-blocked");
    expect(blocked).toHaveTextContent("Neon Jacket is on sale. Remove the listing to transfer it.");
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
    fireEvent.click(within(blocked).getByRole("button", { name: "Remove listing" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/105312/cancel`));
  });

  it("signed out, it asks to sign in, with no form", async () => {
    const onSignIn = vi.fn();
    mountShop({ path, who: "signedOut", host: { onSignIn }, routes: [nfts([owned(BOOK.reseller)])] });
    const blocked = await screen.findByTestId("shop-transfer-blocked");
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
    fireEvent.click(within(blocked).getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it("a wallet moved to another account never signs for the session: the switch is explicit", async () => {
    mountShop({ path, who: "web3", host: { identity: testIdentity(BOOK.buyer) }, routes: [nfts([owned(BOOK.buyer)])] });
    await waitFor(() => expect(screen.getByTestId("shop-transfer-blocked")).toHaveTextContent("you're signed in as 0x0000…0b0b"));
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
  });

  it("a wallet that locks before the transfer is told to unlock it, and is asked for nothing", async () => {
    const wallet = fakeWallet();
    chain();
    mountShop({ path, who: "web3", wallet, routes: [nfts([owned(wallet.address)])] });
    const review = await address(FRIEND);
    const answer = wallet.request.bind(wallet);
    wallet.request = (request) => (request.method === "eth_accounts" ? Promise.resolve([]) : answer(request));
    await confirm(review);
    expect(await screen.findByText(/Your wallet did not allow this request\. Unlock it, reconnect this site and try again\./)).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("names whose profile the address is, and tells an unclaimed name by the end of the address", async () => {
    const wallet = fakeWallet();
    chain();
    profilesNamed({ [FRIEND.toLowerCase()]: "Ada" });
    mountShop({ path, who: "web3", wallet, routes: [nfts([owned(wallet.address)])] });
    const review = await address(FRIEND);
    expect(await within(review).findByTestId("shop-transfer-address-name")).toHaveTextContent(/^Ada$/);
    // The address itself is still there to check.
    expect(within(review).getByTestId("shop-transfer-address").textContent).toBe(FRIEND);
    await confirm(review);
    const done = await screen.findByTestId("shop-transfer-done");
    expect(done).toHaveTextContent("Neon Jacket is on its way to Ada.");
    expect(within(done).getByTitle(FRIEND)).toHaveTextContent("Ada");
  });

  it("a web2 owner transfers a Polygon wearable through the relay, signing with its in-app wallet", async () => {
    const wallet = fakeWallet();
    chain();
    mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes: [nfts([owned(wallet.address)])] });
    const review = await address(FRIEND);
    expect(within(review).getByTestId("shop-transfer-warning")).toHaveTextContent("There is no network fee.");
    await confirm(review);
    expect(await screen.findByTestId("shop-transfer-done")).toBeInTheDocument();
    const inner = decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]! }).args![1] as Hex;
    expect(decodeFunctionData({ abi: ERC721_ABI, data: inner }).functionName).toBe("safeTransferFrom");
  });

  it("a web2 owner whose transfer the relay refuses is told so, never that they cancelled it, whatever it says", async () => {
    const wallet = fakeWallet();
    chain();
    mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes: [nfts([owned(wallet.address)])] });
    const review = await address(FRIEND);
    const before = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) =>
      init?.method === "POST" && String(url).includes("/transactions") ? new Response(JSON.stringify({ ok: false, message: "User rejected the request.", error: "relay_disabled", not_sent: true }), { status: 503 }) : before(url, init)) as typeof fetch;
    onTestFinished(() => void (globalThis.fetch = before));
    await confirm(review);
    expect(await within(screen.getByTestId("shop-transfer")).findByRole("alert")).toHaveTextContent("A transfer with no network fee isn't available right now. Nothing was sent.");
    expect(wallet.sent).toHaveLength(0);
  });

  it("a web2 owner whose transfer may have gone out is sent to its items, as it has no wallet to look at", async () => {
    const wallet = fakeWallet();
    chain();
    mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes: [nfts([owned(wallet.address)])] });
    const review = await address(FRIEND);
    const before = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("/transactions")) throw new TypeError("Failed to fetch");
      return before(url, init);
    }) as typeof fetch;
    onTestFinished(() => void (globalThis.fetch = before));
    await confirm(review);
    expect(await screen.findByTestId("shop-transfer-unknown")).toHaveTextContent("Check whether it's still in My items before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your items/ })).toBeInTheDocument();
  });

  it("a web2 owner of a NAME (on Ethereum, which needs gas) is told it isn't available, with no form", async () => {
    const wallet = fakeWallet();
    const name = nftRow({ tokenId: "105312", name: "nacho", category: "ens", owner: wallet.address });
    mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes: [nfts([name])] });
    expect(await screen.findByTestId("shop-transfer-blocked")).toHaveTextContent("Transferring nacho.dcl.eth isn't available from this account.");
    expect(screen.queryByPlaceholderText("0x...")).toBeNull();
  });
});

describe("Place a bid: MANA only", () => {
  const listed = nftRow({ tokenId: "77", itemId: "7", name: "Glow Visor", owner: BOOK.reseller });

  it("bids are for a web3 session or MANA held: signed out, or web2 with none, an offer link lands on the item's page alone", async () => {
    for (const [who, path, page] of [
      ["signedOut", `/shop/token/${BOOK.collection}/77/bid`, `/shop/token/${BOOK.collection}/77`],
      ["signedOut", `/shop/item/${BOOK.collection}/7/bid`, `/shop/item/${BOOK.collection}/7`],
      ["web2", `/shop/token/${BOOK.collection}/77/bid`, `/shop/token/${BOOK.collection}/77`],
    ] as const) {
      const m = mountShop({ path, who, manaHeld: false, routes: [nfts([listed])] });
      await waitFor(() => expect(m.router.state.location.pathname).toBe(page));
      expect(screen.queryByRole("dialog", { name: "Make an offer" })).toBeNull();
      m.unmount();
    }
  });

  it("a web2 account holding MANA places a Polygon bid with its in-app signer: approval relayed, trade signed and posted", async () => {
    const wallet = fakeWallet();
    chain();
    const posted: unknown[] = [];
    mountShop({
      path: `/shop/token/${BOOK.collection}/77/bid`,
      who: "web2",
      wallet,
      manaHeld: true,
      host: { provider: () => wallet },
      routes: [
        nfts([listed]),
        { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) },
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => { posted.push(body); return { status: 201, body: { ok: true, data: { ...(body as object), id: "bid-2", contract: MARKET } } }; } },
      ],
    });
    fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value: "2.5" } });
    await waitFor(() => expect(screen.getByRole("button", { name: SEND })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: SEND }));
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(posted).toHaveLength(1);
    expect((posted[0] as { signer: string }).signer.toLowerCase()).toBe(wallet.address.toLowerCase());
  });

  it("a web2 bidder cancels its own Polygon bid with its in-app signer, through the relay only", async () => {
    const wallet = fakeWallet();
    chain();
    const trade = await createBidTrade({ provider: wallet, review: reviewAttempt(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "77" }, priceWei: 3n * 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
    // The row as the node lists that bid: the in-app wallet cancels only the offer the row shows.
    const made = MADE_BIDS.map((b) => ({ ...b, bidder: wallet.address, expiresAt: trade.checks.expiration }));
    mountShop({
      path: "/shop/my-items?section=bids",
      who: "web2",
      wallet,
      manaHeld: true,
      host: { provider: () => wallet },
      routes: [
        importable(0),
        { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? made : [], total: 1, page: 0, pages: 1, limit: 1000 } } }) },
        { method: "GET", path: /^\/v1\/trades\/bid-trade-b3$/, reply: () => ({ body: { ok: true, data: { ...trade, id: "bid-trade-b3", contract: MARKET } } }) },
      ],
    });
    fireEvent.click(await screen.findByRole("tab", { name: "Made" }));
    const cancel = await screen.findByRole("button", { name: "Cancel bid" });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(relayed).toHaveLength(0);
    fireEvent.click(within(await screen.findByTestId("shop-cancel-offer-confirm")).getByRole("button", { name: "Cancel offer" }));
    const done = await screen.findByTestId("shop-cancel-offer-done");
    expect(relayed).toHaveLength(1);
    const outer = decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! });
    expect(outer.functionName).toBe("executeMetaTransaction");
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: outer.args![1] as Hex }).functionName).toBe("cancelSignature");
    fireEvent.click(within(done).getByRole("button", { name: "Done" }));
    // Until the list learns of it, the row says so and can't be cancelled again.
    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel bid" })).toBeNull();
  });

  it("a cancellation the network is still taking isn't offered again once My items is left and opened again", async () => {
    const wallet = fakeWallet();
    chain({ pending: true });
    const trade = await createBidTrade({ provider: wallet, review: reviewAttempt(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "77" }, priceWei: 3n * 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
    // The row as the node lists that bid: the in-app wallet cancels only the offer the row shows.
    const made = MADE_BIDS.map((b) => ({ ...b, bidder: wallet.address, expiresAt: trade.checks.expiration }));
    const open = () =>
      mountShop({
        path: "/shop/my-items?section=bids",
        who: "web2",
        wallet,
        manaHeld: true,
        host: { provider: () => wallet },
        routes: [
          importable(0),
          { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? made : [], total: 1, page: 0, pages: 1, limit: 1000 } } }) },
          { method: "GET", path: /^\/v1\/trades\/bid-trade-b3$/, reply: () => ({ body: { ok: true, data: { ...trade, id: "bid-trade-b3", contract: MARKET } } }) },
        ],
      });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
    open();
    fireEvent.click(await screen.findByRole("tab", { name: "Made" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel bid" }));
    fireEvent.click(within(await screen.findByTestId("shop-cancel-offer-confirm")).getByRole("button", { name: "Cancel offer" }));
    // The relay sent it, and the network's answer is still awaited when the page is left.
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(relayed).toHaveLength(1);
    cleanup();
    open();
    fireEvent.click(await screen.findByRole("tab", { name: "Made" }));
    expect(await screen.findByText("Cancel pending")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel bid" })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(200_000));
    expect(screen.queryByRole("button", { name: "Cancel bid" })).toBeNull();
    expect(relayed).toHaveLength(1);
  });

  it("a web2 account sees no Review on a bid it received: reviewing and accepting stay a web3 wallet's", async () => {
    const received = RECEIVED_BIDS.map((b) => ({ ...b, seller: BOOK.buyer }));
    mountShop({
      path: "/shop/my-items?section=bids",
      who: "web2",
      manaHeld: true,
      routes: [importable(0), { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? [] : received, total: received.length, page: 0, pages: 1, limit: 1000 } } }) }],
    });
    const rows = await screen.findAllByTestId("shop-bid-row");
    expect(within(rows[0]!).queryByRole("link", { name: "Review" })).toBeNull();
  });

  it("an item bid on an item the catalogue doesn't know is refused, never signed on whatever contract the link names", async () => {
    mountShop({
      path: `/shop/item/${BOOK.collection}/7/bid`,
      who: "web2",
      manaHeld: true,
      routes: [{ method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [], total: 0 } }) }],
    });
    expect(await screen.findByTestId("shop-item-bid-unknown")).toHaveTextContent("isn't in the Shop's catalogue");
    expect(screen.queryByRole("button", { name: SEND })).toBeNull();
  });

  it("a web2 bidder holding no MANA now still reaches its bids in My items, to cancel them", async () => {
    const made = MADE_BIDS.map((b) => ({ ...b, bidder: BOOK.buyer }));
    mountShop({
      path: "/shop/my-items?section=bids",
      who: "web2",
      manaHeld: false,
      routes: [importable(0), { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? made : [], total: 1, page: 0, pages: 1, limit: 1000 } } }) }],
    });
    fireEvent.click(await screen.findByRole("tab", { name: "Made" }));
    expect(await screen.findByTestId("shop-bid-row")).toBeInTheDocument();
  });

  it("a web2 account holding no MANA never reaches the offer dialog", async () => {
    const m = mountShop({ path: `/shop/token/${BOOK.collection}/77/bid`, who: "web2", manaHeld: false, routes: [nfts([listed])] });
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/77`));
    expect(screen.queryByRole("dialog", { name: "Make an offer" })).toBeNull();
  });

  it("web3: places a bid (MANA approval relayed, trade signed and posted) with the phases shown", async () => {
    const wallet = fakeWallet();
    chain({ allowance: granted });
    const posted: unknown[] = [];
    let finishPosting!: () => void;
    const pending = new Promise<void>((resolve) => { finishPosting = resolve; });
    mountShop({
      path: `/shop/token/${BOOK.collection}/77/bid`,
      who: "web3",
      wallet,
      routes: [
        nfts([listed]),
        { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) },
        {
          method: "POST",
          path: /^\/v1\/trades$/,
          reply: async ({ body }) => {
            posted.push(body);
            await pending;
            return { status: 201, body: { ok: true, data: { ...(body as object), id: "bid-1", contract: MARKET } } };
          },
        },
      ],
    });
    const price = await screen.findByLabelText("Offer amount");
    const dialog = screen.getByRole("dialog", { name: "Make an offer" });
    expect(within(dialog).getByRole("button", { name: SEND })).toBeDisabled();
    fireEvent.change(price, { target: { value: "2.5" } });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: SEND })).toBeEnabled());
    expect(posted).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: SEND }));
    // The wallet is asked for each of the two on its own press.
    expect(dialog).toHaveAccessibleName("Complete your offer");
    expect(dialog).toHaveTextContent("First, authorize the Decentraland Marketplace on Polygon to use your MANA when a seller accepts your offer. No MANA is charged now.");
    expect(within(dialog).getByRole("link", { name: /^Decentraland Marketplace/ })).toHaveAttribute("href", `https://polygonscan.com/address/${MARKET}`);
    const upTo = within(dialog).getByText(/^Up to/);
    expect(upTo).toHaveTextContent(/Up to 2\.5 MANA\. You can change it anytime/);
    expect(upTo.querySelector("[data-network]")).toHaveAttribute("data-network", "polygon");
    expect([wallet.signed.length, relayed.length]).toEqual([0, 0]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Authorize" }));
    expect(await within(dialog).findByText(/^MANA authorized\. Sign to place your offer/)).toHaveTextContent("MANA authorized. Sign to place your offer of 2.5 MANA for Glow Visor.");
    expect([wallet.signed.length, relayed.length, posted.length]).toEqual([1, 1, 0]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign offer" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    // While the offer is published the dialog holds: its button is off, no close, and Escape leaves it open.
    expect(within(dialog).getAllByRole("button").map((button) => [button.textContent, button.getAttribute("aria-disabled")])).toEqual([["Sign offer", "true"]]);
    expect(within(dialog).getByText("Publishing your offer…")).toBeInTheDocument();
    expect([wallet.signed.length, relayed.length]).toEqual([2, 1]);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(dialog).toBeVisible();
    finishPosting();
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toHaveTextContent("You can track your offer in My offers.");
    expect(posted[0]).toMatchObject({ type: "bid", sent: [{ assetType: 1, amount: MANA("2.5") }] });
    expect(decodeFunctionData({ abi: ERC20_ABI, data: decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]! }).args![1] as Hex }).functionName).toBe("approve");
  });

  it("the token page's Make an offer opens the offer dialog in place, and closing it stays on the page", async () => {
    const wallet = fakeWallet();
    chain();
    const m = mountShop({
      path: `/shop/token/${BOOK.collection}/77`,
      who: "web3",
      wallet,
      routes: [tokenOf(listed), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) }],
    });
    fireEvent.click(await screen.findByRole("tab", { name: /Offers/ }));
    fireEvent.click(await screen.findByTestId("activity-make-offer"));
    await screen.findByLabelText("Offer amount");
    const dialog = screen.getByRole("dialog", { name: "Make an offer" });
    expect(dialog).toHaveTextContent("Glow Visor");
    expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/77`);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Make an offer" })).toBeNull());
    expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/77`);
  });

  it("shows the token's price on the offer card while it is on sale", async () => {
    const wallet = fakeWallet();
    chain();
    const forSale = nftRow({ tokenId: "77", itemId: "7", name: "Glow Visor", owner: BOOK.reseller, onSale: { price: MANA("12.5").toString() } });
    mountShop({
      path: `/shop/token/${BOOK.collection}/77/bid`,
      who: "web3",
      wallet,
      routes: [nfts([forSale]), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) }],
    });
    await screen.findByLabelText("Offer amount");
    expect(screen.getByRole("dialog", { name: "Make an offer" })).toHaveTextContent("12.5");
  });

  it("an offer link opens the dialog over the item's page, and closing it leaves the page", async () => {
    const wallet = fakeWallet();
    chain();
    const m = mountShop({
      path: `/shop/token/${BOOK.collection}/77/bid`,
      who: "web3",
      wallet,
      routes: [nfts([listed]), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) }],
    });
    await screen.findByLabelText("Offer amount");
    const dialog = screen.getByRole("dialog", { name: "Make an offer" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/77`));
    expect(screen.queryByRole("dialog", { name: "Make an offer" })).toBeNull();
  });

  it("a short MANA balance blocks the bid; the owner cannot bid on their own token", async () => {
    const wallet = fakeWallet();
    chain({ balance: 10n ** 18n });
    const m = mountShop({ path: `/shop/token/${BOOK.collection}/77/bid`, who: "web3", wallet, routes: [nfts([listed]), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0 } } }) }] });
    fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value: "2" } });
    expect(await screen.findByText("You don't have enough MANA.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: SEND })).toBeDisabled();
    m.unmount();
    mountShop({ path: `/shop/token/${BOOK.collection}/77/bid`, who: "web3", wallet, routes: [nfts([{ ...listed, nft: { ...listed.nft, owner: wallet.address } }])] });
    expect(await screen.findByTestId("shop-own-item")).toBeInTheDocument();
  });
});

describe("An offer on Ethereum over an earlier approval, which is cleared first", () => {
  const CLEARED = "Your earlier MANA authorization was cleared, and the new one didn't go through. Nothing else was sent. If you have open offers on Ethereum, they can't be accepted until you authorize MANA again.";
  const OTHER_ACCOUNT = "Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.";
  /** `moves`: how many calls the wallet sends before it goes to another account. `declines`: it refuses the one after `sent`. `authorized`: what is allowed once both are in. `allowance`: what is allowed, whatever it sent. */
  async function offer({ moves = Infinity, declines = Infinity, pending = [] as string[], authorized = () => 2n * 10n ** 18n, allowance = undefined as undefined | (() => bigint) } = {}) {
    vi.mocked(reportShopFailure).mockClear();
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    restoreChain = fakeChain({
      pending: new Set(pending),
      contracts: {
        [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: (fn) => (fn === "balanceOf" ? 10n ** 20n : fn === "allowance" ? (allowance ?? (() => [10n ** 18n, 0n][wallet.sent.length] ?? authorized()))() : 0n) },
        [latestOffChainMarketplace(CHAIN.ETHEREUM).address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      },
    });
    const answer = wallet.request.bind(wallet);
    vi.spyOn(wallet, "request").mockImplementation(async (args) => {
      if (args.method === "eth_accounts" && wallet.sent.length >= moves) return [BOOK.reseller];
      if (args.method === "eth_sendTransaction" && wallet.sent.length >= declines) throw Object.assign(new Error("declined"), { code: 4001 });
      return answer(args);
    });
    const token = nftRow({ tokenId: "77", name: "Glow Visor", owner: BOOK.reseller, chainId: CHAIN.ETHEREUM });
    const trades: FakeRoute = { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "bid-1", contract: latestOffChainMarketplace(CHAIN.ETHEREUM).address } } }) };
    mountShop({ path: `/shop/token/${BOOK.collection}/77/bid`, who: "web3", wallet, host: { provider: () => wallet }, routes: [nfts([token]), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0 } } }) }, trades] });
    fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value: "2" } });
    await waitFor(() => expect(screen.getByRole("button", { name: SEND })).toBeEnabled());
    if (allowance) return wallet;
    fireEvent.click(screen.getByRole("button", { name: SEND }));
    expect(screen.getByRole("dialog", { name: "Complete your offer" })).toHaveTextContent("No MANA is charged now: you only pay the network fee.");
    return wallet;
  }
  const send = () => fireEvent.click(screen.getByRole("button", { name: "Authorize" }));
  const marks = (step: string) => [...screen.getByRole("group", { name: step }).querySelectorAll("[data-network]")].map((mark) => mark.getAttribute("data-network"));
  const said = (text: string) => screen.findByText((_, node) => node?.getAttribute("role") === "alert" && node.textContent === text);

  it("says both when the wallet moves to another account right after, and approves nothing for that one", async () => {
    const wallet = await offer({ moves: 1 });
    send();
    expect(await said(`${CLEARED} ${OTHER_ACCOUNT}`)).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length]).toEqual([1, 0]);
    await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
    expect(failureProperties(vi.mocked(reportShopFailure).mock.calls[0]![0])).toMatchObject({ flow: "make_offer", reason: "account_changed" });
  });

  it("says only that it was cleared when the wallet declines the new one", async () => {
    const wallet = await offer({ declines: 1 });
    send();
    expect(await said(CLEARED)).toBeInTheDocument();
    expect(wallet.sent).toHaveLength(1);
  });

  it("goes on to the signature once the new one is in, and sends the offer with nothing more to approve", async () => {
    const wallet = await offer();
    expect(marks("Authorize MANA")).toEqual(["ethereum"]);
    send();
    const sign = await screen.findByRole("button", { name: "Sign offer" });
    expect(marks("Sign your offer")).toEqual(["ethereum"]);
    // Held while it says its account, which is asked for right before the allowance is read again: nothing is announced yet.
    let say = () => {};
    const answer = vi.mocked(wallet.request).getMockImplementation()!;
    vi.mocked(wallet.request).mockImplementation(async (args) => {
      if (args.method === "eth_accounts") await new Promise<void>((resolve) => { say = resolve; });
      return answer(args);
    });
    vi.mocked(wallet.request).mockClear();
    fireEvent.click(sign);
    await waitFor(() => expect(wallet.request).toHaveBeenCalledWith(expect.objectContaining({ method: "eth_accounts" })));
    expect(screen.getByRole("dialog", { name: "Complete your offer" })).toHaveTextContent("Checking your MANA balance…");
    vi.mocked(wallet.request).mockImplementation(answer);
    say();
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length]).toEqual([2, 1]);
  });

  it("asks for no second approval when the first was taken back before the signature: the form comes back", async () => {
    let allowed = 2n * 10n ** 18n;
    const wallet = await offer({ authorized: () => allowed });
    send();
    const sign = await screen.findByRole("button", { name: "Sign offer" });
    allowed = 0n;
    fireEvent.click(sign);
    expect(await screen.findByText("Your open offers or your MANA authorization changed, so the offer wasn't sent. Check the amounts and send the offer again.")).toBeInTheDocument();
    // On a phone the sentence over the form goes, so that Send offer stays whole under the reason (send-offer.browser.build.test.ts).
    expect(screen.getByText(/^Set your offer amount and expiration date for/).className).toMatch(/tried/);
    expect(screen.getByRole("dialog", { name: "Make an offer" })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length]).toEqual([2, 0]);
  });

  it("asks for no approval that wasn't announced when the one it had was taken back before the press", async () => {
    let allowed = 2n * 10n ** 18n;
    const wallet = await offer({ allowance: () => allowed });
    allowed = 0n;
    fireEvent.click(screen.getByRole("button", { name: SEND }));
    expect(await screen.findByText("Your open offers or your MANA authorization changed, so nothing was sent. Check the amounts and send the offer again.")).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
    // What it takes now is announced on the next press.
    await waitFor(() => expect(screen.getByRole("button", { name: SEND })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: SEND }));
    expect(screen.getByRole("dialog", { name: "Complete your offer" })).toHaveTextContent("Up to 2 MANA");
    expect(wallet.sent).toHaveLength(0);
  });

  it("says that the new one is still pending, and nothing of a clearing, when it went out before the wallet moved", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
    // Until it confirms, nothing is allowed.
    const wallet = await offer({ moves: 2, pending: [`0x${"2".padStart(64, "0")}`], authorized: () => 0n });
    send();
    await waitFor(() => expect(wallet.sent).toHaveLength(2));
    await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
    const alert = await screen.findByText("Your MANA authorization is still confirming on Ethereum. Press Authorize again in a moment to check it.");
    expect(alert).not.toHaveTextContent(/was cleared|another account/);
    expect([wallet.sent.length, wallet.signed.length]).toEqual([2, 0]);
  });
});

describe("An offer goes out only as typed, funded and allowed", () => {
  const listed = nftRow({ tokenId: "77", itemId: "7", name: "Glow Visor", owner: BOOK.reseller });
  const TOKEN = `/shop/token/${BOOK.collection}/77`;
  const ITEM = `/shop/item/${BOOK.collection}/7`;
  const catalogued = { id: "c7", itemId: "7", contractAddress: BOOK.collection, name: "Glow Visor", thumbnail: "", category: "wearable", rarity: "rare", network: "MATIC", chainId: 137, isOnSale: false, price: "0", available: 0, creator: BOOK.creator };

  /** A web2 account, whose in-app signer asks nothing: what the dialog lets through is what is signed. Or `who` else. */
  function mount(opts: { who?: "web3"; path?: string; tokens?: FakeRoute; items?: FakeRoute; balance?: bigint | (() => bigint | typeof STALL); allowance?: bigint | (() => bigint); pending?: () => boolean; marketplace?: null; bids?: FakeRoute; refuses?: string; trades?: FakeRoute[]; wallet?: ReturnType<typeof fakeWallet> } = {}) {
    const wallet = opts.wallet ?? fakeWallet();
    chain({ balance: opts.balance, allowance: opts.allowance, pending: opts.pending });
    const posted: Array<{ sent: Array<{ amount: string }> }> = [];
    const mounted = mountShop({
      path: opts.path ?? `${TOKEN}/bid`,
      marketplace: opts.marketplace,
      who: opts.who ?? "web2",
      wallet,
      manaHeld: true,
      host: { provider: () => wallet },
      routes: [
        ...(opts.trades ?? []),
        opts.tokens ?? tokenOf(listed),
        opts.items ?? { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [catalogued], total: 1 } }) },
        opts.bids ?? { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 1000 } } }) },
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => { if (opts.refuses) return { status: 400, body: { ok: false, message: opts.refuses } }; posted.push(body as never); return { status: 201, body: { ok: true, data: { ...(body as object), id: "bid-9", contract: MARKET } } }; } },
      ],
    });
    const untouched = () => {
      expect(posted).toHaveLength(0);
      expect(relayed).toHaveLength(0);
    };
    return { ...mounted, wallet, posted, untouched };
  }
  const send = () => screen.getByRole("button", { name: SEND });
  const type = async (value: string) => fireEvent.change(await screen.findByLabelText("Offer amount"), { target: { value } });
  const form = () => screen.getByRole("form", { name: "Offer on Glow Visor" });
  const openFromPage = async () => {
    fireEvent.click(await screen.findByRole("tab", { name: /Offers/ }));
    fireEvent.click(await screen.findByTestId("activity-make-offer"));
  };

  const NOT_MANA = "Enter a MANA amount, with a point for decimals, such as 2.5.";
  it.each([
    ["2,5", NOT_MANA],
    ["-2", NOT_MANA],
    ["1e3", NOT_MANA],
    ["2.5.1", NOT_MANA],
    ["2..", NOT_MANA],
    ["..5", NOT_MANA],
    ["2 5", NOT_MANA],
    ["1.0000000000000000001", "MANA has up to 18 decimals."],
  ])("keeps %s as typed, says it isn't an amount, and never sends it", async (value, problem) => {
    const m = mount();
    await type(value);
    expect(screen.getByLabelText("Offer amount")).toHaveValue(value);
    expect(await screen.findByText(problem)).toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.submit(form());
    m.untouched();
  });

  it.each([
    ["2.5", "2500000000000000000"],
    ["12", "12000000000000000000"],
    ["0.000000000000000001", "1"],
    ["2.", "2000000000000000000"],
    [".5", "500000000000000000"],
  ])("sends %s as exactly that many wei", async (value, wei) => {
    const m = mount();
    await type(value);
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(m.posted.map((trade) => trade.sent[0]!.amount)).toEqual([wei]);
  });

  it("shows no error on the way to an amount, and sends nothing while it is zero", async () => {
    const m = mount();
    await screen.findByText(/MANA balance/);
    for (const value of ["0", "0.", "0.0", ".", "0.05", "2", "2.", "2.5"]) {
      await type(value);
      expect(screen.getByLabelText("Offer amount")).not.toBeInvalid();
      if (!/[1-9]/.test(value)) {
        expect(send()).toBeDisabled();
        fireEvent.submit(form());
      }
    }
    m.untouched();
  });

  it("says over the button the whole amount the offer may take, once there is one", async () => {
    mount({ balance: 10_000n * 10n ** 18n });
    await type("2500");
    expect(send()).toHaveAccessibleDescription(/^Up to 2,500 MANA will leave your account only if the seller accepts your offer\./);
    await type("2,5");
    expect(send()).toBeDisabled();
    expect(send()).not.toHaveAccessibleDescription(/Up to/);
    await type("1234.123456789");
    expect(send()).toHaveAccessibleDescription(/^Up to 1,234\.123456789 MANA will leave your account/);
    expect(screen.getByLabelText("Offer amount")).toHaveValue("1234.123456789");
  });

  it("says it is sent as soon as it is, however slow the lists under it are", async () => {
    const m = mount({ bids: { method: "GET", path: /^\/v1\/bids$/, reply: () => (m.posted.length > 0 ? PENDING() : ({ body: { ok: true, data: { results: [], total: 0, page: 0, pages: 0, limit: 100 } } } as never)) } });
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(m.posted).toHaveLength(1);
  });

  it.each([
    ["a token", "token", `${TOKEN}/bid`],
    ["an item", "catalog-item", `${ITEM}/bid`],
  ])("keeps an offer under way on %s when reading it again fails", async (_, key, path) => {
    let fails = false;
    const orFail = (route: FakeRoute): FakeRoute => ({ ...route, reply: (req) => (fails ? { status: 503, body: { ok: false } } : route.reply(req)) });
    const m = mount({
      path,
      tokens: orFail(tokenOf(listed)),
      items: orFail({ method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [catalogued], total: 1 } }) }),
    });
    // The wallet's prompt stays open: coming back from it is what reads the page again.
    const request = m.wallet.request.bind(m.wallet);
    let sign!: () => void;
    const prompt = new Promise<void>((resolve) => { sign = resolve; });
    let asked = false;
    vi.spyOn(m.wallet, "request").mockImplementation(async (args) => {
      if (args.method === "eth_signTypedData_v4") {
        asked = true;
        await prompt;
      }
      return request(args);
    });
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    await waitFor(() => expect(asked).toBe(true));
    fails = true;
    await act(() => m.client.refetchQueries({ queryKey: [key] }));
    expect(m.client.getQueryCache().findAll({ queryKey: [key] }).map((query) => query.state.status)).toEqual(["error"]);
    expect(screen.getByRole("dialog", { name: "Sending your offer" })).toBeInTheDocument();
    sign();
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(m.posted.map((trade) => trade.sent[0]!.amount)).toEqual([MANA("2.5")]);
  });

  it.each([
    ["a token", `${TOKEN}/bid`],
    ["an item", `${ITEM}/bid`],
  ])("says %s could not be read when its first read fails, and opens once a retry reads it", async (_, path) => {
    let fails = true;
    const orFail = (route: FakeRoute): FakeRoute => ({ ...route, reply: (req) => (fails ? { status: 503, body: { ok: false } } : route.reply(req)) });
    mount({
      path,
      tokens: orFail(tokenOf(listed)),
      items: orFail({ method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [catalogued], total: 1 } }) }),
    });
    const retry = () => within(screen.getByRole("dialog", { name: "Make an offer" })).getByRole("button", { name: "Try again" });
    await waitFor(() => expect(retry()).toBeInTheDocument());
    expect(screen.queryByLabelText("Offer amount")).toBeNull();
    fails = false;
    fireEvent.click(retry());
    expect(await screen.findByLabelText("Offer amount")).toBeInTheDocument();
  });

  it("opens no dialog on an offer link until the account's access is known", async () => {
    const wallet = fakeWallet();
    chain();
    mountShop({ path: `${TOKEN}/bid`, who: "web2", wallet, manaHeld: null, host: { provider: () => wallet }, routes: [tokenOf(listed)] });
    expect(await screen.findAllByText("Glow Visor")).not.toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["the token's page", TOKEN],
    ["an offer link", `${TOKEN}/bid`],
  ])("waits, without closing, while the wallet is being read again, and sends nothing meanwhile, from %s", async (_, path) => {
    const m = mount({ path });
    if (path === TOKEN) await openFromPage();
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    act(() => m.setHost({ resolving: true }));
    expect(await screen.findByText("Loading the item…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: SEND })).toBeNull();
    act(() => m.setHost({ resolving: false }));
    expect(await screen.findByLabelText("Offer amount")).toHaveValue("");
    m.untouched();
  });

  it("waits for the balance", async () => {
    const m = mount({ balance: () => STALL });
    await type("2.5");
    expect(screen.getByText("Checking your MANA balance…")).toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.submit(form());
    m.untouched();
  });

  it("says a balance could not be read, and takes the offer once a retry reads it", async () => {
    let fails = true;
    const m = mount({
      balance: () => {
        if (fails) throw new Error("rpc down");
        return 10n ** 20n;
      },
    });
    await type("2.5");
    expect(await screen.findByText("We couldn't read your MANA balance, so the offer can't go out yet.")).toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.submit(form());
    m.untouched();
    fails = false;
    fireEvent.click(within(screen.getByRole("dialog", { name: "Make an offer" })).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(send()).toBeEnabled());
  });

  it("takes an offer of the whole balance, and none above it", async () => {
    mount({ balance: 25n * 10n ** 17n });
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    await type("2.500000000000000001");
    expect(await screen.findByText("You don't have enough MANA.")).toBeInTheDocument();
    expect(send()).toBeDisabled();
  });

  it.each([
    ["spent since it was read", () => 1n, "You don't have enough MANA for this offer. Nothing was sent."],
    ["unreadable now", () => { throw new Error("rpc down"); }, "We couldn't check your MANA balance. Nothing was sent."],
  ])("checks the balance again on Send offer: %s", async (_, later, message) => {
    let read: () => bigint = () => 10n ** 20n;
    const m = mount({ balance: () => read() });
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    read = later;
    fireEvent.click(send());
    expect(await screen.findByText(message)).toBeInTheDocument();
    m.untouched();
  });

  it("sends one offer for two clicks at once", async () => {
    const m = mount();
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    const button = send();
    act(() => {
      button.click();
      button.click();
    });
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(m.posted).toHaveLength(1);
  });

  it.each([
    ["whose day came while the dialog was open", 30, false, "Choose a date after today."],
    ["that passed while the dialog was open", 400, false, "Choose a date after today."],
    ["that passed while the balance was read for it", 400, true, "The expiration date has already passed. Nothing was sent."],
  ])("refuses an expiry %s", async (_, days, reading, says) => {
    let late = false;
    const pass = () => void vi.setSystemTime(FIXTURE_NOW + days * 86_400_000);
    const m = mount({ balance: () => (late && pass(), 10n ** 20n) });
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    if (reading) late = true;
    else pass();
    fireEvent.click(send());
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(send()).toBeDisabled();
    m.untouched();
  });

  describe.each([
    { entry: "the offer link", path: `${TOKEN}/bid`, open: async () => {} },
    { entry: "the token's page", path: TOKEN, open: openFromPage },
  ])("from $entry", ({ path, open }) => {
    it("refuses the token's owner, even when the owner's own lookup finds nothing", async () => {
      const wallet = fakeWallet();
      const owned = nftRow({ tokenId: "77", itemId: "7", name: "Glow Visor", owner: wallet.address });
      const m = mount({ path, tokens: { method: "GET", path: /^\/v1\/nfts$/, reply: ({ url }) => ({ body: url.searchParams.get("owner") ? { data: [], total: 0 } : { data: [owned], total: 1 } }) } });
      await open();
      expect(await screen.findByTestId("shop-own-item")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: SEND })).toBeNull();
      m.untouched();
    });

    it.each([
      { then: "stays the owner", back: false },
      { then: "stops being it before the balance answers", back: true },
    ])("stops an offer whose account becomes the token's owner during the balance check, and $then", async ({ back }) => {
      const m = mount({ path });
      await open();
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      let answer!: (wei: bigint) => void;
      const check = vi.spyOn(m.client, "fetchQuery").mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
      onTestFinished(() => check.mockRestore());
      fireEvent.click(send());
      await waitFor(() => expect(check).toHaveBeenCalledOnce());
      const key = ["token", BOOK.collection, "77"];
      const before = m.client.getQueryData<{ owner: string }>(key)!;
      act(() => void m.client.setQueryData(key, { ...before, owner: m.wallet.address }));
      expect(await screen.findByTestId("shop-own-item")).toBeInTheDocument();
      if (back) {
        act(() => void m.client.setQueryData(key, before));
        expect(await screen.findByRole("dialog", { name: "Sending your offer" })).toBeInTheDocument();
      }
      await act(async () => {
        answer(10n ** 20n);
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(screen.queryByRole("dialog", { name: "Offer sent!" })).toBeNull();
      if (back) expect(screen.getByText("This offer changed before it was signed. Nothing was sent.")).toBeInTheDocument();
      m.untouched();
      expect(m.wallet.signed).toHaveLength(0);
    });

    it("closes for good when offers stop being open to the account, and sends nothing more", async () => {
      const offers = (on: boolean) => act(() => primeRemoteFlags({ [`dapps-${REMOTE_FLAG.marketplaceFeatures}`]: on }));
      offers(true);
      onTestFinished(() => primeRemoteFlags(null));
      const m = mount({ path, marketplace: null });
      await open();
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      // Offers close in the same moment as the click, before the balance checked again has answered.
      fireEvent.click(send());
      offers(false);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Make an offer" })).toBeNull());
      offers(true);
      await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      expect(screen.queryByRole("dialog", { name: "Offer sent!" })).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Make an offer" })).toBeNull();
      m.untouched();
    });
  });

  it("stops an offer when the wallet moves to another account during the balance check, and starts over for that one", async () => {
    const m = mount();
    const other = fakeWallet({ key: `0x${"2".repeat(64)}` });
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    let answer!: (wei: bigint) => void;
    const check = vi.spyOn(m.client, "fetchQuery").mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
    onTestFinished(() => check.mockRestore());
    fireEvent.click(send());
    await waitFor(() => expect(check).toHaveBeenCalledOnce());
    act(() => m.setHost({ identity: testIdentity(other.address), provider: () => other }));
    await waitFor(() => expect(screen.getByLabelText("Offer amount")).toHaveValue(""));
    await act(async () => {
      answer(10n ** 20n);
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.queryByRole("dialog", { name: "Offer sent!" })).toBeNull();
    expect(screen.getByLabelText("Offer amount")).toHaveValue("");
    m.untouched();
    expect([...m.wallet.signed, ...other.signed]).toHaveLength(0);
  });

  describe("in dollars", () => {
    const creditsItem: FakeRoute = {
      method: "GET",
      path: /^\/v3\/catalog\/items$/,
      // A Credits price: `price` is five dollars in wei, not five MANA.
      reply: () => ({ body: { data: [{ ...catalogued, isOnSale: true, price: "5000000000000000000", priceCredits: 50 }], total: 1 } }),
    };
    const dialog = () => screen.getByRole("dialog", { name: "Make an offer" });

    it("shows an item priced in Credits in Credits, never its dollars as MANA", async () => {
      mount({ path: `${ITEM}/bid`, items: creditsItem });
      await screen.findByLabelText("Offer amount");
      expect(dialog()).toHaveTextContent(/50\s*Credits/);
      expect(dialog()).not.toHaveTextContent(/\b5\s*MANA/);
      expect(dialog()).not.toHaveTextContent("$");
    });

    it("says what the typed MANA is worth at the marketplace's rate, as it is typed", async () => {
      const m = mount({ path: `${ITEM}/bid`, items: creditsItem });
      const field = await screen.findByLabelText("Offer amount");
      act(() => void m.client.setQueryData(manaRateQueryOptions().queryKey, RATE));
      expect(field).not.toHaveAccessibleDescription(/\$/);
      await type("10");
      expect(field).toHaveAccessibleDescription("≈ $5.00");
      await type("2.5");
      expect(field).toHaveAccessibleDescription("≈ $1.25");
      await type("2,5");
      expect(field).not.toHaveAccessibleDescription(/\$/);
    });

    it("takes the offer without it while the rate can't be read", async () => {
      const m = mount();
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      expect(screen.getByLabelText("Offer amount")).not.toHaveAccessibleDescription(/\$/);
      fireEvent.click(send());
      expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      expect(m.posted).toHaveLength(1);
    });
  });

  it("keeps a cleared date empty, asks for one, and takes the first day that is still ahead", async () => {
    const m = mount();
    const date = () => screen.getByLabelText("Expiration date");
    const local = (days: number) => {
      const day = new Date(FIXTURE_NOW);
      day.setDate(day.getDate() + days);
      return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")].join("-");
    };
    await type("2.5");
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.change(date(), { target: { value: "" } });
    expect(date()).toHaveValue("");
    expect(screen.getByText("Choose an expiration date.")).toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.submit(form());
    fireEvent.change(date(), { target: { value: local(0) } });
    expect(screen.getByText("Choose a date after today.")).toBeInTheDocument();
    expect(send()).toBeDisabled();
    m.untouched();
    expect(date()).toHaveAttribute("min", local(1));
    const last = date().getAttribute("max")!;
    expect([local(728), local(729)]).toContain(last);
    fireEvent.change(date(), { target: { value: local(731) } });
    expect(screen.getByText(`Choose a date up to ${formatDate(dateInputMs(last))}.`)).toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.submit(form());
    m.untouched();
    fireEvent.change(date(), { target: { value: last } });
    expect(send()).toBeEnabled();
    fireEvent.change(date(), { target: { value: local(1) } });
    expect(send()).toBeEnabled();
    fireEvent.click(send());
    expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
    expect(m.posted[0]).toMatchObject({ checks: { expiration: new Date(`${local(1)}T23:59:59`).getTime() } });
  });

  describe("and the offers already there", () => {
    const bids = (reply: (url: URL) => unknown): FakeRoute => ({ method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => reply(url) as never });
    const page = (results: unknown[], total = results.length) => ({ body: { ok: true, data: { results, total, page: 0, pages: 1, limit: 100 } } });
    const bidOf = (bidder: string, id: string) => ({ ...MADE_BIDS[0]!, id, bidder, contractAddress: BOOK.collection, tokenId: "77", price: MANA("2.5") });

    /** An on-chain bid of the old Bid contract, which the Shop takes a signed offer beside. */
    const onChain = (bidder: string, id: string) => ({ ...LEGACY_BID_ROW, id, bidder, tokenId: "77", price: MANA(1) });
    const own = (...rows: ((bidder: string) => unknown)[]) => bids((url) => (url.searchParams.get("bidder") && url.searchParams.has("contractAddress") ? page(rows.map((row) => row(url.searchParams.get("bidder")!))) : page([])));
    const HAS_ONE = "You already have an offer on this";
    const REFUSED: FakeRoute = { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status: 409, body: { ok: false, message: "There is already a bid with the same parameters" } }) };

    it("finds an open offer that the first hundred don't reach, asking only for this account's", async () => {
      const m = mount({
        bids: bids((url) => (url.searchParams.get("bidder") ? page([bidOf(url.searchParams.get("bidder")!, "mine")]) : page(Array.from({ length: 100 }, (_, i) => bidOf(BOOK.buyer, `other-${i}`)), 101))),
      });
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
      const asked = m.shop.requests.filter((request) => request.url.pathname.endsWith("/v1/bids") && request.url.searchParams.get("bidder") && request.url.searchParams.get("tokenId"));
      expect(asked.map((request) => request.url.searchParams.get("bidder"))).toEqual([m.wallet.address.toLowerCase()]);
    });

    it.each([
      ["an email account", undefined],
      ["a wallet", "web3" as const],
    ])("shows %s its open offer with a way to cancel it, in place of the form", async (_, who) => {
      const m = mount({ who, bids: own((bidder) => bidOf(bidder, "mine")) });
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: "Make an offer" })).toHaveTextContent(/2\.5.*, until .+\. To make another one, cancel it first or let it expire\./);
      expect(screen.queryByLabelText("Offer amount")).toBeNull();
      expect(screen.queryByRole("button", { name: SEND })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Cancel it" }));
      expect(await screen.findByTestId("shop-cancel-offer")).toHaveTextContent("Glow Visor");
      fireEvent.click(await screen.findByRole("button", { name: "Keep offer" }));
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
      m.untouched();
      expect(m.wallet.signed).toHaveLength(0);
    });

    it("takes an offer beside a bid of the old Bid contract, and says that it doesn't replace it", async () => {
      const m = mount({ bids: own((bidder) => onChain(bidder, "old")) });
      expect(await screen.findByText(/You already have a bid on this item/)).toHaveTextContent("A new bid does not replace it");
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      expect(m.posted).toHaveLength(1);
    });

    it("finds the signed offer behind a newer bid of the old Bid contract", async () => {
      mount({ bids: own((bidder) => onChain(bidder, "old"), (bidder) => bidOf(bidder, "mine")) });
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
    });

    it("takes an offer on an item while there is one on a copy of it, and none while there is one on the item", async () => {
      let on: { tokenId?: string } = { tokenId: "77" };
      const m = mount({ path: `${ITEM}/bid`, bids: own((bidder) => ({ ...bidOf(bidder, "mine"), itemId: "7", tokenId: undefined, ...on })) });
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      on = {};
      await act(() => m.client.refetchQueries({ queryKey: ["bids-by-asset"] }));
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
    });

    it("waits for them before an offer can go out", async () => {
      let answer!: () => void;
      const read = new Promise<void>((resolve) => { answer = resolve; });
      const m = mount({ bids: bids(async (url) => (url.searchParams.has("tokenId") ? read.then(() => page([])) : page([]))) });
      await type("2.5");
      expect(await screen.findByText("Checking your other open offers…")).toBeInTheDocument();
      expect(send()).toBeDisabled();
      fireEvent.submit(form());
      m.untouched();
      answer();
      await waitFor(() => expect(send()).toBeEnabled());
    });

    it.each([
      ["fails", () => ({ status: 503, body: { ok: false } })],
      ["never answers", PENDING],
    ])("lets an offer go out when that read %s", async (_, reply) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: FIXTURE_NOW, shouldAdvanceTime: true });
      const m = mount({ bids: bids((url) => (url.searchParams.has("tokenId") ? reply() : page([]))) });
      await type("2.5");
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      expect(m.posted).toHaveLength(1);
    });

    it("asks the wallet for nothing when an offer on it went out elsewhere since they were read", async () => {
      let rows: ((bidder: string) => unknown)[] = [];
      const m = mount({ bids: bids((url) => own(...rows).reply({ url, body: null, headers: {} })) });
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      rows = [(bidder) => bidOf(bidder, "elsewhere")];
      fireEvent.click(send());
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
      m.untouched();
      expect(m.wallet.signed).toHaveLength(0);
      // It ended elsewhere: the form comes back without what was said about it.
      rows = [];
      await act(() => m.client.refetchQueries({ queryKey: ["bids-by-asset"] }));
      expect(await screen.findByLabelText("Offer amount")).toHaveValue("2.5");
      expect(screen.queryByText(/You already have an offer on this/)).toBeNull();
    });

    it("says that the Shop already has an offer the list didn't show, and shows it once it does", async () => {
      let rows: ((bidder: string) => unknown)[] = [];
      mount({ trades: [REFUSED], bids: bids((url) => own(...rows).reply({ url, body: null, headers: {} })) });
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      expect(await screen.findByText(/^You already have an offer on this\. To make another one, cancel it in My items first or let it expire\.$/)).toBeInTheDocument();
      expect(screen.queryByText(/same parameters/)).toBeNull();
      expect(screen.getByLabelText("Offer amount")).toHaveValue("2.5");
      rows = [(bidder) => bidOf(bidder, "late")];
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      expect(await screen.findByText(HAS_ONE)).toBeInTheDocument();
    });

    it("cancels it there, says that the Shop may still list it, and takes another once it doesn't", async () => {
      const wallet = fakeWallet();
      chain();
      const trade = await createBidTrade({ provider: wallet, review: reviewAttempt(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "77" }, priceWei: 25n * 10n ** 17n, expiresAtMs: Date.now() + 86_400_000 });
      let listed = true;
      const m = mount({
        wallet,
        trades: [{ method: "GET", path: /^\/v1\/trades\/bid-trade-b3$/, reply: () => ({ body: { ok: true, data: { ...trade, id: "bid-trade-b3", contract: MARKET } } }) }],
        bids: bids((url) => page(listed && url.searchParams.get("bidder") ? [{ ...bidOf(wallet.address, "b3"), tradeContractAddress: MARKET, expiresAt: trade.checks.expiration }] : [])),
      });
      fireEvent.click(await screen.findByRole("button", { name: "Cancel it" }));
      fireEvent.click(within(await screen.findByTestId("shop-cancel-offer-confirm")).getByRole("button", { name: "Cancel offer" }));
      fireEvent.click(within(await screen.findByTestId("shop-cancel-offer-done")).getByRole("button", { name: "Done" }));
      expect(relayed).toHaveLength(1);
      expect(await screen.findByText("Your offer was cancelled")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Cancel it" })).toBeNull();
      const again = () => fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      again();
      await act(async () => {});
      expect(screen.getByText("Your offer was cancelled")).toBeInTheDocument();
      listed = false;
      again();
      await type("4");
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      expect(m.posted.map((sent) => sent.sent[0]!.amount)).toEqual([MANA(4)]);
    });

    it("keeps saying that the offer was sent once the list has it", async () => {
      const m = mount({ bids: bids((url) => page(url.searchParams.has("contractAddress") && m.posted.length > 0 ? [bidOf(m.wallet.address, "just-sent")] : [])) });
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      await act(() => m.client.refetchQueries({ queryKey: ["bids-by-asset"] }));
      expect(m.client.getQueriesData<{ total: number }>({ queryKey: ["bids-by-asset"] }).map(([, data]) => data?.total)).toEqual([1]);
      expect(screen.getByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      expect(screen.queryByText(HAS_ONE)).toBeNull();
    });

    it("says that its cancellation isn't confirmed yet, and doesn't offer to send it again", async () => {
      const m = mount({ bids: own((bidder) => bidOf(bidder, "mine")) });
      await screen.findByText(HAS_ONE);
      act(() => void reserveOfferCancel(offerKey(bidOf(m.wallet.address, "mine"))));
      expect(await screen.findByText("Your offer is being cancelled")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Cancel it" })).toBeNull();
    });

    it("doesn't take an offer on token 0 for one on item 0 of the same collection", async () => {
      const zero = nftRow({ tokenId: "0", itemId: "0", name: "Glow Visor", owner: BOOK.reseller });
      const m = mount({
        path: `/shop/token/${BOOK.collection}/0/bid`,
        tokens: tokenOf(zero),
        items: { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [{ ...catalogued, itemId: "0", name: "Item Zero" }], total: 1 } }) },
        bids: bids((url) => (url.searchParams.get("tokenId") ? page([bidOf(m.wallet.address, "on-token")]) : PENDING())),
      });
      expect(await screen.findByText(/You already have a bid on this item/)).toBeInTheDocument();
      await act(() => m.router.navigate(`/shop/item/${BOOK.collection}/0/bid`));
      await screen.findByRole("form", { name: "Offer on Item Zero" });
      expect(screen.queryByText(/You already have/)).toBeNull();
    });

    describe("and the MANA they take together", () => {
      /** The account's other open offers, of these many MANA each. */
      const others = (...whole: number[]) => bids((url) => (url.searchParams.get("bidder") && !url.searchParams.get("tokenId") ? page(whole.map((n, i) => ({ ...bidOf(url.searchParams.get("bidder")!, `other-${i}`), tokenId: `${78 + i}`, price: MANA(n), tradeContractAddress: MARKET }))) : page([])));
      const APPROVES = /Sending it also lets/;
      const BEYOND = /Your open offers add up to/;

      it("says before it is sent what it approves for all of them, who takes it and where, and approves exactly that", async () => {
        const m = mount({ balance: 2000n * 10n ** 18n, bids: others(1500) });
        await type("2.5");
        await waitFor(() => expect(send()).toBeEnabled());
        expect(send()).toHaveAccessibleDescription(/lets Decentraland Marketplace V3 take up to 1,502.5 MANA on Polygon: 2.5 for this offer and 1,500 for your other open offers\. It's one approval for all of them, and it stays even if this offer isn't sent\./);
        expect(screen.getByRole("link", { name: /Decentraland Marketplace V3/ })).toHaveAttribute("href", `https://polygonscan.com/address/${MARKET}`);
        expect(screen.queryByText(BEYOND)).toBeNull();
        m.untouched();
        fireEvent.click(send());
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        const approval = decodeFunctionData({ abi: ERC20_ABI, data: decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]! }).args![1] as Hex });
        expect(approval.args![1]).toBe(15025n * 10n ** 17n);
        expect(m.posted.map((trade) => trade.sent[0]!.amount)).toEqual(["2500000000000000000"]);
      });

      it("says what a first offer approves", async () => {
        mount();
        await type("2.5");
        expect(await screen.findByText(APPROVES)).toHaveTextContent("take up to 2.5 MANA on Polygon. The approval stays even if this offer isn't sent.");
      });

      it("says nothing of an approval the allowance makes needless, nor asks for one", async () => {
        const m = mount({ allowance: 110n * 10n ** 18n, bids: others(100) });
        await type("2.5");
        await waitFor(() => expect(send()).toBeEnabled());
        expect(screen.queryByText(APPROVES)).toBeNull();
        fireEvent.click(send());
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(relayed).toHaveLength(0);
        expect(m.posted).toHaveLength(1);
      });

      it("warns that they add up to more than the balance, with where to get MANA, and still sends the offer", async () => {
        const m = mount({ balance: 150n * 10n ** 18n, bids: others(60, 40) });
        await type("50");
        await waitFor(() => expect(send()).toBeEnabled());
        expect(screen.queryByText(BEYOND)).toBeNull();
        await type("80");
        expect(await screen.findByText(BEYOND)).toHaveTextContent("Your open offers add up to 180 MANA and you have 150. If one is accepted, you may need to add MANA for the others.");
        expect(send()).toHaveAccessibleDescription(BEYOND);
        expect(screen.getByRole("link", { name: /Get MANA/ })).toHaveAttribute("href", "/account/wallets");
        fireEvent.click(send());
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(m.posted.map((trade) => trade.sent[0]!.amount)).toEqual([(80n * 10n ** 18n).toString()]);
      });

      it("says about how much, when either has more than two decimals", async () => {
        mount({ balance: 150_123_456_789_012_345_678n, bids: others(100) });
        await type("80.001");
        expect(await screen.findByText(BEYOND)).toHaveTextContent("add up to about 180.01 MANA and you have about 150.12.");
      });

      it("shows the warning and sends nothing when the balance fell under them since it was read", async () => {
        let held = 200n * 10n ** 18n;
        const m = mount({ balance: () => held, bids: others(100) });
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        held = 150n * 10n ** 18n;
        fireEvent.click(send());
        expect(await screen.findByText(/Your open offers now add up to more than your MANA, so nothing was sent/)).toBeInTheDocument();
        expect(screen.getByText(BEYOND)).toHaveTextContent("180 MANA and you have 150");
        m.untouched();
        await waitFor(() => expect(send()).toBeEnabled());
      });

      it("shows the new total and sends nothing when another offer went out since it was read", async () => {
        let open = [100];
        const m = mount({ balance: 1000n * 10n ** 18n, bids: bids((url) => others(...open).reply({ url, body: null, headers: {} })) });
        await type("80");
        expect(await screen.findByText(APPROVES)).toHaveTextContent("180 MANA");
        await waitFor(() => expect(send()).toBeEnabled());
        open = [100, 20];
        fireEvent.click(send());
        expect(await screen.findByText(/Your open offers or your MANA authorization changed, so nothing was sent/)).toBeInTheDocument();
        expect(screen.getByText(APPROVES)).toHaveTextContent("200 MANA on Polygon: 80 for this offer and 120");
        m.untouched();
        fireEvent.click(send());
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(m.posted).toHaveLength(1);
      });

      it("sends nothing while another offer is going out, and doesn't read the offers again for it", async () => {
        let reads = 0;
        const m = mount({ balance: 1000n * 10n ** 18n, bids: bids((url) => (url.searchParams.get("bidder") && !url.searchParams.get("tokenId") && reads++, others(100).reply({ url, body: null, headers: {} }))) });
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        const before = reads;
        const request = vi.spyOn(navigator.locks, "request").mockImplementation((async (_name: string, _options: LockOptions, run: LockGrantedCallback<unknown>) => run(null)) as never);
        fireEvent.click(send());
        expect(await screen.findByText(/Another of your offers is still being sent, so this one wasn't sent/)).toHaveTextContent("still waiting for you to confirm it");
        expect(reads).toBe(before);
        m.untouched();
        request.mockRestore();
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
      });

      it("holds the offer while they can't be read, and reads them again when asked", async () => {
        let down = true;
        const m = mount({ bids: bids((url) => (down && url.searchParams.get("bidder") && !url.searchParams.get("tokenId") ? { status: 503, body: { ok: false } } : page([]))) });
        await type("2.5");
        expect(await screen.findByText(/couldn't check your other open offers/)).toBeInTheDocument();
        expect(send()).toBeDisabled();
        fireEvent.submit(form());
        m.untouched();
        down = false;
        fireEvent.click(within(screen.getByRole("dialog", { name: "Make an offer" })).getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(send()).toBeEnabled());
      });

      it.each<[string, "web3" | undefined, string]>([
        ["says that the wallet is on another account", "web3", "Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it."],
        ["asks an email account for no switch of wallet", undefined, "Your sign-in changed before the offer was sent, so it wasn't. Try again."],
      ])("%s when it moves after the approval, and signs no offer", async (_, who, says) => {
        vi.mocked(reportShopFailure).mockClear();
        const m = mount({ who, balance: 1000n * 10n ** 18n, allowance: granted, bids: others(100) });
        const request = m.wallet.request.bind(m.wallet);
        vi.spyOn(m.wallet, "request").mockImplementation(async (args) => (relayed.length > 0 && /^eth_(requestA|a)ccounts$/.test(args.method) ? [BOOK.reseller] : request(args)));
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        if (who) {
          fireEvent.click(screen.getByRole("button", { name: "Authorize" }));
          fireEvent.click(await screen.findByRole("button", { name: "Sign offer" }));
        }
        expect(await screen.findByText(says)).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
        expect(m.wallet.signed.map((data) => (data as { primaryType: string }).primaryType)).toEqual(["MetaTransaction"]);
        expect(m.posted).toHaveLength(0);
        await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
        expect(failureProperties(vi.mocked(reportShopFailure).mock.calls[0]![0])).toMatchObject({ flow: "make_offer", reason: "account_changed" });
      });

      it("says that an email account's sign-in ended, and not that it changed, when that is why its wallet refuses", async () => {
        const ENDED = "Your sign-in has ended. Sign in again.";
        const m = mount({ balance: 1000n * 10n ** 18n, bids: others(100) });
        act(() => m.setHost({ walletKind: "managed" }));
        const request = m.wallet.request.bind(m.wallet);
        vi.spyOn(m.wallet, "request").mockImplementation(async (args) => {
          if (args.method === "eth_signTypedData_v4") throw new WalletSignInEndedError(ENDED);
          return request(args);
        });
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        expect((await screen.findByText(ENDED)).closest("[role=alert]")).toHaveAttribute("data-tone", "error");
        m.untouched();
      });

      it("says that an email account's authorization may still go through when the relay's answer was lost, and nothing of a wallet", async () => {
        const m = mount({ balance: 1000n * 10n ** 18n, bids: others(100) });
        act(() => m.setHost({ walletKind: "managed" }));
        const before = globalThis.fetch;
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
          if (String(url).endsWith("/transactions")) throw new TypeError("Failed to fetch");
          return before(url, init);
        }) as typeof fetch;
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        expect(await screen.findByText("We couldn't confirm whether the transaction went through. It may still complete, so check before trying again.")).toBeInTheDocument();
        expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet|Failed to fetch/i);
        expect([m.wallet.signed.length, m.wallet.sent.length, m.posted.length]).toEqual([1, 0, 0]);
      });

      it("says the approval stays when the offer after it is declined", async () => {
        vi.mocked(reportShopFailure).mockClear();
        const m = mount({ balance: 1000n * 10n ** 18n, bids: others(100) });
        const request = m.wallet.request.bind(m.wallet);
        vi.spyOn(m.wallet, "request").mockImplementation(async (args) => {
          if (args.method === "eth_signTypedData_v4" && String((args.params as unknown[])[1]).includes('"primaryType":"Trade"')) throw Object.assign(new Error("declined"), { code: 4001 });
          return request(args);
        });
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        expect(await screen.findByText("You didn't sign the offer, so it wasn't sent. The authorization stays.")).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
        expect(m.posted).toHaveLength(0);
        // Reported as the user's own decline, not as an unknown failure.
        await waitFor(() => expect(reportShopFailure).toHaveBeenCalledTimes(1));
        expect(failureProperties(vi.mocked(reportShopFailure).mock.calls[0]![0])).toMatchObject({ flow: "make_offer", reason: "user_rejected", error_code: "4001" });
      });
    });

    describe("and a wallet, which authorizes them and signs on a press for each", () => {
      const others = (...whole: number[]) => bids((url) => (url.searchParams.get("bidder") && !url.searchParams.get("tokenId") ? page(whole.map((n, i) => ({ ...bidOf(url.searchParams.get("bidder")!, `other-${i}`), tokenId: `${78 + i}`, price: MANA(n), tradeContractAddress: MARKET }))) : page([])));
      const WHOLE = 10n ** 18n;
      const press = (name: "Authorize" | "Sign offer") => fireEvent.click(screen.getByRole("button", { name }));
      const complete = () => screen.getByRole("dialog", { name: "Complete your offer" });
      const signedKinds = (m: ReturnType<typeof mount>) => m.wallet.signed.map((data) => (data as { primaryType: string }).primaryType);
      /** 80 MANA beside an open offer of 100, sent from the form. */
      const start = async (opts: Parameters<typeof mount>[0] = {}) => {
        const m = mount({ who: "web3", balance: 1000n * WHOLE, allowance: granted, bids: others(100), ...opts });
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        return m;
      };
      const authorized = async (opts?: Parameters<typeof mount>[0]) => {
        const m = await start(opts);
        press("Authorize");
        await screen.findByRole("button", { name: "Sign offer" });
        return m;
      };

      it("says what it authorizes for all of them, approves exactly that, and then signs the offer alone", async () => {
        const m = await start();
        expect(complete()).toHaveTextContent("Only what your offers needUp to 180 MANA: 80 for this offer and 100 for your other open offers. You can change it anytime in Settings.");
        expect(within(complete()).getByRole("link", { name: /^Settings/ })).toHaveAttribute("href", "/shop/settings");
        m.untouched();
        press("Authorize");
        expect(await within(complete()).findByText(/It stays authorized even if you don't sign this offer/)).toBeInTheDocument();
        expect(granted()).toBe(180n * WHOLE);
        expect(m.posted).toHaveLength(0);
        press("Sign offer");
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(signedKinds(m)).toEqual(["MetaTransaction", "Trade"]);
        expect(relayed).toHaveLength(1);
        expect(m.posted.map((trade) => trade.sent[0]!.amount)).toEqual([(80n * WHOLE).toString()]);
      });

      it("stays in the form when the day chosen came before Send offer", async () => {
        const m = mount({ who: "web3", balance: 1000n * WHOLE, allowance: granted, bids: others(100) });
        await type("80");
        await waitFor(() => expect(send()).toBeEnabled());
        vi.setSystemTime(FIXTURE_NOW + 30 * 86_400_000);
        fireEvent.click(send());
        expect(screen.queryByRole("dialog", { name: "Complete your offer" })).toBeNull();
        expect(screen.getByText("Choose a date after today.")).toBeInTheDocument();
        m.untouched();
      });

      describe("when the relay doesn't cover the authorization", () => {
        const answers = (body: object, status = 503) => {
          const before = globalThis.fetch;
          let posts = 0;
          globalThis.fetch = (async (url: string, init?: RequestInit) => {
            if (!String(url).endsWith("/transactions")) return before(url, init);
            posts++;
            return new Response(JSON.stringify({ ok: false, ...body }), { status });
          }) as typeof fetch;
          return () => posts;
        };

        it("asks before its owner pays for it, approves exactly what was shown, and then signs the offer", async () => {
          let sent = (): number => 0;
          const m = await start({ allowance: () => (sent() ? 180n * WHOLE : 0n) });
          sent = () => m.wallet.sent.length;
          const posts = answers({ code: "high_congestion", not_sent: true });
          press("Authorize");
          const pays = await screen.findByTestId("shop-offer-pays");
          expect(pays).toHaveTextContent("Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent. You can wait, or send it now from your wallet and pay the network fee.");
          expect(pays).toHaveTextContent("This only authorizes your MANA. You sign the offer in the next step.");
          expect(screen.getByTestId("shop-offer-pays-fee")).toHaveTextContent("POL for the network fee");
          expect([posts(), m.wallet.sent.length]).toEqual([1, 0]);
          await payTheFee(pays);
          fireEvent.click(await screen.findByRole("button", { name: "Sign offer" }));
          expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
          expect(decodeFunctionData({ abi: ERC20_ABI, data: m.wallet.sent[0]!.data as Hex })).toMatchObject({ functionName: "approve", args: [expect.stringMatching(new RegExp(MARKET, "i")), 180n * WHOLE] });
          expect([posts(), m.wallet.sent.length, m.posted.length]).toEqual([1, 1, 1]);
        });

        it("approves again over a try that may still go through only once its owner is warned and chooses to", async () => {
          const m = await start();
          const posts = answers({ code: "high_congestion", not_sent: true });
          press("Authorize");
          const pays = await screen.findByTestId("shop-offer-pays");
          m.wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
          await payTheFee(pays);
          expect(await screen.findByText(/^We couldn't confirm whether the transaction went through\./)).toBeInTheDocument();
          fireEvent.click(await screen.findByRole("button", { name: "Authorize" }));
          const warned = await screen.findByTestId("shop-offer-warned");
          expect(warned).toHaveTextContent("We couldn't confirm your last try. It may still go through, so wait a few minutes before you try again.");
          expect([posts(), m.wallet.sent.length]).toEqual([1, 0]);
          fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
          expect(await screen.findByTestId("shop-offer-pays")).toHaveTextContent("you may pay the network fee twice.");
          expect([posts(), m.wallet.sent.length]).toEqual([2, 0]);
        });

        it("says that it may still go through when the relay's answer was lost, and asks again only at the same nonce, where one of the two can run", async () => {
          const m = await start();
          const before = globalThis.fetch;
          let posts = 0;
          globalThis.fetch = (async (url: string, init?: RequestInit) => {
            if (!String(url).endsWith("/transactions")) return before(url, init);
            posts++;
            throw new TypeError("Failed to fetch");
          }) as typeof fetch;
          press("Authorize");
          expect(await screen.findByText("We couldn't confirm whether the transaction went through. It may still complete, so check before trying again.")).toBeInTheDocument();
          expect(screen.queryByTestId("shop-offer-pays")).toBeNull();
          expect([posts, m.wallet.signed.length]).toEqual([1, 1]);
          globalThis.fetch = before;
          press("Authorize");
          expect(await screen.findByRole("button", { name: "Sign offer" })).toBeInTheDocument();
          const nonces = m.wallet.signed.map((data) => (data as { message: { nonce: unknown } }).message.nonce);
          expect(nonces[1]).toEqual(nonces[0]);
          expect([m.wallet.signed.length, m.wallet.sent.length, m.posted.length]).toEqual([2, 0, 0]);
        });

        it("goes back to the form, with nothing sent, when the other open offers changed after it was turned down", async () => {
          let open = [100];
          const m = await start({ bids: { method: "GET", path: /^\/v1\/bids$/, reply: (request) => others(...open).reply(request) } });
          answers({ code: "high_congestion", not_sent: true });
          press("Authorize");
          const pays = await screen.findByTestId("shop-offer-pays");
          open = [100, 50];
          await act(() => m.client.refetchQueries({ queryKey: ["offer-allowance"] }));
          await payTheFee(pays);
          expect(await screen.findByRole("form", { name: /^Offer on/ })).toBeInTheDocument();
          expect(screen.queryByTestId("shop-offer-pays")).toBeNull();
          expect(m.wallet.sent).toHaveLength(0);
        });

        it.each([
          ["the relay doesn't say that it sent nothing", { code: "high_congestion" }, 503],
          ["it only asks to wait", { code: "rate_limited", not_sent: true }, 429],
        ])("never offers it when %s", async (_, body, status) => {
          const m = await start();
          answers(body, status);
          press("Authorize");
          expect(await within(complete()).findByRole("alert")).toBeInTheDocument();
          expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
          expect(m.wallet.sent).toHaveLength(0);
        });

        it.each([
          ["to try again later when it says that it would fail", { code: "invalid_transaction", message: "execution reverted", not_sent: true }, /^This can't be done right now, and nothing was sent\. Try again later\.$/],
          ["that it can't tell when it doesn't say that it sent nothing", { code: "invalid_transaction", message: "execution reverted" }, /^We couldn't confirm whether the transaction went through\./],
        ])("tells an email account %s", async (_, body, says) => {
          const m = await start();
          act(() => m.setHost({ walletKind: "managed" }));
          answers(body, 400);
          press("Authorize");
          expect((await within(complete()).findByRole("alert")).textContent).toMatch(says);
          expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
          expect(m.wallet.sent).toHaveLength(0);
        });
      });

      it("goes straight to the signature when they are authorized already", async () => {
        const m = await start({ allowance: 180n * WHOLE });
        expect(screen.queryByRole("dialog", { name: "Complete your offer" })).toBeNull();
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(signedKinds(m)).toEqual(["Trade"]);
        expect(relayed).toHaveLength(0);
      });

      it("authorizes once for two clicks at once", async () => {
        const m = await start();
        const button = screen.getByRole("button", { name: "Authorize" });
        act(() => {
          button.click();
          button.click();
        });
        expect(await screen.findByRole("button", { name: "Sign offer" })).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
      });

      it.each([
        ["Authorize", "MetaTransaction", /declined|cancelled|rejected/i, 0],
        ["Sign offer", "Trade", "You didn't sign the offer, so it wasn't sent. The authorization stays.", 1],
      ] as const)("stays on its step when the wallet declines %s, and goes on with the next press", async (step, primaryType, says, out) => {
        const m = await start();
        const request = m.wallet.request.bind(m.wallet);
        let declines = true;
        vi.spyOn(m.wallet, "request").mockImplementation(async (args) => {
          if (declines && args.method === "eth_signTypedData_v4" && String((args.params as unknown[])[1]).includes(`"primaryType":"${primaryType}"`)) throw Object.assign(new Error("declined"), { code: 4001 });
          return request(args);
        });
        press("Authorize");
        if (step === "Sign offer") fireEvent.click(await screen.findByRole("button", { name: step }));
        expect(await within(complete()).findByText(says)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: step })).toBeEnabled();
        expect([relayed.length, m.posted.length]).toEqual([out, 0]);
        declines = false;
        press(step);
        if (step === "Authorize") fireEvent.click(await screen.findByRole("button", { name: "Sign offer" }));
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect([relayed.length, m.posted.length]).toEqual([1, 1]);
      });

      it("asks for nothing twice while the first one is still confirming, and goes on once it is in", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
        let mined = false;
        const m = await start({ pending: () => !mined, allowance: () => (mined ? granted() : 0n) });
        press("Authorize");
        await waitFor(() => expect(relayed).toHaveLength(1));
        await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
        expect(await within(complete()).findByText("Your MANA authorization is still confirming on Polygon. Press Authorize again in a moment to check it.")).toBeInTheDocument();
        press("Authorize");
        await act(() => vi.advanceTimersByTimeAsync(60_000));
        expect(await within(complete()).findByText(/still confirming on Polygon/)).toBeInTheDocument();
        mined = true;
        press("Authorize");
        expect(await screen.findByRole("button", { name: "Sign offer" })).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
      });

      it("stays on its step when what it covers can't be read while it confirms, and Authorize reads it again", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
        let [mined, down] = [false, false];
        /** The reads on their way, until each is let go. */
        let held: (() => void)[] | null = null;
        const answer = others(100);
        const m = await start({
          pending: () => !mined,
          allowance: () => (mined ? granted() : 0n),
          bids: {
            ...answer,
            reply: async (request) => {
              if (held) await new Promise<void>((go) => held!.push(go));
              return down ? { status: 503, body: { ok: false } } : answer.reply(request);
            },
          },
        });
        press("Authorize");
        await waitFor(() => expect(relayed).toHaveLength(1));
        down = true;
        await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
        const says = "Your MANA authorization is still confirming on Polygon. Press Authorize again in a moment to check it.";
        expect(await within(complete()).findByText(says)).toBeInTheDocument();
        await waitFor(() => expect(m.client.getQueryCache().findAll({ queryKey: ["offer-terms"] }).map((q) => q.state.status)).toEqual(["error"]));
        await act(() => vi.advanceTimersByTimeAsync(20));
        // What it asked for stays on screen, with the way to check it.
        expect(complete()).toHaveTextContent("Up to 180 MANA: 80 for this offer and 100 for your other open offers.");
        expect(within(complete()).getByText(says)).toBeInTheDocument();
        const again = async () => {
          held = [];
          press("Authorize");
          expect(await within(complete()).findByText("Checking your MANA authorization…")).toBeInTheDocument();
          expect(within(complete()).queryByText(says)).toBeNull();
          await waitFor(() => expect(held).toHaveLength(1));
          const [go] = held;
          held = null;
          go!();
        };
        await again();
        expect(await within(complete()).findByText(says)).toBeInTheDocument();
        // Read again once it is in, it goes on to the signature.
        [mined, down] = [true, false];
        await again();
        expect(await screen.findByRole("button", { name: "Sign offer" })).toBeEnabled();
        expect(relayed).toHaveLength(1);
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
      });

      const CONFIRMING = "Your MANA authorization is still confirming on Polygon. Press Authorize again in a moment to check it.";
      /** An offer whose authorization went out and was still confirming when its wait ran out. */
      const confirming = async (opts: Parameters<typeof mount>[0] = {}) => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
        const m = await start({ pending: () => true, allowance: 0n, ...opts });
        press("Authorize");
        await waitFor(() => expect(relayed).toHaveLength(1));
        await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
        await within(complete()).findByText(CONFIRMING);
        return m;
      };
      const failTerms = (state: { down: boolean }) => {
        const answer = others(100);
        return { ...answer, reply: (request: Parameters<typeof answer.reply>[0]) => (state.down ? { status: 503, body: { ok: false } } : answer.reply(request)) };
      };

      /** What the offer covers read again, without an answer, as the dialog then shows it. */
      const unreadTerms = async (m: Awaited<ReturnType<typeof confirming>>, state: { down: boolean }) => {
        state.down = true;
        await act(() => m.client.refetchQueries({ queryKey: ["offer-terms"] }));
        await act(() => vi.advanceTimersByTimeAsync(20));
        expect(m.client.getQueryCache().findAll({ queryKey: ["offer-terms"] }).map((q) => q.state.status)).toEqual(["error"]);
        expect(within(complete()).getByText(CONFIRMING)).toBeInTheDocument();
      };

      it("stays on its step, for the new amounts, when the open offers changed while it confirms", async () => {
        let open: number[] = [100];
        const m = await confirming({ bids: { ...others(100), reply: (request) => others(...open).reply(request) } });
        open = [100, 50];
        press("Authorize");
        expect(await within(complete()).findByText(`${CONFIRMING} The offer wasn't sent.`)).toBeInTheDocument();
        expect(complete()).toHaveTextContent("Up to 230 MANA: 80 for this offer and 150 for your other open offers.");
        expect(screen.queryByText(/nothing was sent/i)).toBeNull();
        expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
        expect([relayed.length, m.posted.length]).toEqual([1, 0]);
      });

      it("stays on its step when the press that checks it can't read the balance, and never says that nothing was sent", async () => {
        let down = false;
        const m = await confirming({
          balance: () => {
            if (down) throw new Error("no answer");
            return 1000n * WHOLE;
          },
        });
        down = true;
        press("Authorize");
        await waitFor(() => expect(m.client.getQueryCache().findAll({ queryKey: ["mana-balance"] }).map((q) => q.state.status)).toContain("error"));
        expect(await within(complete()).findByText(CONFIRMING)).toBeInTheDocument();
        await act(() => vi.advanceTimersByTimeAsync(20));
        expect(within(complete()).getByText(CONFIRMING)).toBeInTheDocument();
        expect(screen.queryByText(/Nothing was sent/)).toBeNull();
        expect(screen.queryByLabelText("Offer amount")).toBeNull();
        expect(relayed).toHaveLength(1);
      });

      it.each([
        ["this offer", 50n, "You don't have enough MANA for this offer. The offer wasn't sent."],
        ["all of them", 100n, "Your open offers now add up to more than your MANA, so the offer wasn't sent. Check the amounts and send the offer again."],
      ])("says that the offer wasn't sent, not that nothing was, when the press that checks it finds too little MANA for %s", async (_, left, says) => {
        let held = 1000n;
        await confirming({ balance: () => held * WHOLE });
        held = left;
        press("Authorize");
        expect(await screen.findByLabelText("Offer amount")).toHaveValue("80");
        expect(screen.getByText(says)).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
      });

      it("goes back to the form when the balance is known to be short, whatever other read failed", async () => {
        const state = { down: false };
        let held = 1000n;
        const m = await confirming({ balance: () => held * WHOLE, bids: failTerms(state) });
        await unreadTerms(m, state);
        held = 50n;
        await act(() => m.client.refetchQueries({ queryKey: ["mana-balance"] }));
        expect(await screen.findByLabelText("Offer amount")).toHaveValue("80");
        expect(screen.getByText("You don't have enough MANA.")).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
      });

      it("asks for another date, and reads nothing, when the day chosen came before the press that reads it again", async () => {
        const state = { down: false };
        const m = await confirming({ bids: failTerms(state) });
        await unreadTerms(m, state);
        const reads = () => m.client.getQueryCache().findAll({ queryKey: ["offer-terms"] }).map((q) => q.state.errorUpdateCount);
        const before = reads();
        vi.setSystemTime(FIXTURE_NOW + 30 * 86_400_000);
        press("Authorize");
        expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
        await act(() => vi.advanceTimersByTimeAsync(20));
        expect(reads()).toEqual(before);
        expect(relayed).toHaveLength(1);
      });

      it("shows that it waits when it is read again offline, and goes on with the connection", async () => {
        onTestFinished(() => onlineManager.setOnline(true));
        const state = { down: false };
        const m = await confirming({ bids: failTerms(state) });
        await unreadTerms(m, state);
        state.down = false;
        onlineManager.setOnline(false);
        press("Authorize");
        expect(await within(complete()).findByText("Checking your MANA authorization…")).toBeInTheDocument();
        expect(within(complete()).queryByText(CONFIRMING)).toBeNull();
        act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(within(complete()).queryByText("Checking your MANA authorization…")).toBeNull());
        expect(screen.getByRole("button", { name: "Authorize" })).toBeEnabled();
        expect(relayed).toHaveLength(1);
      });

      it("stays on its step when the press that checks it can't read the open offers", async () => {
        const state = { down: false };
        const m = await confirming({ bids: failTerms(state) });
        state.down = true;
        press("Authorize");
        await waitFor(() => expect(m.client.getQueryCache().findAll({ queryKey: ["offer-terms"] }).map((q) => q.state.status)).toEqual(["error"]));
        await act(() => vi.advanceTimersByTimeAsync(20));
        expect(within(complete()).getByText(CONFIRMING)).toBeInTheDocument();
        expect(screen.queryByText(/couldn't check your other offers/)).toBeNull();
        expect(screen.queryByLabelText("Offer amount")).toBeNull();
        expect(relayed).toHaveLength(1);
      });

      it("keeps the form once it is back, whatever a later read says", async () => {
        let held: bigint | null = 1000n;
        const m = await confirming({
          balance: () => {
            if (held === null) throw new Error("no answer");
            return held * WHOLE;
          },
        });
        const reads = async (next: bigint | null) => {
          held = next;
          await act(() => m.client.refetchQueries({ queryKey: ["mana-balance"] }));
          await act(() => vi.advanceTimersByTimeAsync(20));
        };
        await reads(50n);
        expect(screen.getByLabelText("Offer amount")).toHaveValue("80");
        for (const next of [null, 1000n]) {
          await reads(next);
          expect(screen.getByLabelText("Offer amount")).toHaveValue("80");
          expect(screen.queryByRole("dialog", { name: "Complete your offer" })).toBeNull();
        }
        expect(relayed).toHaveLength(1);
      });

      it("counts one found confirmed by a read as authorized: Sign offer keeps its step when it can't read the balance", async () => {
        let [mined, down] = [false, false];
        const m = await confirming({
          pending: () => !mined,
          allowance: () => (mined ? granted() : 0n),
          balance: () => {
            if (down) throw new Error("no answer");
            return 1000n * WHOLE;
          },
        });
        mined = true;
        await act(() => m.client.refetchQueries({ queryKey: ["offer-terms"] }));
        await screen.findByRole("button", { name: "Sign offer" });
        down = true;
        for (const _ of [1, 2]) {
          press("Sign offer");
          expect(await within(complete()).findByText("We couldn't check your MANA balance. The offer wasn't sent.")).toBeInTheDocument();
          await act(() => vi.advanceTimersByTimeAsync(20));
          expect(screen.getByRole("button", { name: "Sign offer" })).toBeEnabled();
        }
        down = false;
        press("Sign offer");
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(signedKinds(m)).toEqual(["MetaTransaction", "Trade"]);
      });

      it("is over once another one is asked for: the form comes back when that one is declined and what it covers can't be read", async () => {
        let mined = false;
        const state = { down: false };
        // It got in, and what it allowed was taken back.
        const m = await confirming({ pending: () => !mined, bids: failTerms(state) });
        mined = true;
        const request = m.wallet.request.bind(m.wallet);
        vi.spyOn(m.wallet, "request").mockImplementation(async (args) => {
          if (args.method === "eth_signTypedData_v4") throw Object.assign(new Error("declined"), { code: 4001 });
          return request(args);
        });
        press("Authorize");
        expect(await within(complete()).findByText(/declined|cancelled|rejected/i)).toBeInTheDocument();
        state.down = true;
        await act(() => m.client.refetchQueries({ queryKey: ["offer-terms"] }));
        expect(await screen.findByLabelText("Offer amount")).toHaveValue("80");
        expect(relayed).toHaveLength(1);
      });

      const close = () => within(complete()).queryByRole("button", { name: "Close" });

      it("can't be closed once Authorize may ask the wallet", async () => {
        let stalls = false;
        await confirming({ balance: () => (stalls ? STALL : 1000n * WHOLE) });
        expect(close()).toBeEnabled();
        stalls = true;
        press("Authorize");
        expect(await within(complete()).findByText("Checking your MANA balance…")).toBeInTheDocument();
        expect(close()).toBeNull();
      });

      it("can be closed while it is only read again, as offline that may take long", async () => {
        onTestFinished(() => onlineManager.setOnline(true));
        const state = { down: false };
        const m = await confirming({ bids: failTerms(state) });
        await unreadTerms(m, state);
        onlineManager.setOnline(false);
        press("Authorize");
        await within(complete()).findByText("Checking your MANA authorization…");
        fireEvent.click(close()!);
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Complete your offer" })).toBeNull());
        expect(relayed).toHaveLength(1);
      });

      it("points to no Authorize in the form when the balance fell short while it confirms", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
        let held = 1000n;
        const m = await start({ pending: () => true, allowance: 0n, balance: () => held * WHOLE });
        press("Authorize");
        await waitFor(() => expect(relayed).toHaveLength(1));
        await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
        await within(complete()).findByText(/still confirming on Polygon/);
        held = 50n;
        await act(() => m.client.refetchQueries({ queryKey: ["mana-balance"] }));
        expect(await screen.findByLabelText("Offer amount")).toHaveValue("80");
        expect(screen.getByText("Your MANA authorization is still confirming on Polygon.")).toBeInTheDocument();
        expect(screen.queryByText(/Press Authorize/)).toBeNull();
        expect(relayed).toHaveLength(1);
      });

      it("goes back to the form, with the new total, when another offer went out after it was authorized", async () => {
        let open = [100];
        const m = await authorized({ bids: bids((url) => others(...open).reply({ url, body: null, headers: {} })) });
        open = [100, 20];
        press("Sign offer");
        expect(await screen.findByText("Your open offers or your MANA authorization changed, so the offer wasn't sent. Check the amounts and send the offer again.")).toBeInTheDocument();
        expect(screen.getByLabelText("Offer amount")).toHaveValue("80");
        await waitFor(() => expect(send()).toBeEnabled());
        fireEvent.click(send());
        expect(complete()).toHaveTextContent("Up to 200 MANA: 80 for this offer and 120 for your other open offers.");
        expect(screen.queryByText(/so the offer wasn't sent/)).toBeNull();
        press("Authorize");
        fireEvent.click(await screen.findByRole("button", { name: "Sign offer" }));
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(granted()).toBe(200n * WHOLE);
        expect(m.posted).toHaveLength(1);
      });

      it.each([
        ["still shows what was allowed before", () => 0n],
        ["fails", () => { throw new Error("no answer"); }],
      ])("signs on the terms it was authorized for when their read right after it %s", async (_, answer) => {
        // Once the approval is in, the dialog reads the terms again: that read alone gets `answer`, and the offer's own the truth.
        let reads = 0;
        const m = await start({ allowance: () => (relayed.length > 0 && reads++ === 0 ? answer() : granted()) });
        press("Authorize");
        await screen.findByRole("button", { name: "Sign offer" });
        await waitFor(() => expect(reads).toBe(1));
        press("Sign offer");
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(signedKinds(m)).toEqual(["MetaTransaction", "Trade"]);
        expect(relayed).toHaveLength(1);
      });

      it("never authorizes again on Sign offer: one taken back since goes back to the form", async () => {
        let taken = false;
        const m = await authorized({ allowance: () => (taken ? 0n : granted()) });
        taken = true;
        press("Sign offer");
        expect(await screen.findByText(/MANA authorization changed, so the offer wasn't sent/)).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
      });

      it.each([
        ["no longer covers the offer", 50n, "You don't have enough MANA for this offer. The offer wasn't sent."],
        ["no longer covers them all", 150n, "Your open offers now add up to more than your MANA, so the offer wasn't sent. Check the amounts and send the offer again."],
      ])("goes back to the form when the balance %s once it was authorized", async (_, left, says) => {
        let held = 1000n;
        const m = await authorized({ balance: () => held * WHOLE });
        held = left;
        press("Sign offer");
        expect(await screen.findByText(says)).toBeInTheDocument();
        expect(screen.getByLabelText("Offer amount")).toBeInTheDocument();
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
        expect(m.posted).toHaveLength(0);
      });

      it("signs with the warning it already gave, that they add up to more than the balance", async () => {
        const m = await authorized({ balance: 150n * WHOLE });
        press("Sign offer");
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(m.posted).toHaveLength(1);
      });

      it("goes back to the form, with its date, when the Shop refuses it for ending too late", async () => {
        const m = await authorized({ refuses: "the trade must expire within 730 days" });
        press("Sign offer");
        expect(await screen.findByText(/^That date is too far ahead\. Choose an earlier one, or check the date and time on this device\. The offer wasn't sent\.$/)).toBeInTheDocument();
        expect(screen.getByLabelText("Expiration date")).toBeInTheDocument();
        expect(screen.queryByText(/must expire within/)).toBeNull();
        expect(m.posted).toHaveLength(0);
      });

      it("goes back to the form when its date passes while the balance is read to sign it", async () => {
        let late = false;
        const m = await authorized({ balance: () => (late && void vi.setSystemTime(FIXTURE_NOW + 400 * 86_400_000), 1000n * WHOLE) });
        late = true;
        press("Sign offer");
        expect(await screen.findByText("The expiration date has already passed. The offer wasn't sent.")).toBeInTheDocument();
        expect(screen.getByText("Choose a date after today.")).toBeInTheDocument();
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
        expect(m.posted).toHaveLength(0);
      });

      it.each([
        ["Authorize", false],
        ["Sign offer", false],
        ["Authorize", true],
      ] as const)("goes back to the form from %s, and asks the wallet for nothing, when the day chosen comes while the balance is read (one still confirming: %s)", async (step, sent) => {
        let comes = false;
        const balance = () => {
          // Its end is still ahead.
          if (comes) vi.setSystemTime(FIXTURE_NOW + 30 * 86_400_000);
          return 1000n * WHOLE;
        };
        const m = sent ? await confirming({ balance }) : step === "Authorize" ? await start({ balance }) : await authorized({ balance });
        const before = [signedKinds(m), relayed.length];
        comes = true;
        press(step);
        expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
        expect(screen.getByLabelText("Offer amount")).toHaveValue("80");
        expect(screen.getByText(sent || step === "Sign offer" ? "The offer wasn't sent." : "Nothing was sent.")).toBeInTheDocument();
        expect(send()).toBeDisabled();
        expect([signedKinds(m), relayed.length]).toEqual(before);
        expect(m.posted).toHaveLength(0);
      });

      it.each([
        ["Authorize", "was drawn again since", true],
        ["Authorize", "was not drawn since", false],
        ["Sign offer", "was drawn again since", true],
        ["Sign offer", "was not drawn since", false],
      ] as const)("goes back to the form from %s when the day chosen came and the dialog %s", async (step, _, redrawn) => {
        const m = step === "Authorize" ? await start() : await authorized();
        // The day an offer lasts to unless another is picked: its end is still ahead.
        vi.setSystemTime(FIXTURE_NOW + 30 * 86_400_000);
        if (redrawn) m.setHost({});
        press(step);
        expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
        expect(screen.getByLabelText("Offer amount")).toHaveValue("80");
        expect(send()).toBeDisabled();
        expect(signedKinds(m)).toEqual(step === "Authorize" ? [] : ["MetaTransaction"]);
        expect(m.posted).toHaveLength(0);
      });

      it.each(["Authorize", "Sign offer"] as const)("leaves the failure of %s behind when it goes back to the form for another date", async (step) => {
        const m = step === "Authorize" ? await start() : await authorized();
        const request = m.wallet.request.bind(m.wallet);
        vi.spyOn(m.wallet, "request").mockImplementation(async (args) => {
          if (args.method === "eth_signTypedData_v4") throw Object.assign(new Error("declined"), { code: 4001 });
          return request(args);
        });
        press(step);
        expect(await within(complete()).findByRole("alert")).toBeInTheDocument();
        vi.setSystemTime(FIXTURE_NOW + 30 * 86_400_000);
        press(step);
        expect(await screen.findByText("Choose a date after today.")).toBeInTheDocument();
        expect(screen.queryByText(/declined|cancelled|rejected/i)).toBeNull();
        expect(m.posted).toHaveLength(0);
      });

      it("waits for Send offer again once the amount is changed, after a failed read brought the form back", async () => {
        let down = false;
        const m = await start({ bids: bids((url) => (down ? { status: 503, body: { ok: false } } : others(100).reply({ url, body: null, headers: {} }))) });
        down = true;
        await act(() => m.client.refetchQueries({ queryKey: ["offer-terms"] }));
        await type("");
        down = false;
        await act(() => m.client.refetchQueries({ queryKey: ["offer-terms"] }));
        await type("2");
        await waitFor(() => expect(send()).toBeEnabled());
        expect(screen.queryByRole("dialog", { name: "Complete your offer" })).toBeNull();
        fireEvent.click(send());
        expect(complete()).toHaveTextContent("Up to 102 MANA: 2 for this offer and 100 for your other open offers.");
        m.untouched();
      });

      it("keeps saying what it authorizes while it waits, and drops a wait that ran out once the MANA is authorized", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
        let seen = 0n;
        const m = await start({ pending: () => true, allowance: () => seen });
        press("Authorize");
        await waitFor(() => expect(relayed).toHaveLength(1));
        // A read sees it confirmed before the wait does.
        seen = 180n * WHOLE;
        await act(() => m.client.refetchQueries({ queryKey: ["offer-terms"] }));
        await act(() => vi.advanceTimersByTimeAsync(20));
        expect(complete()).toHaveTextContent("First, authorize the Decentraland Marketplace on Polygon to use your MANA");
        await act(() => vi.advanceTimersByTimeAsync(15 * 60_000));
        expect(await screen.findByRole("button", { name: "Sign offer" })).toBeEnabled();
        expect(screen.queryByText(/still confirming on Polygon/)).toBeNull();
        press("Sign offer");
        expect(await screen.findByRole("dialog", { name: "Offer sent!" })).toBeInTheDocument();
        expect(relayed).toHaveLength(1);
      });

      it("closes between the two, signing no offer", async () => {
        const m = await authorized();
        fireEvent.click(within(complete()).getByRole("button", { name: "Close" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(signedKinds(m)).toEqual(["MetaTransaction"]);
        expect(m.posted).toHaveLength(0);
      });
    });

    it("shows the new offer in the open Offers tab once it is sent", async () => {
      const m = mount({ path: TOKEN, bids: bids(() => (m.posted.length > 0 ? page([bidOf(m.wallet.address, "new")]) : page([]))) });
      await openFromPage();
      await type("2.5");
      await waitFor(() => expect(send()).toBeEnabled());
      expect(screen.queryAllByTestId("activity-offer")).toHaveLength(0);
      fireEvent.click(send());
      fireEvent.click(await screen.findByRole("button", { name: "Continue shopping" }));
      await waitFor(() => expect(screen.getAllByTestId("activity-offer")).toHaveLength(1));
      expect(screen.getByRole("tab", { name: /Offers/ })).toHaveAttribute("aria-selected", "true");
    });
  });

  it("holds the form while the token is read", async () => {
    const m = mount({ tokens: { method: "GET", path: /^\/v1\/nfts$/, reply: PENDING } });
    expect(await screen.findByRole("dialog", { name: "Make an offer" })).toHaveTextContent("Loading the item…");
    expect(screen.queryByRole("button", { name: SEND })).toBeNull();
    m.untouched();
  });

  it("from an item's page opened on a card, refuses an item the catalogue doesn't know", async () => {
    const m = mount({ path: "/shop/my-items", items: { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [], total: 0 } }) } });
    await act(() => m.router.navigate(ITEM, { state: { item: { ...catalogued, onSale: false } } }));
    await openFromPage();
    expect(await screen.findByTestId("shop-item-bid-unknown")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: SEND })).toBeNull();
    m.untouched();
  });

});

describe("Accept a bid", () => {
  it("the owner reviews a bid and accepts it on the marketplace; others see the bids read-only", async () => {
    const wallet = fakeWallet();
    chain();
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const legacy = { ...LEGACY_BID_ROW, seller: wallet.address };
    mountShop({
      path: `/shop/token/${BOOK.collection}/105312/bids`,
      who: "web3",
      wallet,
      routes: [nfts([token]), openListings(), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [legacy], total: 1 } } }) }],
    });
    const row = (await screen.findByTestId("shop-token-bid")).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    const price = formatMana(bidPrice(legacy)!, { group: true });
    expect(within(confirm).getByTestId("shop-accept-price")).toHaveTextContent(`${price} MANA`);
    expect(confirm).toHaveTextContent("Review the offer before accepting. This action can't be undone.");
    expect(wallet.sent).toHaveLength(0);
    fireEvent.change(within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: price.replace(/,/g, "") } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByTestId("shop-accept-done")).toHaveTextContent(`You sold Neon Jacket for ${price} MANA. Any fees and royalties came out of that amount before it reached your wallet.`);
    // The relay sent it: the wallet only signed.
    const accepted = decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]! }).args![1] as Hex;
    expect([accepted.slice(0, 10), wallet.sent.length]).toEqual(["0xb88d4fde", 0]);
    // The list still has the offers until it learns of the sale: no other can be accepted.
    expect(within(row).queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it.each([
    ["is still confirming", "shop-accept-pending"],
    ["may have gone out, its answer lost", "shop-accept-unknown"],
  ])("an acceptance that %s can't be sent again from the page once its dialog is closed", async (_, ended) => {
    const wallet = fakeWallet();
    chain({ pending: ended === "shop-accept-pending" });
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const legacy = { ...LEGACY_BID_ROW, seller: wallet.address };
    const open = (path = `/shop/token/${BOOK.collection}/105312/bids`) =>
      mountShop({ path, who: "web3", wallet, routes: [nfts([token]), openListings(), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [legacy], total: 1 } } }) }] });
    open();
    if (ended === "shop-accept-unknown") {
      const before = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const answer = await before(url, init);
        if (String(url).endsWith("/transactions")) throw new TypeError("Failed to fetch");
        return answer;
      }) as typeof fetch;
    }
    // The network's answer is waited for minutes: the clock moves past that wait at once.
    else vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
    const row = (await screen.findByTestId("shop-token-bid")).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    const price = formatMana(bidPrice(legacy)!, { group: true });
    fireEvent.change(within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: price.replace(/,/g, "") } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    if (ended === "shop-accept-pending") await act(() => vi.advanceTimersByTimeAsync(200_000));
    await screen.findByTestId(ended);
    fireEvent.click(within(screen.getByTestId("shop-accept")).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByTestId("shop-accept")).toBeNull());
    // The list still has the offer until it learns how the acceptance ended: it can't be accepted again meanwhile.
    expect(within(screen.getByTestId("shop-token-bid").closest("tr")!).queryByRole("button", { name: "Accept" })).toBeNull();
    // Nor once the offers are opened again, by hand or from a link to this one.
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
    for (const path of [`/shop/token/${BOOK.collection}/105312/bids`, `/shop/token/${BOOK.collection}/105312/bids?bid=${legacy.id}`]) {
      cleanup();
      open(path);
      expect(within((await screen.findByTestId("shop-token-bid")).closest("tr")!).queryByRole("button", { name: "Accept" })).toBeNull();
      expect(screen.queryByTestId("shop-accept")).toBeNull();
    }
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("an acceptance the network is still taking can't be sent again from the page once it is left and opened again", async () => {
    const wallet = fakeWallet();
    chain({ pending: true });
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const legacy = { ...LEGACY_BID_ROW, seller: wallet.address };
    const open = (path = `/shop/token/${BOOK.collection}/105312/bids`) =>
      mountShop({ path, who: "web3", wallet, routes: [nfts([token]), openListings(), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [legacy], total: 1 } } }) }] });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
    open();
    fireEvent.click(within((await screen.findByTestId("shop-token-bid")).closest("tr")!).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    const price = formatMana(bidPrice(legacy)!, { group: true });
    fireEvent.change(within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: price.replace(/,/g, "") } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    // The relay sent it, and the network's answer is still awaited when the page is left.
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(relayed).toHaveLength(1);
    for (const path of [`/shop/token/${BOOK.collection}/105312/bids`, `/shop/token/${BOOK.collection}/105312/bids?bid=${legacy.id}`]) {
      cleanup();
      open(path);
      expect(within((await screen.findByTestId("shop-token-bid")).closest("tr")!).queryByRole("button", { name: "Accept" })).toBeNull();
      expect(screen.queryByTestId("shop-accept")).toBeNull();
    }
    // Still not once that first one stops waiting.
    await act(() => vi.advanceTimersByTimeAsync(200_000));
    expect(within(screen.getByTestId("shop-token-bid").closest("tr")!).queryByRole("button", { name: "Accept" })).toBeNull();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("an acceptance the owner declined can be confirmed again, once the page is opened again too", async () => {
    const wallet = fakeWallet();
    chain();
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const legacy = { ...LEGACY_BID_ROW, seller: wallet.address };
    const open = () => mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids`, who: "web3", wallet, routes: [nfts([token]), openListings(), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [legacy], total: 1 } } }) }] });
    open();
    wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    fireEvent.click(within((await screen.findByTestId("shop-token-bid")).closest("tr")!).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    const price = formatMana(bidPrice(legacy)!, { group: true });
    fireEvent.change(within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: price.replace(/,/g, "") } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The request was cancelled.");
    cleanup();
    open();
    fireEvent.click(within((await screen.findByTestId("shop-token-bid")).closest("tr")!).getByRole("button", { name: "Accept" }));
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
  });

  /** The owner's offers page with one bid, by hand or from a link to it. */
  async function offersWith(over: Record<string, unknown>, linked = false, approved: boolean | typeof STALL = true) {
    let read = 0;
    const wallet = fakeWallet({ chainId: (over.chainId as number | undefined) ?? CHAIN.POLYGON });
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const bid = { ...LEGACY_BID_ROW, seller: wallet.address, ...over };
    chain({ legacy: bid, approved });
    mountShop({
      path: `/shop/token/${BOOK.collection}/105312/bids${linked ? `?bid=${bid.id}` : ""}`,
      who: "web3",
      wallet,
      routes: [nfts([token]), openListings(), { method: "GET", path: /^\/v1\/bids$/, reply: () => (read++, { body: { ok: true, data: { results: [bid], total: 1 } } }) },
        { method: "GET", path: /^\/v1\/trades\/t-gone$/, reply: () => ({ status: 404, body: { ok: false, message: "Trade not found" } }) }],
    });
    const row = (await screen.findByTestId("shop-token-bid")).closest("tr")!;
    return { wallet, row, reads: () => read };
  }

  it.each([
    ["missing", undefined, "We can't read this offer's price, so it can't be accepted."],
    ["malformed", "invalid", "We can't read this offer's price, so it can't be accepted."],
    ["zero", "0", "This offer is for 0 MANA, so it can't be accepted."],
    ["over uint256", (2n ** 256n).toString(), "We can't read this offer's price, so it can't be accepted."],
  ])("a bid whose price is %s can't be accepted, by hand or from its link, and says why", async (_, price, why) => {
    for (const linked of [false, true]) {
      const { wallet, row } = await offersWith({ price }, linked);
      const accept = within(row).getByRole("button", { name: "Accept" });
      expect(accept).toHaveAttribute("aria-disabled", "true");
      expect(accept).toHaveAccessibleDescription(why);
      fireEvent.click(accept);
      await act(async () => {});
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      expect(wallet.sent).toEqual([]);
      cleanup();
    }
  });

  it.each([
    ["V3", CHAIN.POLYGON, "0xe38ef22abe871513555cba89adfe45ab4f548ada", "https://polygonscan.com"],
    ["V2", CHAIN.POLYGON, "0xA40b1d129B8906888720686f3a01921ddF37716f", "https://polygonscan.com"],
    ["V1", CHAIN.POLYGON, "0x540fb08edb56aae562864b390542c97f562825ba", "https://polygonscan.com"],
    ["V2", CHAIN.ETHEREUM, "0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7", "https://etherscan.io"],
  ])("says what approving the marketplace of a signed offer covers before anything is asked: %s on chain %s", async (version, chainId, contract, explorer) => {
    // While the permission is still being read, the wallet may ask for it.
    const { wallet, row } = await offersWith({ tradeId: "t-9", tradeContractAddress: contract, chainId }, false, STALL);
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    expect(await within(confirm).findByTestId("shop-accept-approval")).toHaveTextContent(
      "If the Marketplace isn't authorized yet, your wallet will ask you to authorize it to transfer all your items in this collection. It stays authorized until you turn that off in Settings.",
    );
    // Each version is authorized on its own: an earlier one is named apart from the current one.
    const name = version === "V3" ? "Decentraland Marketplace" : `Decentraland Marketplace ${version}`;
    expect(within(confirm).getByRole("link", { name: `${name} (opens in a new tab)` })).toHaveAttribute("href", `${explorer}/address/${contract.toLowerCase()}`);
    expect(wallet.sent).toEqual([]);
  });

  it("says an offer isn't open any more when it is gone, and reads the offers again", async () => {
    const { wallet, row, reads } = await offersWith({ tradeId: "t-gone", tradeContractAddress: MARKET });
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    const before = reads();
    fireEvent.change(within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: "8" } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    const failed = within(await screen.findByTestId("shop-accept"));
    expect(await failed.findByRole("alert")).toHaveTextContent("It expired or was withdrawn before you confirmed. No wallet request was sent.");
    expect(failed.queryByRole("button", { name: "Try again" })).toBeNull();
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect([wallet.sent, wallet.signed]).toEqual([[], []]);
  });

  it.each([
    ["by name", "Ada", "Ada"],
    // A right-to-left override and a piece of another address: it stays inside its own element.
    ["by a name written from right to left", "\u05e2\u05d3\u05d4 0xbad", "\u05e2\u05d3\u05d4 0xbad"],
    ["by a name that turns the text around, without what turns it", "\u202eAda 0xbad", "Ada 0xbad"],
    ["by address without a name", null, "0x5a5a…5a5a"],
  ])("says who gets the token %s, and their whole address apart from it", async (_, name, shown) => {
    const bidder = `0x${"5a".repeat(20)}`;
    profilesNamed(name ? { [bidder]: name } : {});
    const { row } = await offersWith({ bidder });
    // The table's own cell: the face and the name, as a link to their page.
    const from = within(row).getByTestId("shop-token-bid");
    await waitFor(() => expect(from.lastElementChild?.textContent).toBe(shown));
    expect(from).toHaveAttribute("href", `/shop/accounts/${bidder}`);
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    const address = within(confirm).getByTestId("shop-accept-bidder");
    expect(address.textContent).toBe(bidder);
    expect(address).toHaveAttribute("dir", "ltr");
    // Their face and name, as the item page shows a creator, linked to their page in a new tab.
    const who = within(confirm).queryByTestId("shop-accept-bidder-name");
    expect(who && [who.tagName, within(who).getByTestId("creator-display").textContent]).toEqual(name === null ? null : ["BDI", shown]);
    if (who) expect(within(who).getByRole("link")).toMatchObject({ target: "_blank", pathname: `/shop/accounts/${bidder}` });
    expect(address).not.toContainElement(who);
  });

  it("says nothing of an approval for a legacy offer, which needs none", async () => {
    const { row } = await offersWith({});
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    expect(within(confirm).queryByTestId("shop-accept-approval")).toBeNull();
  });

  it("whoever made a bid can still cancel it when its price can't be read", async () => {
    const me = fakeWallet().address;
    const { row } = await offersWith({ price: "invalid", bidder: me });
    expect(within(row).getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("shows the exact price of a bid, to its last digit, before it is accepted", async () => {
    const { wallet, row } = await offersWith({ price: "14000000000000000001" });
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    expect(within(confirm).getByTestId("shop-accept-price")).toHaveTextContent("14.000000000000000001 MANA");
    // One wei less doesn't confirm it.
    const typed = within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" });
    fireEvent.change(typed, { target: { value: "14" } });
    expect(within(confirm).getByRole("button", { name: "Accept offer" })).toBeDisabled();
    fireEvent.change(typed, { target: { value: "14.000000000000000001" } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("sorts the bids, and says when there are none, with a way to offer for anyone but the owner", async () => {
    const asked: (string | null)[] = [];
    const none: FakeRoute = { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => { asked.push(url.searchParams.get("sortBy")); return { body: { ok: true, data: { results: [], total: 0 } } }; } };
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: BOOK.reseller });
    const m = mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids`, who: "web3", routes: [nfts([token]), none] });
    expect(await screen.findByTestId("shop-empty")).toHaveTextContent("There are no offers yet");
    expect(screen.getByRole("link", { name: "Make an offer" })).toHaveAttribute("href", `/shop/token/${BOOK.collection}/105312/bid`);
    fireEvent.click(screen.getByRole("combobox", { name: /^Sort by/ }));
    fireEvent.click(await screen.findByRole("option", { name: "Recently offered" }));
    await waitFor(() => expect(asked).toEqual(["most_expensive", "recently_offered"]));
    m.unmount();
    const wallet = fakeWallet();
    mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids`, who: "web3", wallet, routes: [nfts([{ ...token, nft: { ...token.nft, owner: wallet.address } }]), none] });
    await screen.findByTestId("shop-empty");
    expect(screen.queryByRole("link", { name: "Make an offer" })).toBeNull();
  });

  describe("with more bids than one read brings", () => {
    /** A token's Bids page with 101 bids, read as the server gives them: no more than 100 at once, whatever is asked. */
    function visit(path: string, down: () => boolean = () => false) {
      const wallet = fakeWallet();
      chain();
      const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
      const all = Array.from({ length: 101 }, (_, i) => ({ ...RECEIVED_BIDS[0]!, id: `b${i}`, seller: wallet.address, price: String(BigInt(101 - i) * 10n ** 18n) }));
      const asked: string[] = [];
      const bids: FakeRoute = {
        method: "GET",
        path: /^\/v1\/bids$/,
        reply: ({ url }) => {
          const offset = Number(url.searchParams.get("offset"));
          asked.push(`${url.searchParams.get("limit")}@${offset}`);
          if (down() && offset > 0) return { status: 503, body: { error: "down" } };
          return { body: { ok: true, data: { results: all.slice(offset, offset + 100), total: 101 } } };
        },
      };
      mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids${path}`, who: "web3", wallet, routes: [nfts([token]), bids] });
      return asked;
    }

    it("reads the bids a page at a time", async () => {
      const asked = visit("");
      expect(await screen.findAllByTestId("shop-token-bid")).toHaveLength(100);
      expect(asked).toEqual(["100@0"]);
      fireEvent.click(screen.getByTestId("load-more"));
      await waitFor(() => expect(screen.getAllByTestId("shop-token-bid")).toHaveLength(101));
      expect(screen.queryByTestId("load-more")).toBeNull();
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
    });

    it("opens the one a link names from a later page", async () => {
      const asked = visit("?bid=b100");
      expect(within(await screen.findByTestId("shop-accept-confirm")).getByTestId("shop-accept-price")).toHaveTextContent(/^1 MANA$/);
      expect(asked).toEqual(["100@0", "100@100"]);
    });

    it("keeps the bids read so far when a page fails, asks for it once, and goes on to the linked bid on a retry", async () => {
      let down = true;
      const asked = visit("?bid=b100", () => down);
      // Looked for beside the bids: to look for it by its role among a hundred of them takes long.
      const more = (await screen.findByTestId("load-more")).parentElement!;
      const retry = await within(more).findByRole("button", { name: /try again|retry/i });
      expect(screen.getAllByTestId("shop-token-bid")).toHaveLength(100);
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      expect(asked).toEqual(["100@0", "100@100"]);
      down = false;
      fireEvent.click(retry);
      expect(within(await screen.findByTestId("shop-accept-confirm")).getByTestId("shop-accept-price")).toHaveTextContent(/^1 MANA$/);
      expect(asked).toEqual(["100@0", "100@100", "100@100"]);
    });
  });

  it.each([
    ["keeps the bid picked by hand when the linked one is found later, at the same price from someone else", false],
    ["opens nothing when the linked bid is found after the review was closed", true],
  ])("%s", async (_, back) => {
    const wallet = fakeWallet();
    chain();
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const all = Array.from({ length: 101 }, (_, i) => ({ ...RECEIVED_BIDS[0]!, id: `b${i}`, seller: wallet.address, bidder: i === 100 ? BOOK.creator : BOOK.reseller, price: String(5n * 10n ** 18n) }));
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    const bids: FakeRoute = {
      method: "GET",
      path: /^\/v1\/bids$/,
      reply: async ({ url }) => {
        const offset = Number(url.searchParams.get("offset"));
        if (offset > 0) await held;
        return { body: { ok: true, data: { results: all.slice(offset, offset + 100), total: 101 } } };
      },
    };
    mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids?bid=b100`, who: "web3", wallet, routes: [nfts([token]), bids] });
    const first = (await screen.findAllByTestId("shop-token-bid"))[0]!.closest("tr")!;
    fireEvent.click(within(first).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    if (back) fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    await act(async () => answer());
    await waitFor(() => expect(screen.getAllByTestId("shop-token-bid")).toHaveLength(101));
    if (back) {
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      return;
    }
    const still = screen.getByTestId("shop-accept-confirm");
    expect(within(still).getByTestId("shop-accept-bidder").textContent).toBe(BOOK.reseller);
    fireEvent.change(within(still).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: "5" } });
    expect(within(still).getByRole("button", { name: "Accept offer" })).toBeEnabled();
  });

  it.each([
    ["opens the linked bid once an acceptance lock on its token is released", "release"],
    ["never opens the linked bid while that lock lasts", "lasting"],
    ["keeps the bid picked by hand once the lock is released", "picked"],
  ] as const)("%s", async (_, how) => {
    const wallet = fakeWallet();
    chain();
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const all = [0, 1].map((i) => ({ ...RECEIVED_BIDS[0]!, id: `b${i}`, seller: wallet.address, bidder: i === 1 ? BOOK.creator : BOOK.reseller, price: String(5n * 10n ** 18n) }));
    const bids: FakeRoute = { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: all, total: 2 } } }) };
    // An acceptance on this token is on its way from this page when the link is opened.
    const hold = reserveOfferAccept(tokenKey({ chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, tokenId: "105312" }))!;
    mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids?bid=b1`, who: "web3", wallet, routes: [nfts([token]), bids] });
    await screen.findAllByTestId("shop-token-bid");
    await act(async () => {});
    expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
    if (how === "lasting") {
      await act(async () => hold.sent());
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      return;
    }
    if (how === "picked") {
      await act(async () => hold.release());
      // The link opened its bid; the owner goes back and picks the other one, which keeps the review.
      const linked = await screen.findByTestId("shop-accept-confirm");
      expect(within(linked).getByTestId("shop-accept-bidder").textContent).toBe(BOOK.creator);
      fireEvent.click(within(linked).getByRole("button", { name: "Cancel" }));
      const first = screen.getAllByTestId("shop-token-bid")[0]!.closest("tr")!;
      fireEvent.click(within(first).getByRole("button", { name: "Accept" }));
      await act(async () => {});
      expect(within(await screen.findByTestId("shop-accept-confirm")).getByTestId("shop-accept-bidder").textContent).toBe(BOOK.reseller);
      return;
    }
    await act(async () => hold.release());
    expect(within(await screen.findByTestId("shop-accept-confirm")).getByTestId("shop-accept-bidder").textContent).toBe(BOOK.creator);
  });

  it.each([
    ["opens the linked bid that a read made while the lock lasted brings", "read during the lock"],
    ["waits for a read on its way at the release before deciding on the link", "read at the release"],
  ] as const)("%s", async (_, how) => {
    const wallet = fakeWallet();
    chain();
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const all = [0, 1].map((i) => ({ ...RECEIVED_BIDS[0]!, id: `b${i}`, seller: wallet.address, bidder: i === 1 ? BOOK.creator : BOOK.reseller, price: String(5n * 10n ** 18n) }));
    // The first read is of a page made before the linked bid; the next ones have it.
    let reads = 0;
    let answer: () => void = () => {};
    let held: Promise<void> | null = null;
    const bids: FakeRoute = {
      method: "GET",
      path: /^\/v1\/bids$/,
      reply: async () => {
        const first = reads++ === 0;
        if (!first && held) await held;
        const results = first ? all.slice(0, 1) : all;
        return { body: { ok: true, data: { results, total: results.length } } };
      },
    };
    const hold = reserveOfferAccept(tokenKey({ chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, tokenId: "105312" }))!;
    const m = mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids?bid=b1`, who: "web3", wallet, routes: [nfts([token]), bids] });
    expect(await screen.findAllByTestId("shop-token-bid")).toHaveLength(1);
    if (how === "read during the lock") {
      await act(() => m.client.invalidateQueries({ queryKey: ["bids-by-asset"] }));
      await waitFor(() => expect(screen.getAllByTestId("shop-token-bid")).toHaveLength(2));
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      await act(async () => hold.release());
    } else {
      held = new Promise<void>((resolve) => (answer = resolve));
      await act(async () => {
        void m.client.invalidateQueries({ queryKey: ["bids-by-asset"] });
      });
      await waitFor(() => expect(reads).toBe(2));
      await act(async () => hold.release());
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      await act(async () => answer());
    }
    expect(within(await screen.findByTestId("shop-accept-confirm")).getByTestId("shop-accept-bidder").textContent).toBe(BOOK.creator);
  });

  it("keeps the sale's confirmation when the item can't be read again after it", async () => {
    const wallet = fakeWallet();
    chain();
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const legacy = { ...LEGACY_BID_ROW, seller: wallet.address };
    let down = false;
    let failed = 0;
    const tokens = nfts([token]);
    mountShop({
      path: `/shop/token/${BOOK.collection}/105312/bids`,
      who: "web3",
      wallet,
      routes: [
        { ...tokens, reply: (req) => (down ? (failed++, { status: 500, body: { ok: false, message: "down" } }) : tokens.reply(req)) },
        openListings(),
        { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [legacy], total: 1 } } }) },
      ],
    });
    const row = (await screen.findByTestId("shop-token-bid")).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Accept" }));
    const confirm = await screen.findByTestId("shop-accept-confirm");
    down = true;
    fireEvent.change(within(confirm).getByRole("textbox", { name: "Enter the offer amount to confirm" }), { target: { value: formatMana(bidPrice(legacy)!, { group: true }).replace(/,/g, "") } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    // The sale reads the item again, and that read fails.
    await waitFor(() => expect(failed).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.getByTestId("shop-accept-done")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  });

  it("keeps who offers and how much on a phone", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: /max-width: 767px/.test(query), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    onTestFinished(() => void vi.unstubAllGlobals());
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: BOOK.reseller });
    mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids`, who: "web3", routes: [nfts([token]), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: RECEIVED_BIDS, total: 2 } } }) }] });
    await screen.findAllByTestId("shop-token-bid");
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["From", "Offer"]);
  });

  it("a visitor sees the bids but no Review", async () => {
    const token = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: BOOK.reseller });
    mountShop({ path: `/shop/token/${BOOK.collection}/105312/bids`, who: "web3", routes: [nfts([token]), { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: RECEIVED_BIDS, total: 2 } } }) }] });
    expect(await screen.findAllByTestId("shop-token-bid")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });
});
