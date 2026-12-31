import { describe, expect, it } from "vitest";

import { itemsFilterDefaults, itemsGrid, itemsPageIndex, itemsPageRequest, itemsQuery, networkRequestedIn } from "./itemsGrid";
import { readUrlFilters } from "./urlFilters";

describe("itemsGrid", () => {
  it("keeps the first page cache key and starts later pages at an exact offset", () => {
    const key = ["shop-items", { sortBy: "newest" }];
    expect(itemsPageRequest(key, itemsPageIndex(new URLSearchParams("page=1")))).toEqual({ key, skip: 0 });
    expect(itemsPageRequest(key, itemsPageIndex(new URLSearchParams("page=3")))).toEqual({ key: [...key, 96], skip: 96 });
  });

  it("defaults invalid or unsafe page numbers to the first page", () => {
    for (const value of ["0", "-1", "1.2", "1e2", "abc", "9007199254740992"]) {
      expect(itemsPageIndex(new URLSearchParams({ page: value })), value).toBe(0);
    }
  });

  it("restores a search from a shared URL with empty list entries and an unknown sort", () => {
    const params = new URLSearchParams("q=+Hat+&rarities=rare,,epic,&smart=1&sort=unknown&from=shared");
    const { rawQuery, q } = itemsQuery(params);
    expect(rawQuery).toBe("Hat");
    const defaults = itemsFilterDefaults(q, false);
    const filters = readUrlFilters(params, defaults);
    expect(filters.rarities).toEqual(["rare", "epic"]);
    expect(filters).not.toHaveProperty("from");
    expect(itemsGrid(filters, q, false).key).toEqual(["catalog-items", expect.objectContaining({
      search: "hat", rarities: ["rare", "epic"], isWearableSmart: undefined, sortBy: "relevance",
    })]);
    expect(defaults.rarities).toEqual([]);
  });

  it("keeps the price range on every status that has prices, not only on the on-sale grid", () => {
    for (const status of ["on_sale", "all"]) {
      const { key } = itemsGrid({ ...itemsFilterDefaults("", false), status, priceMin: "5", priceMax: "20" }, "", false);
      expect(key?.[1], status).toMatchObject({ minPriceCredits: 5, maxPriceCredits: 20 });
    }
    // Nothing not for sale has a price: a range there would empty the grid.
    const { key } = itemsGrid({ ...itemsFilterDefaults("", false), status: "not_for_sale", priceMin: "5", priceMax: "20" }, "", false);
    expect(key?.[1]).toMatchObject({ minPriceCredits: undefined, maxPriceCredits: undefined });
  });

  it("asks both reads for the network picked, and starts Ethereum on every status", () => {
    const read = (query: string, scope?: Parameters<typeof itemsGrid>[3]) => {
      const params = new URLSearchParams(query);
      return itemsGrid(readUrlFilters(params, itemsFilterDefaults("", false, networkRequestedIn(params))), "", false, scope).key;
    };
    expect(read("network=ethereum")).toEqual(["catalog-items", expect.objectContaining({ network: "ETHEREUM" })]);
    expect(read("network=ethereum&status=on_sale")).toEqual(["shop-items", expect.objectContaining({ network: "ETHEREUM" })]);
    expect(read("network=polygon")).toEqual(["shop-items", expect.objectContaining({ network: "MATIC" })]);
    for (const query of ["", "network=all", "network=solana", "network=constructor"]) {
      expect(read(query), query).toEqual(["shop-items", expect.objectContaining({ network: undefined })]);
    }
    expect(read("network=ethereum", { contracts: ["0xc1"], lockStatus: "on_sale" })).toEqual(["shop-items", expect.objectContaining({ network: undefined })]);
  });

  describe("with what owners resell on Ethereum", () => {
    const read = (query: string, scope: Parameters<typeof itemsGrid>[3] = {}, q = "") => {
      const params = new URLSearchParams(query);
      return itemsGrid(readUrlFilters(params, itemsFilterDefaults(q, params.get("deals") === "true", networkRequestedIn(params), true)), q, true, { ethereumResales: true, ...scope });
    };

    it("starts Ethereum on what is on sale, as the other networks, and reads it by its copies", () => {
      const grid = read("network=ethereum&manaMin=50&manaMax=100");
      expect(grid).toMatchObject({ defaultStatus: "on_sale", status: "on_sale", resold: true, isUnified: false });
      expect(grid.key).toEqual(["ethereum-items", expect.objectContaining({ isOnSale: true, minPriceMana: 50, maxPriceMana: 100 })]);
      expect(read("network=ethereum", {}, "hat").status).toBe("all");
    });

    it("reads a range in the money it was typed in, and none in the other's", () => {
      const both = "priceMin=5&priceMax=20&manaMin=50&manaMax=100";
      expect(read(`network=ethereum&${both}`)).toMatchObject({ priceKeys: ["manaMin", "manaMax"], priceMin: "50", priceMax: "100", min: 50, max: 100 });
      for (const [query, scope] of [["network=ethereum", { ethereumResales: false }], ["network=ethereum&deals=true", {}], ["network=ethereum&category=emote", {}], ["network=polygon", {}], ["", {}]] as const) {
        expect(read(`${query}&${both}`, scope), query).toMatchObject({ priceKeys: ["priceMin", "priceMax"], priceMin: "5", priceMax: "20", min: 5, max: 20 });
      }
      expect(read("network=ethereum&priceMin=5&priceMax=20").key).toEqual(read("network=ethereum").key);
      expect(read("network=polygon&manaMin=50&manaMax=100").key).toEqual(read("network=polygon").key);
    });

    it("tells apart every status, with no range on what isn't for sale", () => {
      expect(read("network=ethereum&status=all").key?.[1]).toMatchObject({ isOnSale: undefined });
      expect(read("network=ethereum&status=not_for_sale&manaMin=5").key?.[1]).toMatchObject({ isOnSale: false, minPriceMana: undefined });
      const unsold = read("network=ethereum&status=not_for_sale&sort=price-asc");
      expect(unsold.sortOptions.map((s) => s.key)).toEqual(["newest"]);
      expect(unsold.key?.[1]).toMatchObject({ sortBy: "newest" });
    });

    it("offers only the sorts that read has, and falls back to the newest", () => {
      for (const [query, server] of [["", "newest"], ["&sort=price-asc", "cheapest"], ["&sort=price-desc", "most_expensive"], ["&sort=name", "newest"]]) {
        const grid = read(`network=ethereum${query}`);
        expect(grid.sortOptions.map((s) => s.key)).toEqual(["newest", "price-asc", "price-desc"]);
        expect(grid.sortOption.server, query).toBe(server);
        expect(grid.key?.[1], query).toMatchObject({ sortBy: server });
      }
      expect(read("network=ethereum", {}, "hat").sortOption.key).toBe("newest");
    });

    it("leaves what has a copy on sale out of Not for Sale on every network, always the newest first", () => {
      for (const [query, q] of [["", ""], ["&sort=name", ""], ["&sort=price-asc", ""], ["", "hat"], ["&sort=relevance", "hat"]] as const) {
        const grid = read(`status=not_for_sale${query}`, {}, q);
        expect(grid, query).toMatchObject({ unsold: true, resold: false, isUnified: false, sortOption: { key: "newest" } });
        expect(grid.key, query).toEqual(["items-not-for-sale", expect.objectContaining({ isOnSale: false, network: undefined, sortBy: "newest" })]);
        expect(grid.sortOptions.map((s) => s.key), query).toEqual(["newest"]);
      }
      expect(read("status=all", {}, "hat").sortOption.key).toBe("relevance");
      for (const [query, scope] of [["status=not_for_sale", { ethereumResales: false }], ["status=not_for_sale&network=polygon", {}], ["status=not_for_sale&network=ethereum", {}], ["status=all", {}], ["", {}]] as const) {
        expect(read(query, scope).unsold, query).toBe(false);
        expect(read(query, scope).key?.[0], query).not.toBe("items-not-for-sale");
      }
      expect(read("status=not_for_sale&deals=true")).toMatchObject({ unsold: false, key: null });
    });

    it("changes nothing of the other networks, of Deals nor of a page scoped to its contracts", () => {
      for (const [query, scope] of [["", {}], ["network=polygon", {}], ["network=polygon&status=all", {}], ["network=ethereum&deals=true", {}], ["network=ethereum", { contracts: ["0xc1"], lockStatus: "on_sale" }]] as const) {
        const params = new URLSearchParams(query);
        const without = itemsGrid(readUrlFilters(params, itemsFilterDefaults("", params.get("deals") === "true", networkRequestedIn(params))), "", true, scope as Parameters<typeof itemsGrid>[3]);
        const grid = read(query, scope as Parameters<typeof itemsGrid>[3]);
        expect(grid.resold, query).toBe(false);
        expect(grid.key, query).toEqual(without.key);
        expect(grid.sortOptions, query).toEqual(without.sortOptions);
      }
    });
  });

  it("reads emotes on no network of their own, whatever the URL says, and keeps their sorts by name and relevance", () => {
    for (const ethereumResales of [false, true]) {
      const read = (query: string, q = "") => {
        const params = new URLSearchParams(query);
        return itemsGrid(readUrlFilters(params, itemsFilterDefaults(q, false, networkRequestedIn(params), ethereumResales)), q, false, { ethereumResales });
      };
      for (const network of ["ethereum", "polygon"]) {
        for (const query of ["", "&priceMin=5", "&status=all", "&status=not_for_sale", "&status=not_for_sale&sort=name"]) {
          const { fetchPage: _, ...grid } = read(`category=emote&network=${network}${query}`);
          const { fetchPage: __, ...without } = read(`category=emote${query}`);
          expect(grid, `${network}${query}`).toEqual(without);
          expect(grid, `${network}${query}`).toMatchObject({ network: "all", resold: false, unsold: false });
        }
      }
      expect(read("category=emote&network=ethereum")).toMatchObject({ defaultStatus: "on_sale", status: "on_sale", isUnified: true });
      expect(read("category=emote&status=not_for_sale&sort=name").key).toEqual(["catalog-items", expect.objectContaining({ category: "emote", isOnSale: false, sortBy: "name" })]);
      expect(read("category=emote&status=not_for_sale", "wave").sortOptions.map((s) => s.key)).toEqual(["relevance", "newest", "price-asc", "price-desc", "name"]);
      expect(read("category=wearable&network=ethereum").network).toBe("ethereum");
    }
  });

  it("sends Smart with wearables only, on every read", () => {
    const read = (category: string, state: object, scope = {}) => itemsGrid({ ...itemsFilterDefaults("", false), category, smart: true, ...state }, "", false, scope);
    for (const [name, state, scope, field] of [
      ["the listings feed", { status: "on_sale" }, {}, "isSmart"],
      ["the catalogue", { status: "all" }, {}, "isWearableSmart"],
      ["Ethereum's", { network: "ethereum" }, { ethereumResales: true }, "isWearableSmart"],
      ["what is not for sale", { status: "not_for_sale" }, { ethereumResales: true }, "isWearableSmart"],
    ] as const) {
      for (const category of ["all", "wearable"]) {
        expect(read(category, state, scope).smart, name).toBe(true);
        expect(read(category, state, scope).key?.[1], name).toMatchObject({ category, [field]: true });
      }
      expect(read("emote", state, scope).smart, name).toBe(false);
      const emotes = read("emote", state, scope).key?.[1] as Record<string, unknown>;
      expect([emotes.category, emotes.isSmart, emotes.isWearableSmart], name).toEqual(["emote", undefined, undefined]);
    }
  });

  it("asks for items not on sale when the status says so", () => {
    const { key, isUnified } = itemsGrid({ ...itemsFilterDefaults("", false), status: "not_for_sale" }, "", false);
    expect(isUnified).toBe(false);
    expect(key).toEqual(["catalog-items", expect.objectContaining({ isOnSale: false })]);
  });

  it("reads Deals from the listings feed whatever the status, as a search defaults to All", () => {
    const { key, isUnified } = itemsGrid({ ...itemsFilterDefaults("hat", true), deals: true }, "hat", true);
    expect(isUnified).toBe(true);
    expect(key).toEqual(["shop-items", expect.objectContaining({ discounted: true, onSale: true, search: "hat" })]);
  });

  it("selects nothing for Deals with Not for Sale, since every deal is on sale", () => {
    const { key } = itemsGrid({ ...itemsFilterDefaults("", true), deals: true, status: "not_for_sale" }, "", true);
    expect(key).toBeNull();
  });

  it("keys a page by the creator-sales rollout, so a page read before the switch is not the answer after it", () => {
    for (const status of ["all", "on_sale"]) {
      const filters = { ...itemsFilterDefaults("hat", false), status };
      const off = itemsGrid(filters, "hat", false).key;
      const on = itemsGrid(filters, "hat", true).key;
      expect(off?.[0], status).toBe(on?.[0]);
      expect(off, status).not.toEqual(on);
      expect(on?.[1], status).toMatchObject({ creatorSales: true });
    }
  });

  it("leaves Deals off the read while creator sales are off", () => {
    const { key, isUnified } = itemsGrid({ ...itemsFilterDefaults("hat", false), deals: true }, "hat", false);
    expect(isUnified).toBe(false);
    expect(key?.[0]).toBe("catalog-items");
  });

  it("asks for primary sales only without the Marketplace, and for every kind with it", () => {
    const onSale = { ...itemsFilterDefaults("", false), status: "on_sale" };
    expect(itemsGrid(onSale, "", false).key?.[1]).toMatchObject({ listingType: "primary" });
    expect(itemsGrid(onSale, "", false, { marketplace: true }).key?.[1]).toMatchObject({ listingType: undefined });
  });

  it("asks the listings feed for a page's single items beside its contracts, and for them alone when it has no contracts", () => {
    const onSale = { ...itemsFilterDefaults("", false), status: "on_sale" };
    const both = itemsGrid(onSale, "", false, { contracts: ["0xc1"], itemIds: ["0xc2-7"], lockStatus: "on_sale" });
    expect(both.key).toEqual(["shop-items", expect.objectContaining({ contractAddresses: ["0xc1"], itemIds: ["0xc2-7"] })]);
    const single = itemsGrid(onSale, "", false, { contracts: [], itemIds: ["0xc2-7"], lockStatus: "on_sale" });
    expect(single.key).toEqual(["shop-items", expect.objectContaining({ contractAddresses: undefined, itemIds: ["0xc2-7"] })]);
    expect(itemsGrid(onSale, "", false, { contracts: [], itemIds: [], lockStatus: "on_sale" }).key).toBeNull();
    expect(itemsGrid(onSale, "", false).key?.[1]).toMatchObject({ itemIds: undefined });
  });
});
