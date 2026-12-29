// @vitest-environment jsdom
import "../../test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { LISTS, MANA, nftRow, OWNED_NAMES, OWNED_WEARABLES, RECEIVED_BIDS, MADE_BIDS, SALES, list } from "../fixtures";
import { setShopClient } from "@shop/api/document-client";
import { fakeShop } from "../testing";
import { fetchUserSales } from "@shop/market/activityReads";
import { bidAssetKey, dataUnavailable, fetchBidAssets, fetchBidsByAddress, fetchBidsOnToken, fetchMyAssets, fetchOwnedToken, fetchVolume, fetchRankings } from "@shop/market/lib/api";
import { relayLimitText } from "@shop/checkout/lib/errors";
import { MetaTransactionError } from "./metaTx";
import { fetchFavoriteStats } from "./favoriteStats";
import {
  bulkPick,
  canEditList,
  canViewList,
  createList,
  DEFAULT_LIST_ID,
  deleteList,
  favoriteKey,
  fetchFavoriteIds,
  fetchListPicks,
  getList,
  ListNotAvailableError,
  validateListDraft,
} from "@shop/market/lib/favorites";

afterEach(() => {
  setShopClient(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("list privacy: a private list is never rendered to another account", () => {
  const privateList = LISTS[1]!;
  const sharedList = LISTS[2]!;

  it("canViewList: the owner and grantees only for a private list; anyone for a shared one", () => {
    expect(canViewList(privateList, BOOK.buyer)).toBe(true);
    expect(canViewList(privateList, BOOK.reseller)).toBe(false);
    expect(canViewList(privateList, null)).toBe(false);
    expect(canViewList({ ...privateList, permission: "view" }, BOOK.reseller)).toBe(true);
    expect(canViewList(sharedList, null)).toBe(true);
    expect(canViewList(LISTS[0]!, null)).toBe(false);
    expect(canEditList(privateList, BOOK.reseller)).toBe(false);
    expect(canEditList({ ...privateList, permission: "edit" }, BOOK.reseller)).toBe(true);
    expect(canEditList(LISTS[0]!, BOOK.buyer)).toBe(false);
  });

  it("getList refuses a private list the server leaked to a stranger, and picks are never fetched for it", async () => {
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: privateList } }) },
      { method: "GET", path: /^\/v1\/lists\/list-private\/picks$/, reply: () => ({ body: { ok: true, data: { results: [{ itemId: "x", createdAt: 1 }], total: 1 } } }) },
    ]);
    await expect(getList(shop.client, "list-private", BOOK.reseller)).rejects.toBeInstanceOf(ListNotAvailableError);
    await expect(fetchListPicks(shop.client, privateList, BOOK.reseller, {})).rejects.toBeInstanceOf(ListNotAvailableError);
    expect(shop.requests.some((r) => r.url.pathname.endsWith("/picks"))).toBe(false);
    expect(await getList(shop.client, "list-private", BOOK.buyer)).toEqual(privateList);
  });

  it("without the single-list route (v2 today) the owner still gets their own list, from their signed lists", async () => {
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ status: 404, body: { error: "Not Found" } }) },
      { method: "GET", path: /^\/v1\/lists$/, reply: () => ({ body: { ok: true, data: { results: LISTS, total: 3 } } }) },
    ]);
    expect(await getList(shop.client, "list-private", BOOK.buyer)).toEqual(LISTS[1]);
    await expect(getList(shop.client, "list-private", BOOK.reseller)).rejects.toBeInstanceOf(ListNotAvailableError);
    await expect(getList(shop.client, "list-private", null)).rejects.toBeInstanceOf(ListNotAvailableError);
  });

  it("a 403 and a 404 give the same answer, so a probe cannot tell a private list from none", async () => {
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/lists\/forbidden$/, reply: () => ({ status: 403, body: { ok: false, message: "forbidden" } }) },
      { method: "GET", path: /^\/v1\/lists\/missing$/, reply: () => ({ status: 404, body: { ok: false, message: "not found" } }) },
    ]);
    const a = await getList(shop.client, "forbidden", BOOK.reseller).catch((e: Error) => e);
    const b = await getList(shop.client, "missing", BOOK.reseller).catch((e: Error) => e);
    expect(a).toBeInstanceOf(ListNotAvailableError);
    expect(b).toBeInstanceOf(ListNotAvailableError);
    expect((a as Error).message).toBe((b as Error).message);
  });
});

describe("favorites and lists over /shop-api", () => {
  it("keys an item by contract-itemId and never by a trade id", () => {
    expect(favoriteKey({ contractAddress: "0xABC", itemId: "7" })).toBe("0xabc-7");
    expect(favoriteKey({ contractAddress: "0xabc", itemId: null })).toBeNull();
  });

  it("pages the default list's picks until exhausted", async () => {
    const shop = fakeShop([
      {
        method: "GET",
        path: /^\/v1\/lists\/[^/]+\/picks$/,
        reply: ({ url }) => {
          const offset = Number(url.searchParams.get("offset"));
          const results = offset === 0 ? Array.from({ length: 100 }, (_, i) => ({ itemId: `a-${i}`, createdAt: i })) : [{ itemId: "a-100", createdAt: 100 }];
          return { body: { ok: true, data: { results, total: 101 } } };
        },
      },
    ]);
    const ids = await fetchFavoriteIds(shop.client);
    expect(ids).toHaveLength(101);
    expect(shop.requests[0]!.url.pathname).toBe(`/shop-api/v1/lists/${DEFAULT_LIST_ID}/picks`);
    expect(shop.requests[0]!.signed).toBe(true);
  });

  it("bulk pick sends pickedFor/unpickedFrom only when non-empty; create sends `private`", async () => {
    const shop = fakeShop([
      { method: "POST", path: /^\/v1\/picks\//, reply: () => ({ body: { ok: true, data: { pickedByUser: true } } }) },
      { method: "POST", path: /^\/v1\/lists$/, reply: ({ body }) => ({ body: { ok: true, data: list({ id: "new", name: (body as { name: string }).name }) } }) },
    ]);
    await bulkPick(shop.client, "0xabc-7", ["list-a"], []);
    expect(shop.requests[0]!.body).toEqual({ pickedFor: ["list-a"] });
    await createList(shop.client, { name: "  Summer  ", isPrivate: false, description: "hi" });
    expect(shop.requests[1]!.body).toEqual({ name: "Summer", private: false, description: "hi" });
    await expect(deleteList(shop.client, DEFAULT_LIST_ID)).rejects.toThrow(/default/);
    expect(validateListDraft({ name: " ", isPrivate: true })).toBe("nameRequired");
    expect(validateListDraft({ name: "x".repeat(33), isPrivate: true })).toBe("nameTooLong");
    expect(validateListDraft({ name: "ok", description: "y".repeat(101), isPrivate: true })).toBe("descriptionTooLong");
  });

  it("coalesces stats asks into one bulk read and reads a missing row as zero saves", async () => {
    const shop = fakeShop([
      {
        method: "GET",
        path: /^\/v1\/picks\/stats$/,
        reply: ({ url }) => ({
          body: { ok: true, data: url.searchParams.getAll("itemId").includes("k1") ? [{ itemId: "k1", count: 4, pickedByUser: true }] : [] },
        }),
      },
    ]);
    setShopClient(shop.client);
    const [a, b] = await Promise.all([fetchFavoriteStats("k1", BOOK.buyer), fetchFavoriteStats("k2", BOOK.buyer)]);
    expect(a).toEqual({ count: 4, pickedByUser: true });
    expect(b).toEqual({ count: 0, pickedByUser: false });
    expect(shop.requests).toHaveLength(1);
    expect(shop.requests[0]!.url.searchParams.get("checkingUserAddress")).toBe(BOOK.buyer);
  });
});

describe("owned assets and sales", () => {
  it("maps an owned token's open listing to its signed MANA price, never a credit price", async () => {
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: OWNED_WEARABLES, total: 3 } }) }]);
    const { assets, total } = await fetchMyAssets(shop.client, BOOK.buyer, { category: "wearable", onlyOnSale: true, rarities: ["rare"] });
    expect(total).toBe(3);
    expect(assets[0]!.listing?.price).toEqual({ kind: "mana", wei: BigInt(MANA("12.5")) });
    expect(assets[0]).not.toHaveProperty("listingPrice");
    const q = shop.requests[0]!.url.searchParams;
    expect(q.get("owner")).toBe(BOOK.buyer);
    expect(q.get("isOnSale")).toBe("true");
    expect(q.getAll("itemRarity")).toEqual(["rare"]);
  });

  it("claims ownership only of the exact token the owner holds", async () => {
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: ({ url }) => ({ body: { data: url.searchParams.get("tokenId") === "42" ? OWNED_NAMES : [], total: 1 } }) }]);
    expect(await fetchOwnedToken(shop.client, BOOK.buyer, BOOK.registrar.contract, "42")).toMatchObject({ tokenId: "42", category: "ens" });
    expect(await fetchOwnedToken(shop.client, BOOK.reseller, BOOK.registrar.contract, "42")).toBeNull();
    expect(await fetchOwnedToken(shop.client, BOOK.buyer, BOOK.registrar.contract, "43")).toBeNull();
  });

  it("reads sales by role and bids made and received", async () => {
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/sales$/, reply: () => ({ body: { data: SALES, total: 3 } }) },
      {
        method: "GET",
        path: /^\/v1\/bids$/,
        reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? MADE_BIDS : RECEIVED_BIDS, total: 2, page: 0, pages: 1, limit: 1000 } } }),
      },
    ]);
    const sales = await fetchUserSales(BOOK.creator, { role: "seller" }, shop.client);
    expect(sales.items[0]!.manaWei).toBe(SALES[0]!.price);
    expect(shop.requests[0]!.url.searchParams.get("seller")).toBe(BOOK.creator);
    const bids = await fetchBidsByAddress(shop.client, BOOK.buyer);
    expect(bids.received).toHaveLength(2);
    expect(bids.made).toHaveLength(1);
  });

  describe("a list of open bids", () => {
    /** The service: at most 100 a request, whatever is asked, of `count` bids received (`made` of them made). */
    const book = (count: number, made = 0) => {
      let underWay = 0;
      const seen = { atOnce: 0 };
      const shop = fakeShop([
        {
          method: "GET",
          path: /^\/v1\/bids$/,
          reply: async ({ url }) => {
            const q = url.searchParams;
            const all = Array.from({ length: q.has("bidder") ? made : count }, (_, i) => ({ ...RECEIVED_BIDS[0]!, id: `bid-${i}` }));
            const offset = Number(q.get("offset"));
            seen.atOnce = Math.max(seen.atOnce, ++underWay);
            await Promise.resolve();
            underWay--;
            return { body: { ok: true, data: { results: all.slice(offset, offset + Math.min(100, Number(q.get("limit")))), total: all.length } } };
          },
        },
      ]);
      const offsets = (of: string) => shop.requests.filter((r) => r.url.searchParams.has(of)).map((r) => r.url.searchParams.get("offset"));
      return { shop, seen, offsets };
    };
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `bid-${i}`);

    it.each([
      [0, ["0"]],
      [100, ["0"]],
      [101, ["0", "100"]],
      [250, ["0", "100", "200"]],
      [1_200, ["0", "100", "200", "300", "400", "500", "600", "700", "800", "900"]],
    ])("reads %i received in as many pages as they take, a thousand bids at most", async (count, pages) => {
      const { shop, offsets } = book(count, 3);
      const { received, made } = await fetchBidsByAddress(shop.client, BOOK.buyer);
      expect(received.map((bid) => bid.id)).toEqual(ids(Math.min(count, 1_000)));
      expect(made).toHaveLength(3);
      expect(offsets("seller")).toEqual(pages);
      expect(offsets("bidder")).toEqual(["0"]);
    });

    it("reads those on a token one page after another", async () => {
      const { shop, seen, offsets } = book(250);
      expect((await fetchBidsOnToken(shop.client, BOOK.collection.toUpperCase().replace("0X", "0x"), "77")).map((bid) => bid.id)).toEqual(ids(250));
      expect(offsets("tokenId")).toEqual(["0", "100", "200"]);
      expect(shop.requests[0]!.url.searchParams.get("contractAddress")).toBe(BOOK.collection.toLowerCase());
      expect(seen.atOnce).toBe(1);
    });

    it("lists two on-chain bids of one id on two networks", async () => {
      const at = (chainId: number) => ({ ...RECEIVED_BIDS[0]!, id: "one", chainId });
      const shop = fakeShop([{ method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [at(1), at(137)], total: 2 } } }) }]);
      expect((await fetchBidsOnToken(shop.client, BOOK.collection, "77")).map((bid) => bid.chainId)).toEqual([1, 137]);
    });

    it("lists once a bid that a new one pushed onto the next page", async () => {
      const at = (id: string) => ({ ...RECEIVED_BIDS[0]!, id });
      const shop = fakeShop([
        {
          method: "GET",
          path: /^\/v1\/bids$/,
          reply: ({ url }) => ({ body: { ok: true, data: url.searchParams.get("offset") === "0" ? { results: ids(100).map(at), total: 101 } : { results: ["bid-99", "bid-100"].map(at), total: 102 } } }),
        },
      ]);
      expect((await fetchBidsOnToken(shop.client, BOOK.collection, "77")).map((bid) => bid.id)).toEqual(ids(101));
    });

    it("asks for no other page once the list is no longer wanted", async () => {
      const { shop } = book(250);
      const left = new AbortController();
      const read = fetchBidsOnToken(shop.client, BOOK.collection, "77", { signal: left.signal });
      left.abort();
      await expect(read).rejects.toThrow();
      expect(shop.requests.length).toBeLessThan(2);
    });
  });

  describe("what a list of bids is on", () => {
    type Row = ReturnType<typeof nftRow>;
    const wireId = (r: Row) => `${r.nft.contractAddress.toLowerCase()}-${r.nft.tokenId}`;
    const on = (r: Row) => ({ chainId: r.nft.chainId, contractAddress: r.nft.contractAddress, tokenId: r.nft.tokenId });
    const ITEM = { contractAddress: BOOK.collection, itemId: "7", name: "Glow Visor", thumbnail: "/visor.png", rarity: "rare", category: "wearable" };
    const nftsAnswering = (answer: (url: URL) => Row[] | Promise<Row[]>) => ({ method: "GET", path: /^\/v1\/nfts$/, reply: async ({ url }: { url: URL }) => ({ body: { data: await answer(url), total: 1 } }) });
    const itemsAnswering = (...data: object[]) => ({ method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data, total: data.length } }) });

    it("takes few reads: Polygon's tokens together, Ethereum's by contract, items apart", async () => {
      const rows = [nftRow({ tokenId: "1", name: "Neon Jacket", rarity: "epic" }), nftRow({ tokenId: "2", name: "Plaza Hat" }), nftRow({ tokenId: "9", name: "Corner", category: "parcel" }), nftRow({ tokenId: "5", name: "ada", category: "ens" })];
      const shop = fakeShop([nftsAnswering((url) => rows.filter((r) => url.searchParams.getAll("id").includes(wireId(r)))), itemsAnswering({ ...ITEM, chainId: CHAIN.POLYGON })]);
      const item = { chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, itemId: "7" };
      const unknown = { chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, tokenId: "404" };
      const shouted = { ...on(rows[0]!), contractAddress: rows[0]!.nft.contractAddress.toUpperCase().replace("0X", "0x") };
      const assets = await fetchBidAssets(shop.client, [...rows.map(on), shouted, item, unknown]);

      expect(assets[bidAssetKey(shouted)]).toMatchObject({ name: "Neon Jacket", rarity: "epic", category: "wearable" });
      expect(assets[bidAssetKey(on(rows[2]!))]).toMatchObject({ name: "Corner", rarity: null, category: "parcel" });
      expect(assets[bidAssetKey(on(rows[3]!))]).toMatchObject({ name: "ada", category: "ens" });
      expect(assets[bidAssetKey(item)]).toEqual({ name: "Glow Visor", image: "/visor.png", rarity: "rare", category: "wearable", issuedId: null });
      expect(assets[bidAssetKey(unknown)]).toBeUndefined();
      const reads = shop.requests.map((r) => [r.url.pathname.split("/v")[1], r.url.searchParams.getAll("id").length, r.url.searchParams.getAll("contractAddress").length]);
      expect(reads).toHaveLength(4);
      expect(reads).toEqual(expect.arrayContaining([["1/nfts", 3, 1], ["1/nfts", 1, 1], ["3/catalog/items", 1, 0]]));
    });

    it.each(["Ethereum's", "Polygon's"])("keeps the same contract and number of two chains apart, with %s answer last", async (last) => {
      const polygon = nftRow({ tokenId: "123", name: "On Polygon", chainId: CHAIN.POLYGON });
      const ethereum = nftRow({ tokenId: "123", name: "On Ethereum", chainId: CHAIN.ETHEREUM });
      const shop = fakeShop([
        // Each read is answered with both, whatever it asked for.
        nftsAnswering(async () => {
          const first = shop.requests.length === 1;
          if (first === (last === "Polygon's")) await new Promise((done) => setTimeout(done, 10));
          return [ethereum, polygon];
        }),
      ]);
      const assets = await fetchBidAssets(shop.client, [on(polygon), on(ethereum)]);
      expect(shop.requests).toHaveLength(2);
      expect(assets[bidAssetKey(on(polygon))]?.name).toBe("On Polygon");
      expect(assets[bidAssetKey(on(ethereum))]?.name).toBe("On Ethereum");
    });

    it("asks for room for both chains' rows, and finds an item listed after the other chain's", async () => {
      const item = { chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, itemId: "7" };
      const polygon = nftRow({ tokenId: "123", name: "On Polygon", chainId: CHAIN.POLYGON });
      const ethereum = nftRow({ tokenId: "123", name: "On Ethereum", chainId: CHAIN.ETHEREUM });
      const page = <T,>(rows: T[], url: URL) => rows.slice(0, Number(url.searchParams.get("first")));
      const shop = fakeShop([
        nftsAnswering((url) => page([ethereum, polygon], url)),
        { method: "GET", path: /^\/v3\/catalog\/items$/, reply: ({ url }) => ({ body: { data: page([{ ...ITEM, name: "Other chain", chainId: CHAIN.ETHEREUM }, { ...ITEM, chainId: CHAIN.POLYGON }], url), total: 2 } }) },
      ]);
      const assets = await fetchBidAssets(shop.client, [on(polygon), item]);
      expect(assets[bidAssetKey(on(polygon))]?.name).toBe("On Polygon");
      expect(assets[bidAssetKey(item)]?.name).toBe("Glow Visor");
    });

    it("asks once more when a read fails, and then goes without that read's assets only", async () => {
      const jacket = nftRow({ tokenId: "1", name: "Neon Jacket" });
      const land = nftRow({ tokenId: "9", name: "Corner", category: "parcel" });
      const item = { chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, itemId: "7" };
      let itemReads = 0;
      const shop = fakeShop([
        {
          method: "GET",
          path: /^\/v1\/nfts$/,
          reply: ({ url }) => (url.searchParams.get("contractAddress") === land.nft.contractAddress.toLowerCase() ? { status: 503, body: { error: "down" } } : { body: { data: [jacket], total: 1 } }),
        },
        { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => (++itemReads === 1 ? { status: 503, body: { error: "down" } } : { body: { data: [{ ...ITEM, chainId: CHAIN.POLYGON }], total: 1 } }) },
      ]);
      const assets = await fetchBidAssets(shop.client, [on(jacket), on(land), item]);
      expect(Object.values(assets).map((asset) => asset.name).sort()).toEqual(["Glow Visor", "Neon Jacket"]);
      await expect(fetchBidAssets(shop.client, [on(land)])).rejects.toThrow();
    });

    it.each([
      ["every name once it passes", 1, 51],
      ["the names of the other reads if it doesn't", 2, 50],
    ])("asks again only for the page of items that failed, and has %s", async (_what, failures, named) => {
      const bids = Array.from({ length: 51 }, (_, i) => ({ chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, itemId: String(i) }));
      let down = failures;
      const shop = fakeShop([
        {
          method: "GET",
          path: /^\/v3\/catalog\/items$/,
          reply: ({ url }) => {
            const ids = url.searchParams.getAll("id");
            if (ids.length === 1 && down-- > 0) return { status: 503, body: { error: "down" } };
            return { body: { data: ids.map((id) => ({ ...ITEM, itemId: id.split("-")[1], chainId: CHAIN.POLYGON })), total: ids.length } };
          },
        },
      ]);
      expect(Object.keys(await fetchBidAssets(shop.client, bids))).toHaveLength(named);
      expect(shop.requests.map((r) => r.url.searchParams.getAll("id").length)).toEqual([50, 1, 1]);
    });

    it("leaves out an asset answered for another chain, or for none", async () => {
      const asked = nftRow({ tokenId: "123", name: "asked", chainId: CHAIN.ETHEREUM });
      const other = nftRow({ tokenId: "123", name: "Other chain", chainId: CHAIN.POLYGON });
      const none = { nft: { ...other.nft, chainId: undefined } } as unknown as Row;
      const item = { chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, itemId: "7" };
      const shop = fakeShop([nftsAnswering(() => [other, none]), itemsAnswering({ ...ITEM, chainId: CHAIN.ETHEREUM }, ITEM)]);
      expect(await fetchBidAssets(shop.client, [on(asked), item])).toEqual({});
    });
  });

  it("splits a long list of bids, so no address grows past what a server takes", async () => {
    const shop = fakeShop([{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [], total: 0 } }) }]);
    await fetchBidAssets(shop.client, Array.from({ length: 41 }, (_, i) => ({ chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, tokenId: String(i) })));
    expect(shop.requests.map((r) => r.url.searchParams.getAll("id").length)).toEqual([40, 1]);
  });

  it("reads what a long list of bids is on eight requests at a time, and a hundred bids' all at once", async () => {
    let underWay = 0;
    let atOnce = 0;
    const shop = fakeShop([
      {
        method: "GET",
        path: /^\/v1\/nfts$/,
        reply: async () => {
          atOnce = Math.max(atOnce, ++underWay);
          await new Promise((resolve) => setTimeout(resolve, 0));
          underWay--;
          return { body: { data: [], total: 0 } };
        },
      },
    ]);
    const tokens = (n: number) => Array.from({ length: n }, (_, i) => ({ chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, tokenId: String(i) }));
    await fetchBidAssets(shop.client, tokens(100));
    expect([shop.requests.length, atOnce]).toEqual([3, 3]);
    await fetchBidAssets(shop.client, tokens(1_000));
    expect([shop.requests.length, atOnce]).toEqual([28, 8]);
  });

  it("surfaces a 503 unavailable envelope as the missing source, not as an empty page", async () => {
    const shop = fakeShop([
      { method: "GET", path: /^\/v1\/volume\/all$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "timeframe all needs the nft indexer", source: "nft-indexer" } }) },
      { method: "GET", path: /^\/v1\/rankings\/creators\/week$/, reply: () => ({ body: { data: [{ id: BOOK.creator, sales: 1, earned: "1", collections: 1, uniqueCollectors: 1 }] } }) },
    ]);
    const err = await fetchVolume(shop.client, "all").catch((e: unknown) => e);
    expect(dataUnavailable(err)).toEqual({ source: "nft-indexer", message: "timeframe all needs the nft indexer", configure: null });
    expect(await fetchRankings(shop.client, "creators", "week", {})).toHaveLength(1);
    expect(shop.requests[1]!.url.searchParams.get("first")).toBe("5");
  });
});

describe("chains", () => {
  it("fixtures carry Polygon collections and Ethereum NAMEs", () => {
    expect(OWNED_WEARABLES[0]!.nft.chainId).toBe(CHAIN.POLYGON);
    expect(OWNED_NAMES[0]!.nft.chainId).toBe(CHAIN.ETHEREUM);
  });
});

describe("marketplace relay refusals", () => {
  it("reads the marketplace client's refusals the same way", () => {
    const refused = new MetaTransactionError("Max amount of transactions reached", "quota_reached", 429, true, { error: "quota_reached", quota: 30 });
    expect(relayLimitText(refused)).toBe("You've used all 30 fee-free transactions this account gets in 24 hours. Try again later.");
  });
});
