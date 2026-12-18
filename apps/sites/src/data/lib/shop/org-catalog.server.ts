import { z } from "zod";

import { ENDPOINTS } from "@shop/api/endpoints";
import { DEALS_SORTS, ITEMS_PAGE_SIZE, RELEVANCE_SORT, defaultSortFor } from "@shop/discovery/lib/itemsGrid";
import { isSaleActive } from "@shop/discovery/lib/sale";
import { DEFAULT_LAND_FILTERS, LAND_PAGE_SIZE, landNftsQuery } from "@shop/land/api";
import { landCategoryOf, landTokenId } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";

import { ORG_PAGE_LIMIT, orgAddress, orgId, type OrgRequest, type OrgResult, type OrgRow } from "./org-catalog";

type Items = Extract<OrgRequest, { op: "items" | "item" }>;
type Lands = Extract<OrgRequest, { op: "lands" | "land" }>;
type Get = (path: string) => Promise<unknown>;

const name = z.string().max(512);
const count = z.int().nonnegative();
const description = z.string().max(4096).nullish();

// Both Unix seconds and milliseconds occur in validated marketplace rows.
function expiryMillis(time: number) {
  return time < 1e12 ? time * 1000 : time;
}

const listing = z.object({
  listingType: z.string(),
  chainId: count,
  network: z.string(),
  contractAddress: orgAddress,
  itemId: orgId.nullable(),
  tokenId: orgId.nullish(),
  name,
  category: z.string(),
  rarity: z.string().max(64).nullish(),
  available: count,
  priceCredits: count,
  compareAtCredits: count.nullish(),
  saleEndsAt: count.nullish(),
  saleUnitsLeft: count.nullish(),
});

const coordinate = z.string().regex(/^-?\d{1,3}$/).transform(Number);
const asset = {
  chainId: count,
  network: z.string(),
  contractAddress: orgAddress,
  tokenId: orgId,
  owner: orgAddress,
  id: z.string().min(1).max(128),
};
const landListing = z.object({
  nft: z.object({
    ...asset,
    activeOrderId: z.string().nullable(),
    name: name.nullable(),
    category: z.string(),
    data: z.object({
      parcel: z.object({ x: coordinate, y: coordinate, description }).optional(),
      estate: z.object({ size: count, description }).optional(),
    }),
  }),
  order: z.object({
    ...asset,
    buyer: z.string().nullish(),
    price: orgId,
    expiresAt: count,
    status: z.string(),
  }).nullable(),
});

function itemQuery(input: Items): URLSearchParams {
  const params = new URLSearchParams({ groupBy: "item", listingType: "primary", onSale: "true" });
  if (input.op === "item") {
    params.set("contractAddress", input.contractAddress);
    params.set("itemId", input.itemId);
    params.set("first", "1");
    return params;
  }
  const sort = input.sort ?? defaultSortFor(!!input.q, !!input.deals);
  const choice = [...DEALS_SORTS, RELEVANCE_SORT].find((option) => option.key === sort);
  params.set("sortBy", choice?.server ?? "newest");
  params.set("first", String(ITEMS_PAGE_SIZE));
  params.set("skip", String((input.page - 1) * ITEMS_PAGE_SIZE));
  if (input.q) params.set("search", input.q);
  if (input.category) params.set("category", input.category);
  if (input.deals) params.set("discounted", "true");
  return params;
}

function landQuery(input: Lands): URLSearchParams {
  // Adding a category to a token lookup can turn it into a whole-category listing upstream.
  if (input.op === "land") return new URLSearchParams({ contractAddress: input.contractAddress, tokenId: input.tokenId, first: "1" });
  const query = landNftsQuery({
    ...DEFAULT_LAND_FILTERS,
    category: input.section === "parcels" ? "parcel" : input.section === "estates" ? "estate" : "land",
    search: input.search ?? "",
    page: input.page,
    sort: input.sortBy ?? DEFAULT_LAND_FILTERS.sort,
  });
  return new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
}

function itemRow(input: Items, raw: unknown, creatorSales: boolean): OrgRow | null {
  const parsed = listing.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  const { contractAddress, itemId, name, category, available, priceCredits, compareAtCredits, saleEndsAt, saleUnitsLeft } = item;
  if (item.chainId !== CHAIN.POLYGON || item.network !== "MATIC" || item.listingType !== "primary" || !itemId || item.tokenId != null || !available) return null;
  if (category !== "wearable" && category !== "emote") return null;
  if (input.op === "item" && (input.contractAddress !== contractAddress || input.itemId !== itemId)) return null;
  if (input.op === "items" && input.category && input.category !== category) return null;

  const sale = { priceCredits, compareAtCredits: compareAtCredits ?? undefined, saleEndsAt: saleEndsAt == null ? undefined : expiryMillis(saleEndsAt) };
  const active = creatorSales && saleUnitsLeft !== 0 && isSaleActive(sale);
  if (input.op === "items" && input.deals && !active) return null;
  return {
    name, category, contractAddress, itemId, available, rarity: item.rarity ?? undefined,
    ...(active ? sale : { priceCredits: Math.max(priceCredits, compareAtCredits ?? priceCredits) }),
  };
}

function landRow(input: Lands, raw: unknown, seen: Set<string>): OrgRow | null {
  const parsed = landListing.safeParse(raw);
  if (!parsed.success) return null;
  const { nft, order } = parsed.data;
  const { contractAddress, tokenId, category, data } = nft;
  const registry = landCategoryOf(contractAddress);
  if (registry?.network.chainId !== CHAIN.ETHEREUM || category !== registry.category) return null;
  if (nft.chainId !== CHAIN.ETHEREUM || nft.network !== "ETHEREUM" || nft.id !== `${contractAddress}-${tokenId}`) return null;
  if (input.op === "land" && (input.contractAddress !== contractAddress || input.tokenId !== tokenId)) return null;
  if (input.op === "lands" && input.section && input.section !== category + "s") return null;
  if (!order || order.status !== "open" || order.id !== nft.activeOrderId) return null;
  const saleEndsAt = expiryMillis(order.expiresAt);
  if (saleEndsAt <= Date.now()) return null;
  if (order.chainId !== nft.chainId || order.network !== nft.network || order.contractAddress !== contractAddress ||
      order.tokenId !== tokenId || order.owner !== nft.owner || (order.buyer && !/^0x0{40}$/.test(order.buyer))) return null;
  const key = `${nft.id}:${order.id}`;
  if (seen.has(key)) return null;

  const quote = { contractAddress, tokenId, manaWei: order.price, saleEndsAt };
  if (category === "parcel" && data.parcel) {
    const { x, y, description } = data.parcel;
    if (landTokenId(x, y) !== tokenId) return null;
    seen.add(key);
    return { ...quote, category, name: nft.name || `Parcel ${x}, ${y}`, x, y, description: description ?? undefined };
  }
  if (category === "estate" && data.estate) {
    seen.add(key);
    return { ...quote, category, name: nft.name || `Estate #${tokenId}`, size: data.estate.size, description: data.estate.description ?? undefined };
  }
  return null;
}

/** Only display data crosses this boundary. No client-supplied URL or upstream order is forwarded. */
export async function readOrgCatalog(input: OrgRequest, creatorSales: boolean, get: Get): Promise<OrgResult> {
  const page = "page" in input ? input.page : 1;
  const limit = input.op === "items" ? ITEMS_PAGE_SIZE : input.op === "lands" ? LAND_PAGE_SIZE : 1;
  const collectibles = input.op === "items" || input.op === "item";
  const path = collectibles
    ? `${ENDPOINTS.catalogUnified.path}?${itemQuery(input)}`
    : `${ENDPOINTS.nfts.path}?${landQuery(input)}`;
  const response = await get(path);
  const { data, total } = z.object({ data: z.array(z.unknown()).max(limit), total: count }).parse(response);
  const seen = new Set<string>();
  const rows: OrgRow[] = [];
  for (const raw of data) {
    const row = collectibles ? itemRow(input, raw, creatorSales) : landRow(input, raw, seen);
    if (row) rows.push(row);
  }
  // Preserve upstream offsets across skipped rows and keep Previous available on an empty deep link.
  const pageCount = "page" in input ? Math.min(ORG_PAGE_LIMIT, Math.max(page, Math.ceil(total / limit))) : 1;
  return { rows, page, pageCount, hasNext: page < pageCount, partial: rows.length < data.length };
}
