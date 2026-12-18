import { describe, expect, it, vi } from "vitest";

import { LAND_NETWORKS, landTokenId } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { orgResultSchema, type OrgRequest } from "./org-catalog";
import { readOrgCatalog } from "./org-catalog.server";

const contractAddress = "0x1111111111111111111111111111111111111111";
const owner = "0x2222222222222222222222222222222222222222";
const expiresAt = 4_000_000_000;
const listing = {
  name: "Star", category: "emote", rarity: "rare", contractAddress, itemId: "0", tokenId: null,
  listingType: "primary", network: "MATIC", chainId: CHAIN.POLYGON, priceCredits: 9, available: 3,
  saleEndsAt: expiresAt, compareAtCredits: 12, saleUnitsLeft: 2, thumbnail: "https://other.example/art",
  tradeId: "private-id", coupon: { signature: "secret" }, seller: owner,
};
const { land, estate } = LAND_NETWORKS[CHAIN.ETHEREUM];
const tokenId = landTokenId(-1, -1);
const nft = {
  name: "A parcel", contractAddress: land, tokenId, id: land + "-" + tokenId, activeOrderId: "order",
  network: "ETHEREUM", chainId: CHAIN.ETHEREUM, owner, category: "parcel",
  data: { parcel: { x: "-1", y: "-1", description: "Downtown" } }, image: "https://other.example/map.png",
};
const order = {
  id: "order", status: "open", owner, contractAddress: land, tokenId, price: "2026000000000000000",
  network: "ETHEREUM", chainId: CHAIN.ETHEREUM, expiresAt, buyer: "", tradeId: "id",
};
const estateKey = { contractAddress: estate, tokenId: "6539" };
const estateListing = {
  nft: { ...nft, ...estateKey, category: "estate", id: estate + "-6539", data: { estate: { size: 8 } } },
  order: { ...order, ...estateKey, expiresAt: expiresAt * 1000 },
};
const items = { op: "items", page: 1 } as const;
const lands = { op: "lands", page: 1 } as const;
const read = (input: OrgRequest, data: unknown[], creatorSales = true) =>
  readOrgCatalog(input, creatorSales, async () => ({ data, total: data.length }));

describe("the public primary sales feed", () => {
  it("sends only the grouped primary query and strips private fields, credentials, coupons and image URLs", async () => {
    const get = vi.fn(async (_path: string) => ({ data: [listing], total: 97 }));
    const result = await readOrgCatalog({ ...items, category: "emote", q: "new & cool", deals: true, sort: "price-asc", page: 2 }, true, get);
    expect(get).toHaveBeenCalledTimes(1);
    const url = new URL(get.mock.calls[0][0], "https://market.example");
    expect(url.pathname).toBe("/v3/catalog/unified");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      first: "48", skip: "48", groupBy: "item", listingType: "primary", onSale: "true",
      search: "new & cool", category: "emote", sortBy: "cheapest", discounted: "true",
    });
    expect(orgResultSchema.parse(result)).toEqual({
      rows: [{
        name: "Star", category: "emote", contractAddress, itemId: "0", rarity: "rare",
        priceCredits: 9, compareAtCredits: 12, saleEndsAt: expiresAt * 1000, available: 3,
      }],
      page: 2, pageCount: 3, partial: false, hasNext: true,
    });
  });

  it("uses the original credit price if creator sales are disabled", async () => {
    const { rows: [row] } = await read(items, [listing], false);
    expect(row.priceCredits).toBe(12);
    expect(row.compareAtCredits).toBeUndefined();
    expect(row.saleEndsAt).toBeUndefined();
  });

  it.each([null, undefined])("keeps an open-ended discount with saleEndsAt=%s while units remain", async (saleEndsAt) => {
    const data = [{ ...listing, saleEndsAt }];
    const { rows } = orgResultSchema.parse(await read({ ...items, deals: true }, data));
    expect(rows[0]).toMatchObject({ priceCredits: 9, compareAtCredits: 12 });
    expect(rows[0].saleEndsAt).toBeUndefined();
    expect((await read(items, data, false)).rows[0].priceCredits).toBe(12);
    expect((await read({ ...items, deals: true }, [{ ...data[0], saleUnitsLeft: 0 }])).rows).toEqual([]);
  });

  it.each([{ saleEndsAt: 1 }, { saleUnitsLeft: 0 }])("drops a discount that is no longer available (%o)", async (changes) => {
    const data = [{ ...listing, ...changes }];
    expect((await read(items, data)).rows[0].priceCredits).toBe(12);
    expect((await read({ ...items, deals: true }, data)).rows).toEqual([]);
  });

  it("looks up the exact contract and item and rejects another result", async () => {
    const get = vi.fn(async (_path: string) => ({ data: [listing], total: 1 }));
    const { rows } = await readOrgCatalog({ op: "item", contractAddress, itemId: "7" }, true, get);
    const params = new URL(get.mock.calls[0][0], "https://market.example").searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ contractAddress, itemId: "7", first: "1", listingType: "primary" });
    expect(rows).toEqual([]);
  });

  it("keeps the requested item in a multi-item collection and normalizes its discount expiry", async () => {
    const input = { op: "item", contractAddress, itemId: "3" } as const;
    const item = { ...listing, itemId: "3", saleEndsAt: expiresAt * 1000 };
    expect((await read(input, [item])).rows[0]).toMatchObject({ itemId: "3", priceCredits: 9, saleEndsAt: expiresAt * 1000 });
    expect((await read(input, [{ ...item, contractAddress: owner }])).rows).toEqual([]);
  });

  it("keeps search, category and deals together and excludes a mismatched category", async () => {
    const get = vi.fn(async (_path: string) => ({ data: [listing, { ...listing, category: "wearable" }], total: 2 }));
    const result = await readOrgCatalog({ ...items, category: "emote", q: "Star", deals: true }, true, get);
    const params = new URL(get.mock.calls[0][0], "https://market.example").searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ search: "Star", category: "emote", discounted: "true", sortBy: "relevance" });
    expect(result.rows.map((row) => row.category)).toEqual(["emote"]);
    expect(result.partial).toBe(true);
  });

  it.each([{ tokenId: "8" }, { listingType: "secondary" }, { chainId: CHAIN.AMOY }, { available: 0 }])(
    "excludes ineligible listings (%o)", async (changes) => {
      const result = await read(items, [{ ...listing, ...changes }]);
      expect(result.rows).toEqual([]);
      expect(result.partial).toBe(true);
    },
  );

  it("distinguishes a real empty feed from an invalid response", async () => {
    await expect(read(items, [])).resolves.toEqual({ rows: [], page: 1, pageCount: 1, hasNext: false, partial: false });
    await expect(readOrgCatalog(items, true, async () => ({ message: "index failed" }))).rejects.toThrow();
    await expect(readOrgCatalog(items, true, async () => ({ data: [], total: -1 }))).rejects.toThrow();
    await expect(read(items, Array(49).fill(listing))).rejects.toThrow();
  });

  it("skips a malformed listing without losing valid rows or changing upstream offsets", async () => {
    const data = [{ ...listing, priceCredits: -1 }, null, listing];
    const result = await readOrgCatalog(items, true, async () => ({ data, total: 49 }));
    expect(result).toMatchObject({ partial: true, pageCount: 2, hasNext: true, rows: [{ name: "Star" }] });
    expect(await read(items, [null])).toMatchObject({ rows: [], partial: true });
  });

  it("keeps Previous available after the last page and caps the pager at the last requestable page", async () => {
    const pastEnd = await read({ ...items, page: 3 }, []);
    expect(pastEnd).toMatchObject({ page: 3, pageCount: 3, hasNext: false });
    const capped = await readOrgCatalog({ ...items, page: 1000 }, true, async () => ({ data: [listing], total: 48_001 }));
    expect(orgResultSchema.parse(capped)).toMatchObject({ pageCount: 1000, hasNext: false });
  });
});

describe("the public LAND feed", () => {
  it("keeps exact token digits and wei, and counts upstream offsets even across duplicate orders", async () => {
    const get = vi.fn(async (_path: string) => ({ data: [{ nft, order }, { nft, order }], total: 49 }));
    const result = await readOrgCatalog({ ...lands, page: 2, section: "parcels", search: "Square" }, true, get);
    const url = new URL(get.mock.calls[0][0], "https://market.example");
    expect(url.pathname).toBe("/v1/nfts");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      category: "parcel", isOnSale: "true", first: "24", skip: "24", sortBy: "recently_listed", search: "Square",
    });
    expect(result).toMatchObject({ pageCount: 3, hasNext: true, partial: true });
    expect(orgResultSchema.parse(result).rows).toEqual([{
      name: "A parcel", category: "parcel", contractAddress: land, tokenId, x: -1, y: -1,
      description: "Downtown", manaWei: order.price, saleEndsAt: expiresAt * 1000,
    }]);
  });

  it("requests a single estate without a category and handles millisecond expiry", async () => {
    const get = vi.fn(async (_path: string) => ({ data: [estateListing], total: 1 }));
    const { rows } = await readOrgCatalog({ op: "land", ...estateKey }, true, get);
    const params = new URL(get.mock.calls[0][0], "https://market.example").searchParams;
    expect(Object.fromEntries(params)).toEqual({ ...estateKey, first: "1" });
    expect(rows[0]).toMatchObject({ ...estateKey, category: "estate", size: 8, saleEndsAt: expiresAt * 1000 });
  });

  it("keeps a valid parcel when a preceding copy has malformed fields or mismatched coordinates", async () => {
    const inconsistent = { ...nft, data: { parcel: { x: "2", y: "-1" } } };
    const result = await read(lands, [{ nft, order: { ...order, price: null } }, { nft: inconsistent, order }, { nft, order }]);
    expect(result).toMatchObject({ partial: true, rows: [{ name: "A parcel" }] });
  });

  it("normalizes mixed expiry units per order and honors a section even if the feed ignores it", async () => {
    const data = [{ nft, order }, estateListing];
    expect((await read(lands, data)).rows.map((row) => row.saleEndsAt)).toEqual([expiresAt * 1000, expiresAt * 1000]);
    expect((await read({ ...lands, section: "estates" }, data)).rows.map((row) => row.category)).toEqual(["estate"]);
  });

  it.each([
    { owner: contractAddress }, { tokenId: "3" }, { contractAddress: estate }, { chainId: CHAIN.SEPOLIA },
    { id: "wrong" }, { status: "cancelled" }, { expiresAt: 100_000 }, { buyer: contractAddress },
  ])("skips an expired, private or mismatched order (%o)", async (changes) => {
    expect((await read(lands, [{ nft, order: { ...order, ...changes } }])).rows).toEqual([]);
  });

  it("suppresses stale or unrelated identities on LAND detail", async () => {
    const input = { op: "land", contractAddress: land, tokenId } as const;
    const moved = { ...nft, data: { parcel: { x: "2", y: "-1" } } };
    expect((await read(input, [{ nft, order: null }])).rows).toEqual([]);
    expect((await read(input, [{ nft: moved, order }])).rows).toEqual([]);
    expect((await read({ ...input, tokenId: "9" }, [{ nft, order }])).rows).toEqual([]);
  });
});
