// @vitest-environment jsdom
import "../test-setup";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createShopClient } from "@shop/api/shop";
import {
  fetchClassicItemOrders,
  fetchItemMeta,
  fetchItemResales,
  fetchUnlistedTokenResale,
  fetchOwnedItemCount,
  fetchTokenById,
  fetchUnifiedListingForItem,
  pickItemListing,
} from "@shop/detail/api";
import {
  compactEquipped,
  fetchCatalogByIds,
  fetchCatalogItems,
  fetchCollection,
  fetchEthereumItems,
  fetchEthereumResalePrices,
  fetchItemsNotForSale,
  fetchItemsOnSale,
  RESOLD_OTHERWISE,
  fetchRelatedItems,
  fetchShopItems,
  fetchSuggestions,
  fetchTrendingItems,
  sanitizeCollectionName,
  shopListingToItem,
  unifiedListingToItem,
  withoutSale,
} from "@shop/discovery/api";
import { catalogClient, catalogRow, catalogTransport, COLLECTION, CREATOR, ethereumRow, ITEM_ID, PRIMARY_WEARABLE, RESALE_WEARABLE, RESELLER, saleWearable, STORE_EMOTE, TOKEN_ID } from "./fixtures";
import { needsNotice } from "@shop/discovery/freshnessState";
import { indexUnavailable, readFreshness, readMirrorFreshness } from "@shop/discovery/freshness";
import { catalogNetwork } from "@shop/discovery/lib/catalogItem";

/** Creator sales off, as a page has them until the switch says yes. */
const OFF = () => false;

afterEach(() => {
  delete window.__SHOP_FLAGS__;
});

describe("the browse feed", () => {
  it("asks the canonical unified route for one card per item, with upstream's parameters", async () => {
    const client = catalogClient();
    const page = await fetchShopItems(
      { first: 48, skip: 48, category: "wearable", rarities: ["epic", "rare"], wearableCategories: ["hat"], minPriceCredits: 5, search: "hat", sortBy: "cheapest", onSale: true, listingType: "primary", contractAddresses: [] },
      { client, creatorSales: OFF },
    );
    const url = new URL(client.calls[0]!.url);
    expect(url.pathname).toBe("/shop-api/v3/catalog/unified");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      category: "wearable",
      first: "48",
      skip: "48",
      contractAddress: "0x0000000000000000000000000000000000000000",
      rarity: "epic,rare",
      wearableCategory: "hat",
      minPriceCredits: "5",
      search: "hat",
      sortBy: "cheapest",
      onSale: "true",
      listingType: "primary",
      groupBy: "item",
    });
    expect(page.items.map((i) => i.listingCount)).toContain(2);
    expect(client.calls[0]!.signed).toBe(false);
  });

  it("goes to the /marketplace-api alias in legacy mode, same query", async () => {
    const transport = catalogTransport();
    const client = createShopClient({ base: "http://shop.test", mode: "legacy", transport, signer: null });
    await fetchTrendingItems({ first: 12, listingType: "primary" }, { client, creatorSales: OFF });
    const url = new URL(transport.calls[0]!.url);
    expect(url.pathname).toBe("/marketplace-api/v3/catalog/trending");
    expect(url.searchParams.get("includeSocialEmotes")).toBe("false");
  });

  it("maps a unified row: seconds to ms, a store mint keeps its MANA, a resale its token", () => {
    const sale = unifiedListingToItem(saleWearable(1_000_000_000_000), true);
    expect(sale.saleEndsAt).toBe((1_000_000_000 + 86_400) * 1000);
    expect(sale.compareAtCredits).toBe(20);
    const mint = unifiedListingToItem(STORE_EMOTE, true);
    expect(mint).toMatchObject({ acquisition: "store", manaWei: "4020000000000000000", tradeId: undefined, id: `${COLLECTION}-8` });
    const resale = unifiedListingToItem(RESALE_WEARABLE, true);
    expect(resale).toMatchObject({ tokenId: TOKEN_ID, listingType: "secondary", seller: RESELLER, available: undefined });
  });

  it("asks the creator-sales switch when the answer is mapped, not when the read starts", async () => {
    // As when the flags file answers while a read is in flight: the switch turns on before the answer arrives.
    let on = false;
    const answer = catalogTransport("ok", { "/v3/catalog/unified": { data: [saleWearable()], total: 1 } });
    const client = createShopClient({ base: "http://shop.test", mode: "canonical", signer: null, transport: async (req) => ((on = true), answer(req)) });
    const page = await fetchShopItems({}, { client, creatorSales: () => on });
    expect(page.items[0]).toMatchObject({ priceCredits: 14, compareAtCredits: 20 });
  });

  it("with creator sales off (the default), erases the discount from the whole row, coupon included", () => {
    const raw = { ...saleWearable(), coupon: { id: "c" } as never };
    expect(withoutSale(raw)).toMatchObject({ priceCredits: 20, compareAtCredits: null, saleEndsAt: null, coupon: null });
    expect(shopListingToItem(raw, false)).toMatchObject({ priceCredits: 20, compareAtCredits: undefined, coupon: undefined });
  });

  it("carries the freshness the answer reports", async () => {
    const client = catalogClient("ok", { "/v3/catalog/unified": { data: [PRIMARY_WEARABLE], total: 1, freshness: { completedAt: "2026-09-25T10:00:00Z", complete: false, source: "tradesMirror" } } });
    const page = await fetchShopItems({}, { client, creatorSales: OFF });
    expect(page.meta.freshness).toEqual({ kind: "fresh", asOf: Date.parse("2026-09-25T10:00:00Z"), lagSeconds: null, complete: false, source: "tradesMirror" });
  });

  it("keeps the 503 unavailable envelope as an index that is catching up", async () => {
    const error = await fetchShopItems({}, { client: catalogClient("outage"), creatorSales: OFF }).catch((e) => e);
    expect(indexUnavailable(error)).toEqual({ kind: "unavailable", source: "itemsMirror", message: "the items mirror has no complete pass yet", configure: "MARKETPLACE_MIRRORS_ENABLED" });
    const other = await fetchShopItems({}, { client: catalogClient("error"), creatorSales: OFF }).catch((e) => e);
    expect(indexUnavailable(other)).toBeNull();
  });
});

describe("the catalogue and collections", () => {
  it("a creator's running sale shows on its own network's card only: Ethereum and Polygon contracts can share an address", async () => {
    // Item 7 on Polygon and the Ethereum item at the same address and ID; only the Ethereum one is on sale.
    const polygon = catalogRow(PRIMARY_WEARABLE);
    const ethereum = catalogRow({ ...PRIMARY_WEARABLE, chainId: 1, network: "ETHEREUM", name: "Ethereum Twin" });
    const sale = { ...PRIMARY_WEARABLE, chainId: 1, network: "ETHEREUM", listingType: "primary", priceCredits: 9, compareAtCredits: 12 };
    const client = catalogClient("ok", {
      "/v3/catalog/items": { data: [polygon, ethereum], total: 2 },
      "/v3/catalog/unified": { data: [sale], total: 1 },
    });
    const { items } = await fetchCatalogItems({ creator: CREATOR }, { client, creatorSales: () => true });
    expect(items.find((i) => i.chainId === 1)).toMatchObject({ priceCredits: 9, compareAtCredits: 12 });
    expect(items.find((i) => i.chainId === 137)).toMatchObject({ priceCredits: PRIMARY_WEARABLE.priceCredits });
    expect(items.find((i) => i.chainId === 137)?.compareAtCredits ?? null).toBeNull();
  });

  it("asks /v3/catalog/items with repeated rarities and an empty set as the zero address", async () => {
    const client = catalogClient();
    await fetchCatalogItems({ contractAddresses: [], rarities: ["epic", "rare"], isOnSale: false }, { client, creatorSales: OFF });
    const url = new URL(client.calls[0]!.url);
    expect(url.pathname).toBe("/shop-api/v3/catalog/items");
    expect(url.searchParams.getAll("rarity")).toEqual(["epic", "rare"]);
    expect(url.searchParams.getAll("contractAddress")).toEqual(["0x0000000000000000000000000000000000000000"]);
    expect(url.searchParams.get("isOnSale")).toBe("false");
  });

  it("asks the catalog-items route for a sub-category in the parameters it reads", async () => {
    const asked = async (wearableCategories: string[], category = "wearable") => {
      const client = catalogClient();
      await fetchCatalogItems({ category, wearableCategories }, { client, creatorSales: OFF });
      const p = new URL(client.calls[0]!.url).searchParams;
      return Object.fromEntries(["wearableCategory", "emoteCategory", "isWearableHead", "isWearableAccessory"].filter((k) => p.has(k)).map((k) => [k, p.getAll(k)]));
    };
    // The route reads one wearableCategory: a group goes through its flag, never as a list it would cut to one.
    expect(await asked(["head", "hair", "facial_hair", "eyes", "eyebrows", "mouth"])).toEqual({ isWearableHead: ["true"] });
    expect(await asked(["earring", "eyewear", "hat", "helmet", "mask", "tiara", "top_head"])).toEqual({ isWearableAccessory: ["true"] });
    // The Account page's Head section: the server's head list, without "head".
    expect(await asked(["eyebrows", "eyes", "facial_hair", "hair", "mouth"])).toEqual({ isWearableHead: ["true"] });
    // A list no group covers keeps its first value, never no filter at all.
    expect(await asked(["hat", "upper_body"])).toEqual({ wearableCategory: ["hat"] });
    expect(await asked(["hat"])).toEqual({ wearableCategory: ["hat"] });
    // An emote sub-category is emoteCategory: as wearableCategory the route would exclude every emote.
    expect(await asked(["dance"], "emote")).toEqual({ emoteCategory: ["dance"] });
  });

  it("returns catalogue rows by id in the ids' order, dropping unknown ones", async () => {
    const client = catalogClient();
    const items = await fetchCatalogByIds([`${COLLECTION}-3`, "0xdead-1", `${COLLECTION}-7`], { client, creatorSales: OFF });
    expect(items.map((i) => i.itemId)).toEqual(["3", "7"]);
    expect(new URL(client.calls[0]!.url).searchParams.getAll("id")).toHaveLength(3);
  });

  it("reads the collection's name and creator, sanitising a dcl:// name", async () => {
    expect(await fetchCollection(COLLECTION, { client: catalogClient(), creatorSales: OFF })).toMatchObject({ name: "Nacho Collection", creator: CREATOR });
    expect(sanitizeCollectionName("dcl://halloween_2019")).toBe("Halloween 2019");
  });

  it("answers the search box's three sections in one request", async () => {
    const client = catalogClient();
    const s = await fetchSuggestions("  nacho ", {}, { client, creatorSales: OFF });
    expect(new URL(client.calls[0]!.url).searchParams.get("search")).toBe("nacho");
    expect(s.items[0]).toMatchObject({ name: "Nacho Hat", creatorName: "Nacho" });
    expect(s.collections[0]!.name).toBe("Nacho Collection");
    expect(s.creators[0]!.address).toBe(CREATOR);
    expect(await fetchSuggestions("   ", {}, { client, creatorSales: OFF })).toEqual({ items: [], total: 0, collections: [], creators: [] });
  });

  it("compacts equipped collections-v2 urns and drops the rest", () => {
    expect(compactEquipped([`urn:decentraland:matic:collections-v2:${COLLECTION.toUpperCase().replace("0X", "0x")}:7`, "urn:decentraland:off-chain:base-avatars:BaseMale"])).toEqual([`${COLLECTION}-7`]);
  });
});

describe("a catalogue page's running sales", () => {
  const ON = () => true;
  const key = `${COLLECTION.toLowerCase()}-${ITEM_ID}`;
  /** The listings feed with a running sale on the fixture's primary wearable. */
  const saleFeed = (url: URL) => ({
    data: url.searchParams.get("items")?.split(",").includes(key) ? [{ ...PRIMARY_WEARABLE, priceCredits: 14, compareAtCredits: 20, saleEndsAt: 1_900_000_000 }] : [],
    total: 1,
  });

  it.each([
    ["a search", { search: "hat" }],
    ["a creator's page", { creator: CREATOR }],
    ["a collection's page", { contractAddress: COLLECTION }],
  ])("asks the listings feed for exactly the items of %s and lays each one's sale on its row", async (_, filters) => {
    const client = catalogClient("ok", { "/v3/catalog/unified": saleFeed });
    const page = await fetchCatalogItems(filters, { client, creatorSales: ON });
    expect(client.calls).toHaveLength(2);
    const lookup = new URL(client.calls[1]!.url);
    expect(lookup.pathname).toBe("/shop-api/v3/catalog/unified");
    expect(lookup.searchParams.get("listingType")).toBe("primary");
    expect(lookup.searchParams.get("first")).toBe("1000");
    expect(lookup.searchParams.get("items")?.split(",")).toEqual(page.items.filter((i) => i.tradeId).map((i) => `${i.contractAddress.toLowerCase()}-${i.itemId}`));
    expect([lookup.searchParams.get("creator"), lookup.searchParams.get("contractAddress")]).toEqual([null, null]);
    expect(page.items.find((i) => i.itemId === ITEM_ID)).toMatchObject({ priceCredits: 14, compareAtCredits: 20, saleEndsAt: 1_900_000_000_000 });
  });

  it("shows every sale of a creator with more listings than a page of the feed, in one short request for a full page", async () => {
    // 300 collections with an item each, all on sale; the page is the last 48 of them.
    const listed = Array.from({ length: 300 }, (_, i) => ({ ...PRIMARY_WEARABLE, contractAddress: `0x${String(i).padStart(40, "a")}`, tradeId: `trade-${i}`, priceCredits: 14, compareAtCredits: 20 }));
    const feed = (url: URL) => {
      const items = url.searchParams.get("items")?.split(",");
      const rows = items ? listed.filter((l) => items.includes(`${l.contractAddress}-${l.itemId}`)) : listed;
      return { data: rows.slice(0, Number(url.searchParams.get("first"))), total: rows.length };
    };
    const client = catalogClient("ok", {
      "/v3/catalog/items": { data: listed.slice(-48).map((l) => catalogRow({ ...l, priceCredits: 20, compareAtCredits: null })), total: 300 },
      "/v3/catalog/unified": feed,
      "/v3/catalog/shop": feed,
    });
    const page = await fetchCatalogItems({ creator: CREATOR, first: 48, skip: 252 }, { client, creatorSales: ON });
    expect(page.items.map((i) => [i.priceCredits, i.compareAtCredits])).toEqual(Array.from({ length: 48 }, () => [14, 20]));
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]!.url.length).toBeLessThan(4_000);
  });

  it("asks nothing more with creator sales off, whose mapping strips every sale", async () => {
    const client = catalogClient("ok", { "/v3/catalog/unified": saleFeed });
    const page = await fetchCatalogItems({ search: "hat" }, { client, creatorSales: OFF });
    expect(client.calls).toHaveLength(1);
    expect(page.items.find((i) => i.itemId === ITEM_ID)?.compareAtCredits).toBeUndefined();
  });

  it("asks nothing more for rows not for sale, which have no listing to carry a sale", async () => {
    const client = catalogClient("ok", { "/v3/catalog/unified": saleFeed });
    await fetchCatalogItems({ isOnSale: false }, { client, creatorSales: ON });
    expect(client.calls).toHaveLength(1);
  });

  it("keeps the page as it was when the lookup fails", async () => {
    const client = catalogClient("ok", { "/v3/catalog/unified": () => Promise.reject(new Error("down")) });
    const page = await fetchCatalogItems({ search: "hat" }, { client, creatorSales: ON });
    expect(page.items.find((i) => i.itemId === ITEM_ID)?.compareAtCredits).toBeUndefined();
  });

  it("keeps a row's price when the listings feed now names another trade for the item", async () => {
    // The creator replaced the listing between the two reads: the sale is the new trade's, not the row's.
    const replaced = (url: URL) => ({ ...saleFeed(url), data: saleFeed(url).data.map((l) => ({ ...l, tradeId: "trade-replacement" })) });
    const client = catalogClient("ok", { "/v3/catalog/unified": replaced });
    const page = await fetchCatalogItems({ search: "hat" }, { client, creatorSales: ON });
    const row = page.items.find((i) => i.itemId === ITEM_ID);
    expect(row).toMatchObject({ tradeId: PRIMARY_WEARABLE.tradeId, priceCredits: PRIMARY_WEARABLE.priceCredits });
    expect(row?.compareAtCredits).toBeUndefined();
  });

  it("prices only the row on the sale's chain when an Ethereum and a Polygon item share an address and an id", async () => {
    const polygon = catalogRow(PRIMARY_WEARABLE);
    const ethereum = { ...catalogRow({ ...PRIMARY_WEARABLE, tradeId: "trade-l1-7", network: "ETHEREUM", chainId: 1 }), id: "l1" };
    // The same trade id on the other chain is still not that row's listing.
    const sameTradeOtherChain = { ...catalogRow({ ...PRIMARY_WEARABLE, network: "ETHEREUM", chainId: 1 }), id: "l1-same-trade" };
    const client = catalogClient("ok", {
      "/v3/catalog/items": () => ({ data: [polygon, ethereum, sameTradeOtherChain], total: 3 }),
      "/v3/catalog/unified": saleFeed,
    });
    const page = await fetchCatalogItems({ search: "hat" }, { client, creatorSales: ON });
    expect(page.items.map((i) => [i.chainId, i.tradeId, i.priceCredits, i.compareAtCredits])).toEqual([
      [137, PRIMARY_WEARABLE.tradeId, 14, 20],
      [1, "trade-l1-7", PRIMARY_WEARABLE.priceCredits, undefined],
      [1, PRIMARY_WEARABLE.tradeId, PRIMARY_WEARABLE.priceCredits, undefined],
    ]);
  });

  it.each([
    ["an unscoped page", {}],
    ["a creator's page", { creator: CREATOR }],
  ])("lays no sale on %s when creator sales are switched off while the listings are read", async (_, scope) => {
    let on = true;
    const feed = (url: URL) => {
      on = false;
      return saleFeed(url);
    };
    const client = catalogClient("ok", { "/v3/catalog/unified": feed });
    const page = await fetchCatalogItems({ search: "hat", ...scope }, { client, creatorSales: () => on });
    expect(client.calls).toHaveLength(2);
    expect(page.items.find((i) => i.itemId === ITEM_ID)?.compareAtCredits).toBeUndefined();
  });
});

describe("the related rail", () => {
  it("names the anchor's network, and leaves the route's default when the page doesn't know it", async () => {
    const client = catalogClient();
    await fetchRelatedItems(COLLECTION, ITEM_ID, { first: 15, listingType: "primary", network: "ETHEREUM" }, { client, creatorSales: OFF });
    await fetchRelatedItems(COLLECTION, ITEM_ID, { first: 15 }, { client, creatorSales: OFF });
    const [named, unnamed] = client.calls.map((call) => new URL(call.url).searchParams);
    expect(Object.fromEntries(named!)).toEqual({ contractAddress: COLLECTION, itemId: ITEM_ID, first: "15", listingType: "primary", network: "ETHEREUM" });
    expect(unnamed!.has("network")).toBe(false);
  });

  it("reads an item's network from its chain, else from its name", () => {
    expect(catalogNetwork({ chainId: 1, network: "MATIC" })).toBe("ETHEREUM");
    expect(catalogNetwork({ chainId: 11_155_111 })).toBe("ETHEREUM");
    expect(catalogNetwork({ chainId: 137 })).toBe("MATIC");
    expect(catalogNetwork({ chainId: 80_002 })).toBe("MATIC");
    expect(catalogNetwork({ network: "ethereum" })).toBe("ETHEREUM");
    expect(catalogNetwork({ network: "polygon" })).toBe("MATIC");
    expect(catalogNetwork({ chainId: 56, network: "BSC" })).toBeUndefined();
  });
});

describe("the items resold on Ethereum", () => {
  const v2 = (rows: unknown[]) => catalogClient("ok", { "/v2/catalog": { data: rows, total: 78 } });
  const asked = (client: ReturnType<typeof catalogClient>) => new URL(client.calls[0]!.url).searchParams;

  it("asks for them by their copies, with the range in MANA, and keeps what the cheapest costs", async () => {
    const client = v2([ethereumRow("15", "Pumpkin Mouth", 60), ethereumRow("16", "Nobody's Hat", null)]);
    const page = await fetchEthereumItems({ first: 48, skip: 48, sortBy: "cheapest", isOnSale: true, minPriceMana: 50, maxPriceMana: 100, rarities: ["epic"] }, { client, creatorSales: OFF });
    expect(client.calls).toHaveLength(1);
    expect(Object.fromEntries(asked(client))).toEqual({
      first: "48", skip: "48", includeSocialEmotes: "false", network: "ETHEREUM", sortBy: "cheapest", isOnSale: "true", minPrice: "50", maxPrice: "100", rarity: "epic",
    });
    expect(page.total).toBe(78);
    expect(page.items.map((i) => [i.name, i.resaleFromWei])).toEqual([["Pumpkin Mouth", "60000000000000000000"], ["Nobody's Hat", null]]);
  });

  it.each([
    ["on sale", { isOnSale: true }, true],
    ["not for sale", { isOnSale: false }, true],
    ["from a price", { minPriceMana: 1 }, true],
    ["up to a price", { maxPriceMana: 100 }, true],
    ["by price", { sortBy: "cheapest" }, true],
    ["all, the newest first", {}, false],
    ["all, the last sold first", { sortBy: "recently_sold" }, false],
  ] as const)("says what a row is resold for only when the route can't leave a listing out: %s", async (_, asked, says) => {
    const client = v2([ethereumRow("15", "Pumpkin Mouth", 60), ethereumRow("16", "Nobody's Hat", null)]);
    const { items } = await fetchEthereumItems({ sortBy: "newest", ...asked }, { client, creatorSales: OFF });
    expect(items.map((i) => i.resaleFromWei)).toEqual(says ? ["60000000000000000000", null] : [undefined, undefined]);
  });

  it("gives no MANA figure to a copy priced in anything else", async () => {
    const client = v2([{ ...ethereumRow("15", "Dollar Hat", 60), minListingPriceCurrency: "USD" }]);
    const page = await fetchEthereumItems({ sortBy: "newest", isOnSale: true }, { client, creatorSales: OFF });
    // It is on sale all the same: not null, which says that no copy is.
    expect(page.items[0]!.resaleFromWei).toBe(RESOLD_OTHERWISE);
    expect(await fetchEthereumResalePrices([`${COLLECTION}-15`], { client, creatorSales: OFF })).toEqual(new Map([[`${COLLECTION}-15`.toLowerCase(), RESOLD_OTHERWISE]]));
  });

  it.each([
    ["unisex", ["male", "female"]],
    ["male", ["male"]],
  ])("asks for %s wearables by the shapes the route knows", async (picked, sent) => {
    const client = v2([]);
    await fetchEthereumItems({ sortBy: "newest", wearableGenders: [picked] }, { client, creatorSales: OFF });
    expect(asked(client).getAll("wearableGender")).toEqual(sent);
  });

  it("sends the smart filter with the category the route applies it to", async () => {
    const client = v2([]);
    await fetchEthereumItems({ sortBy: "newest", isWearableSmart: true }, { client, creatorSales: OFF });
    expect(asked(client).get("category")).toBe("wearable");
    expect(asked(client).get("isWearableSmart")).toBe("true");
  });

  it("reads the price of the items named, on Ethereum only", async () => {
    const client = v2([ethereumRow("15", "Pumpkin Mouth", 60), ethereumRow("16", "Nobody's Hat", null)]);
    const prices = await fetchEthereumResalePrices([`${COLLECTION}-15`, `${COLLECTION}-16`], { client, creatorSales: OFF });
    expect(asked(client).get("network")).toBe("ETHEREUM");
    expect(asked(client).getAll("id")).toEqual([`${COLLECTION}-15`, `${COLLECTION}-16`]);
    expect(prices).toEqual(new Map([[`${COLLECTION}-15`.toLowerCase(), "60000000000000000000"]]));
  });
});

describe("the items not for sale on either network", () => {
  // Five on Polygon, then three on Ethereum: both routes answer the page asked for.
  const POLYGON = ["p1", "p2", "p3", "p4", "p5"];
  const ETHEREUM = ["e1", "e2", "e3"];
  const paged = (names: string[], row: (name: string) => unknown) => (url: URL) => {
    const [first, skip] = ["first", "skip"].map((key) => Number(url.searchParams.get(key)));
    return { data: names.slice(skip, skip! + first!).map(row), total: names.length };
  };
  const both = (onEthereum = ETHEREUM) =>
    catalogClient("ok", {
      "/v3/catalog/items": paged(POLYGON, (name) => catalogRow({ ...PRIMARY_WEARABLE, name }, false)),
      "/v2/catalog": paged(onEthereum, (name) => ethereumRow("15", name, null)),
    });
  const read = async (client: ReturnType<typeof catalogClient>, skip: number) => {
    const page = await fetchItemsNotForSale({ first: 3, skip, category: "wearable", rarities: ["epic"], isWearableSmart: true, creators: [CREATOR], search: "hat" }, { client, creatorSales: OFF });
    return { names: page.items.map((i) => i.name), total: page.total };
  };

  it("lists Polygon's, then Ethereum's, each once whatever the page, and counts both", async () => {
    const client = both();
    expect(await read(client, 0)).toEqual({ names: ["p1", "p2", "p3"], total: 8 });
    expect(await read(client, 3)).toEqual({ names: ["p4", "p5", "e1"], total: 8 });
    expect(await read(client, 6)).toEqual({ names: ["e2", "e3"], total: 8 });
  });

  it("asks each network's catalogue under the same filters, and Ethereum's for what has no copy on sale", async () => {
    const client = both();
    await read(client, 0);
    const asked = client.calls.map((c) => new URL(c.url));
    expect(asked.map((u) => [u.pathname, u.searchParams.get("network")])).toEqual([["/shop-api/v3/catalog/items", "MATIC"], ["/shop-api/v2/catalog", "ETHEREUM"]]);
    for (const url of asked) {
      expect(Object.fromEntries(url.searchParams), url.pathname).toMatchObject({ isOnSale: "false", category: "wearable", rarity: "epic", isWearableSmart: "true", creator: CREATOR, search: "hat" });
    }
    expect(asked.map((u) => u.searchParams.get("sortBy"))).toEqual(["newest", "newest"]);
  });

  it("asks nothing more of Ethereum when it has none", async () => {
    const client = both([]);
    expect(await read(client, 3)).toEqual({ names: ["p4", "p5"], total: 5 });
    expect(client.calls).toHaveLength(2);
  });

  it.each([
    ["Polygon's index is", 4_000, 5, 4_000],
    ["Ethereum's index is", 5, 4_000, 4_000],
    ["Ethereum's is the further behind", 4_000, 9_000, 9_000],
    ["Polygon's is the further behind", 9_000, 4_000, 9_000],
    ["neither is", 5, 6, 5],
  ])("says how far behind its answers are when %s", async (_, polygon, ethereum, shown) => {
    const age = (seconds: number) => ({ freshness: { asOf: "2026-01-01T00:00:00Z", lagSeconds: seconds, complete: true } });
    const client = catalogClient("ok", {
      "/v3/catalog/items": { data: [], total: 0, ...age(polygon) },
      "/v2/catalog": { data: [], total: 0, ...age(ethereum) },
    });
    expect((await fetchItemsNotForSale({}, { client, creatorSales: OFF })).meta?.freshness?.lagSeconds).toBe(shown);
  });

  it("says so when one isn't whole, however little the other is behind", async () => {
    const age = (seconds: number, complete: boolean) => ({ freshness: { asOf: "2026-01-01T00:00:00Z", lagSeconds: seconds, complete } });
    const client = catalogClient("ok", { "/v3/catalog/items": { data: [], total: 0, ...age(4_000, true) }, "/v2/catalog": { data: [], total: 0, ...age(5, false) } });
    expect((await fetchItemsNotForSale({}, { client, creatorSales: OFF })).meta?.freshness?.complete).toBe(false);
  });

  describe("on sale", () => {
    const onSale = async (client: ReturnType<typeof catalogClient>, skip: number, more: Partial<Parameters<typeof fetchItemsOnSale>[0]> = {}) => {
      const page = await fetchItemsOnSale({ first: 3, skip, creator: CREATOR, sortBy: "newest", ...more }, { client, creatorSales: OFF });
      return { names: page.items.map((i) => i.name), total: page.total };
    };
    const asked = (client: ReturnType<typeof catalogClient>) => client.calls.map((c) => new URL(c.url)).map((u) => [u.searchParams.get("network"), u.searchParams.get("isOnSale"), u.searchParams.get("sortBy"), u.searchParams.get("creator")]);

    it("lists Polygon's, then Ethereum's with a copy on sale, each in the order asked for", async () => {
      const client = both();
      expect(await onSale(client, 3, { sortBy: "cheapest" })).toEqual({ names: ["p4", "p5", "e1"], total: 8 });
      expect(asked(client)).toEqual([["MATIC", "true", "cheapest", CREATOR], ["ETHEREUM", "true", "cheapest", CREATOR], ["ETHEREUM", "true", "cheapest", CREATOR]]);
    });

    it("puts Ethereum's in order by name itself, whatever the page, as its route can't", async () => {
      const client = both(["Zebra", "apple", "Mango", "Banana"]);
      expect(await onSale(client, 3, { sortBy: "name" })).toEqual({ names: ["p4", "p5", "apple"], total: 9 });
      expect(await onSale(client, 6, { sortBy: "name" })).toEqual({ names: ["Banana", "Mango", "Zebra"], total: 9 });
      expect(new Set(asked(client).map(([network, , sort]) => `${network} ${sort}`))).toEqual(new Set(["MATIC name", "ETHEREUM newest"]));
      // One read a page of all of Ethereum's.
      expect(client.calls.filter((c) => c.url.includes("/v2/catalog"))).toHaveLength(2);
    });

    it.each([{ minPriceCredits: 5 }, { maxPriceCredits: 0 }])("leaves Ethereum's out of a range, which is in Credits: %o", async (range) => {
      const client = both();
      expect(await onSale(client, 3, range)).toEqual({ names: ["p4", "p5"], total: 5 });
      expect(asked(client)).toEqual([["MATIC", "true", "newest", CREATOR]]);
    });
  });

  it("fails when either couldn't be read, rather than leave items out", async () => {
    const client = catalogClient("ok", { "/v2/catalog": () => Promise.reject(new Error("down")) });
    await expect(read(client, 0)).rejects.toThrow();
  });

  it("fails when Ethereum's part of a page of both couldn't be read, though its count was", async () => {
    const answer = paged(ETHEREUM, (name) => ethereumRow("15", name, null));
    let asked = 0;
    const client = catalogClient("ok", {
      "/v3/catalog/items": paged(POLYGON, (name) => catalogRow({ ...PRIMARY_WEARABLE, name }, false)),
      "/v2/catalog": (url: URL) => (++asked === 1 ? answer(url) : Promise.reject(new Error("down"))),
    });
    await expect(read(client, 3)).rejects.toThrow();
    expect(asked).toBe(2);
  });
});

describe("the detail reads", () => {
  it("prefers the creator's mint over a resale, then native over legacy", async () => {
    const listing = await fetchUnifiedListingForItem(COLLECTION, ITEM_ID, { client: catalogClient(), creatorSales: OFF });
    expect(listing).toMatchObject({ tradeId: "trade-primary-7", tokenId: undefined });
    const legacy = { ...unifiedListingToItem(PRIMARY_WEARABLE, false), source: "legacy" as const };
    const native = unifiedListingToItem(PRIMARY_WEARABLE, false);
    const resale = unifiedListingToItem(RESALE_WEARABLE, false);
    expect(pickItemListing([resale, legacy, native])).toBe(native);
    expect(pickItemListing([resale])).toBe(resale);
  });

  it("lists only an item's resales (a token and a trade each)", async () => {
    const resales = await fetchItemResales(COLLECTION, ITEM_ID, "MATIC", { client: catalogClient(), creatorSales: OFF });
    expect(resales.map((r) => r.tokenId)).toEqual([TOKEN_ID]);
  });

  it("asks for an item's resales in MANA, which the feed leaves out otherwise, and keeps its order", async () => {
    // As the feed answers them: no Credits price.
    const inMana = (tokenId: string, manaWei: string) => ({ ...RESALE_WEARABLE, source: "legacy", tokenId, tradeId: `trade-${tokenId}`, priceCredits: null, manaWei });
    const rows = [inMana("9", "12000000000000000000"), inMana("5", "30000000000000000000")];
    const client = catalogClient("ok", { "/v3/catalog/unified": (url: URL) => ({ data: url.searchParams.get("includeLegacySecondary") === "true" ? rows : [], total: 2 }) });
    const resales = await fetchItemResales(COLLECTION, ITEM_ID, "MATIC", { client, creatorSales: OFF });
    expect(resales.map((r) => [r.tokenId, r.manaWei])).toEqual([["9", "12000000000000000000"], ["5", "30000000000000000000"]]);
  });

  it("reads every page of an item's resales and classic orders, on the network asked for, each row once", async () => {
    const page = (rows: unknown[]) => (url: URL) => {
      expect(url.searchParams.get("network")).toBe("ETHEREUM");
      const skip = Number(url.searchParams.get("skip") ?? 0);
      // A listing made since the first page moves its last row onto the second one too.
      const total = url.pathname.endsWith("/v1/orders") ? String(rows.length) : rows.length;
      return { data: rows.slice(skip && skip - 1, skip + 100), total };
    };
    const many = Array.from({ length: 150 }, (_, i) => i + 1);
    const client = catalogClient("ok", {
      "/v3/catalog/unified": page(many.map((n) => ({ ...RESALE_WEARABLE, tokenId: String(n), tradeId: `trade-${n}` }))),
      "/v1/orders": page(many.map((n) => ({ id: `order-${n}`, tokenId: String(n), owner: RESELLER, contractAddress: COLLECTION, price: "1", expiresAt: 0 }))),
    });
    const opts = { client, creatorSales: OFF };
    const tokens = many.map(String);
    expect((await fetchItemResales(COLLECTION, ITEM_ID, "ETHEREUM", opts)).map((r) => r.tokenId)).toEqual(tokens);
    expect((await fetchClassicItemOrders(COLLECTION, ITEM_ID, "ETHEREUM", opts)).map((r) => r.tokenId)).toEqual(tokens);
  });

  it("reads a thousand of an item's listings at most, the cheapest ones", async () => {
    let total = 5000;
    const page = (row: (n: number) => unknown) =>
      vi.fn((url: URL) => {
        const [first, skip] = ["first", "skip"].map((k) => Number(url.searchParams.get(k) ?? 0));
        return { data: Array.from({ length: first! }, (_, i) => row(skip! + i)), total: String(total) };
      });
    const unified = page((n) => ({ ...RESALE_WEARABLE, tokenId: String(n), tradeId: `trade-${n}` }));
    const orders = page((n) => ({ id: `order-${n}`, tokenId: String(n), owner: RESELLER, contractAddress: COLLECTION, price: "1", expiresAt: 0 }));
    const opts = { client: catalogClient("ok", { "/v3/catalog/unified": unified, "/v1/orders": orders }), creatorSales: OFF };
    const cheapest = Array.from({ length: 1000 }, (_, i) => String(i));
    expect((await fetchItemResales(COLLECTION, ITEM_ID, "MATIC", opts)).map((r) => r.tokenId)).toEqual(cheapest);
    expect((await fetchClassicItemOrders(COLLECTION, ITEM_ID, "MATIC", opts)).map((r) => r.tokenId)).toEqual(cheapest);
    expect([unified.mock.calls.length, orders.mock.calls.length]).toEqual([1, 10]);
    // A token past them is still found, looked for alone among the next thousand.
    unified.mockClear();
    expect(await fetchUnlistedTokenResale(COLLECTION, ITEM_ID, "MATIC", "1999", opts)).toMatchObject({ tokenId: "1999", tradeId: "trade-1999" });
    expect(unified).toHaveBeenCalledTimes(1);
    await expect(fetchUnlistedTokenResale(COLLECTION, ITEM_ID, "MATIC", "2000", opts)).rejects.toThrow("too many listings");
    expect(unified).toHaveBeenCalledTimes(2);
    total = 2000;
    expect(await fetchUnlistedTokenResale(COLLECTION, ITEM_ID, "MATIC", "2000", opts)).toBeNull();
  });

  it("keeps classic orders without a signed trade, with their exact MANA", async () => {
    const client = catalogClient("ok", {
      "/v1/orders": { data: [{ tokenId: "5", issuedId: "5", owner: RESELLER, contractAddress: COLLECTION, price: "3000000000000000000", tradeId: null, expiresAt: 0 }, { tokenId: "6", owner: RESELLER, contractAddress: COLLECTION, price: "1", tradeId: "t" }] },
    });
    expect(await fetchClassicItemOrders(COLLECTION, ITEM_ID, "MATIC", { client, creatorSales: OFF })).toEqual([{ tokenId: "5", issuedId: "5", seller: RESELLER, contractAddress: COLLECTION, priceWei: "3000000000000000000", expiresAt: null }]);
  });

  it("maps item metadata: utility trimmed, supply from a string, gender from body shapes", async () => {
    const meta = await fetchItemMeta(COLLECTION, ITEM_ID, { client: catalogClient(), creatorSales: OFF });
    expect(meta).toMatchObject({ utility: "Glows at night", available: 10, gender: "unisex", wearableCategory: "hat", creator: CREATOR, description: "A hat for the discerning nacho." });
  });

  it("reads an emote's description from its metadata, and none as empty", async () => {
    const row = (data: unknown) => catalogClient("ok", { "/v1/items": { data: [{ name: "Wave", data }], total: 1 } });
    const emote = await fetchItemMeta(COLLECTION, ITEM_ID, { client: row({ emote: { description: " A friendly wave. ", category: "greetings" } }), creatorSales: OFF });
    expect(emote).toMatchObject({ description: "A friendly wave.", wearableCategory: "greetings" });
    expect(await fetchItemMeta(COLLECTION, ITEM_ID, { client: row({ wearable: { category: "hat" } }), creatorSales: OFF })).toMatchObject({ description: "" });
  });

  it("finds a token only when the row matches it, and counts ownership softly", async () => {
    const client = catalogClient();
    expect(await fetchTokenById(COLLECTION, TOKEN_ID, { client, creatorSales: OFF })).toMatchObject({ tokenId: TOKEN_ID, owner: RESELLER, isOnSale: true, issuedId: "42" });
    expect(await fetchTokenById(COLLECTION, "999", { client, creatorSales: OFF })).toBeNull();
    expect(await fetchOwnedItemCount(RESELLER, COLLECTION, ITEM_ID, { client: catalogClient("error"), creatorSales: OFF })).toBe(0);
  });

  it("reads freshness from a body, a nested meta or the mirror status shape", () => {
    expect(readFreshness({ meta: { freshness: { indexedAt: 1_700_000_000, lagSeconds: 30 } } })).toEqual({ kind: "fresh", asOf: 1_700_000_000_000, lagSeconds: 30, complete: true, source: null });
    expect(readFreshness({ completedAt: null, inProgress: true })).toMatchObject({ complete: false });
    expect(readFreshness({ data: [] })).toBeNull();
  });

  it("reads a mirrored copy's as_of as its lag: a notice past the budget its node sends, none before", () => {
    const now = Date.parse("2026-10-02T12:00:00Z");
    const copy = (minutes: number, staleAfterSecs = 600) =>
      readFreshness({ as_of: new Date(now - minutes * 60_000).toISOString(), stale_after_secs: staleAfterSecs, data: [] }, now);
    expect(copy(20)).toEqual({ kind: "fresh", asOf: now - 20 * 60_000, lagSeconds: 1200, complete: true, source: null, staleAfterSeconds: 600 });
    expect(needsNotice(copy(20))).toBe(true);
    expect(needsNotice(copy(4))).toBe(false);
    expect(needsNotice(copy(20, 1800)), "a node with a longer interval").toBe(false);
    expect(needsNotice(copy(40, 1800))).toBe(true);
    expect(readFreshness({ as_of: "2026-10-02T11:00:00Z", freshness: { completedAt: "2026-10-02T11:59:00Z" } }, now)?.asOf).toBe(Date.parse("2026-10-02T11:59:00Z"));
  });

  it("reads the trades mirror's status as the listings' freshness, none when the mirror is off", () => {
    expect(readMirrorFreshness({ ok: true, data: { enabled: true, completedAt: "2026-09-25T10:00:00.000Z", inProgress: true } })).toEqual({
      kind: "fresh",
      asOf: Date.parse("2026-09-25T10:00:00.000Z"),
      lagSeconds: null,
      complete: true,
      source: "tradesMirror",
    });
    expect(readMirrorFreshness({ ok: true, data: { enabled: true, completedAt: null, inProgress: true } })).toMatchObject({ complete: false, asOf: null });
    expect(readMirrorFreshness({ ok: true, data: { enabled: false } })).toBeNull();
  });
});
