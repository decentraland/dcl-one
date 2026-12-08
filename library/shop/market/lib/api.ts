// from: shop@94584a5c:app/src/lib/api.ts (fetchMyAssets, fetchOwnedToken, toMyAsset);
//       marketplace@f3956826:webapp/src/modules/vendor/decentraland/{account,analytics,bid,marketplace,rankings,sale,order}/api.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
//
// The seller and marketplace reads, mapped from the wire onto what the pages render, over the ONE client
// (@shop/api/shop). One deliberate change from upstream's `toMyAsset`: an owned token's open listing is a
// RESALE, so its price is kept as the MANA (or USD-pegged) amount the order signed, never converted into
// a credit price. A 503 unavailable envelope (a route whose indexer has not caught up) is surfaced as
// `DataUnavailable`, with the missing source, never as an empty page.

import type { Account } from "@catalyst-api/market/Account";
import type { Bid } from "@catalyst-api/market/Bid";
import type { Collection } from "@catalyst-api/market/Collection";
import type { NftResult } from "@catalyst-api/market/NftResult";
import type { Order } from "@catalyst-api/market/Order";
import type { Owner } from "@catalyst-api/market/Owner";
import type { Sale } from "@catalyst-api/market/Sale";
import { isShopApiError } from "../../api/client";
import { catalogCategoryParams } from "../../discovery/lib/categories";
import { type ShopClient } from "../../api/shop";
import { parseManaWei, type ManaWei } from "../../model/money";

export type { Account, Bid, Collection, Order, Owner, Sale };

export type DataUnavailable = { source: string; message: string; configure: string | null };

export function dataUnavailable(e: unknown): DataUnavailable | null {
  if (!isShopApiError(e) || e.status !== 503) return null;
  const body = (e.body ?? {}) as { source?: unknown; message?: unknown; configure?: unknown };
  return {
    source: typeof body.source === "string" ? body.source : "unknown",
    message: typeof body.message === "string" ? body.message : e.message,
    configure: typeof body.configure === "string" ? body.configure : null,
  };
}

export type ListingPrice = { kind: "mana"; wei: ManaWei } | { kind: "usdPegged"; usdWei: bigint };

export type MyAsset = {
  id: string;
  contractAddress: string;
  tokenId: string;
  issuedId?: string;
  itemId: string | null;
  name: string;
  category: string;
  image: string;
  rarity?: string;
  network: string;
  chainId: number;
  urn?: string;
  isOnSale: boolean;
  listing?: { tradeId: string | null; orderId: string; price: ListingPrice | null };
  openRentalId: string | null;
  rentalStatus?: string | null;
};

function rarityOf(data: NftResult["nft"]["data"]): string | undefined {
  if ("wearable" in data) return data.wearable.rarity;
  if ("emote" in data) return data.emote.rarity;
  return undefined;
}

function orderPrice(order: Order): ListingPrice | null {
  const wei = parseManaWei(order.price);
  return wei === null || wei === 0n ? null : { kind: "mana", wei };
}

export function toMyAsset(r: NftResult): MyAsset {
  return {
    id: r.nft.id,
    contractAddress: r.nft.contractAddress.toLowerCase(),
    tokenId: r.nft.tokenId,
    issuedId: r.nft.issuedId ?? undefined,
    itemId: r.nft.itemId ?? null,
    name: r.nft.name,
    category: r.nft.category,
    image: r.nft.image,
    rarity: rarityOf(r.nft.data),
    network: r.nft.network,
    chainId: r.nft.chainId,
    urn: r.nft.urn,
    isOnSale: r.order != null,
    listing: r.order ? { tradeId: r.order.tradeId, orderId: r.order.id, price: orderPrice(r.order) } : undefined,
    openRentalId: r.nft.openRentalId,
    rentalStatus: r.rental?.status ?? null,
  };
}

export type MyAssetsSort = "newest" | "name" | "cheapest";
export type MyAssetsCategory = "wearable" | "emote" | "ens" | "parcel" | "estate";

export type MyAssetsFilters = {
  category?: MyAssetsCategory;
  first?: number;
  skip?: number;
  search?: string;
  rarities?: string[];
  wearableCategories?: string[];
  emoteCategories?: string[];
  onlyOnSale?: boolean;
  onlyNotOnSale?: boolean;
  onlyOnRent?: boolean;
  sortBy?: MyAssetsSort;
};

export async function fetchMyAssets(client: ShopClient, owner: string, filters: MyAssetsFilters = {}): Promise<{ assets: MyAsset[]; total: number }> {
  const res = await client.market.nfts({
    owner: owner.toLowerCase(),
    category: filters.category ?? "wearable",
    first: filters.first ?? 48,
    skip: filters.skip ?? 0,
    sortBy: filters.sortBy ?? "newest",
    orderDirection: "desc",
    search: filters.search,
    itemRarity: filters.rarities,
    // One category per read, as the catalog's: a group (Head, Accessories) is its flag, never a list of categories,
    // which /v1/nfts would narrow to the first.
    ...catalogCategoryParams(filters.wearableCategories),
    ...catalogCategoryParams(filters.emoteCategories),
    isOnSale: filters.onlyOnSale ? "true" : filters.onlyNotOnSale ? "false" : undefined,
    isOnRent: filters.onlyOnRent ? "true" : undefined,
  });
  return { assets: res.data.map(toMyAsset), total: res.total };
}

export async function fetchOwnedToken(client: ShopClient, owner: string, contractAddress: string, tokenId: string): Promise<MyAsset | null> {
  try {
    const res = await client.market.nfts({ owner: owner.toLowerCase(), contractAddress: contractAddress.toLowerCase(), tokenId, first: 1 });
    const row = res.data[0];
    if (!row || row.nft.tokenId !== tokenId || row.nft.owner.toLowerCase() !== owner.toLowerCase()) return null;
    return toMyAsset(row);
  } catch {
    return null;
  }
}

export async function fetchToken(client: ShopClient, contractAddress: string, tokenId: string): Promise<(MyAsset & { owner: string }) | null> {
  const res = await client.market.nfts({ contractAddress: contractAddress.toLowerCase(), tokenId, first: 1 });
  const row = res.data[0];
  if (!row || row.nft.tokenId !== tokenId) return null;
  return { ...toMyAsset(row), owner: row.nft.owner.toLowerCase() };
}

export type SaleRecord = {
  id: string;
  buyer: string;
  seller: string;
  contractAddress: string;
  tokenId: string | null;
  itemId: string | null;
  manaWei: ManaWei;
  createdAt: number;
  txHash: string;
  type: string;
  chainId: number;
};

export function toSaleRecord(s: Sale): SaleRecord {
  return {
    id: s.id,
    buyer: s.buyer,
    seller: s.seller,
    contractAddress: s.contractAddress,
    tokenId: s.tokenId,
    itemId: s.itemId,
    manaWei: parseManaWei(s.price) ?? (0n as ManaWei),
    createdAt: s.timestamp,
    txHash: s.txHash,
    type: s.type,
    chainId: s.chainId,
  };
}

export async function fetchSales(
  client: ShopClient,
  filters: { contractAddress?: string; tokenId?: string; itemId?: string; seller?: string; buyer?: string; first?: number; skip?: number },
  signal?: AbortSignal,
): Promise<{ items: SaleRecord[]; total: number }> {
  const res = await client.market.sales({ ...filters, sortBy: "recently_sold" }, { signal });
  return { items: res.data.map(toSaleRecord), total: res.total };
}

export async function fetchAccountMetrics(client: ShopClient, addresses: string[], opts: { network?: "ETHEREUM" | "MATIC" } = {}): Promise<Account[]> {
  const res = await client.market.accounts({ address: addresses.map((a) => a.toLowerCase()), network: opts.network });
  return res.data;
}

export type AnalyticsTimeframe = "day" | "week" | "month" | "all";

export type VolumeData = { sales: number; volume: string; creatorsEarnings: string; daoEarnings: string };

export async function fetchVolume(client: ShopClient, timeframe: AnalyticsTimeframe): Promise<VolumeData> {
  const res = await client.market.volume<{ data: VolumeData }>(timeframe);
  return res.data;
}

export type RankingEntity = "wearables" | "emotes" | "creators" | "collectors";
export type RankingsSortBy = "most_volume" | "most_sales";
export type ItemRank = { id: string; sales: number; volume: string };
export type CreatorRank = { id: string; sales: number; earned: string; collections: number; uniqueCollectors: number };
export type CollectorRank = { id: string; purchases: number; spent: string; uniqueAndMythicItems: number; creatorsSupported: number };
export type RankRow = ItemRank | CreatorRank | CollectorRank;

export async function fetchRankings(
  client: ShopClient,
  entity: RankingEntity,
  timeframe: AnalyticsTimeframe,
  filters: { category?: string; rarity?: string; sortBy?: RankingsSortBy; first?: number } = {},
): Promise<RankRow[]> {
  const res = await client.market.rankings<{ data: RankRow[] }>(entity, timeframe, { ...filters, first: filters.first ?? 5 });
  return res.data;
}

export type BidStatus = "open" | "sold" | "cancelled";

function bidsPage(body: unknown): { results: Bid[]; total: number } {
  const b = body as { ok?: boolean; data?: { results: Bid[]; total: number }; results?: Bid[]; total?: number };
  if (b.data) return b.data;
  return { results: b.results ?? [], total: b.total ?? 0 };
}

export async function fetchBidsByAddress(client: ShopClient, address: string): Promise<{ received: Bid[]; made: Bid[] }> {
  const owner = address.toLowerCase();
  const [received, made] = await Promise.all([
    client.market.bids({ seller: owner, status: "open", limit: 1000 }),
    client.market.bids({ bidder: owner, status: "open", limit: 1000 }),
  ]);
  return { received: bidsPage(received).results, made: bidsPage(made).results };
}

export async function fetchBidsByAsset(
  client: ShopClient,
  asset: { contractAddress: string } & ({ tokenId: string } | { itemId: string }),
  opts: { status?: BidStatus; sortBy?: string; first?: number; skip?: number } = {},
): Promise<{ results: Bid[]; total: number }> {
  const target = "tokenId" in asset ? { tokenId: asset.tokenId } : { itemId: asset.itemId };
  return bidsPage(
    await client.market.bids({
      contractAddress: asset.contractAddress.toLowerCase(),
      ...target,
      status: opts.status ?? "open",
      sortBy: opts.sortBy,
      limit: opts.first ?? 1000,
      offset: opts.skip ?? 0,
    }),
  );
}

export async function fetchLegacyOrders(client: ShopClient, filters: { contractAddress: string; tokenId?: string; owner?: string; status?: "open" | "sold" | "cancelled" }): Promise<Order[]> {
  const res = await client.market.orders({ ...filters, contractAddress: filters.contractAddress.toLowerCase(), status: filters.status ?? "open" });
  return res.data;
}

export async function fetchOpenOrderById(client: ShopClient, owner: string, id: string): Promise<Order | null> {
  const res = await client.market.orders({ owner: owner.toLowerCase(), status: "open", first: 1000 });
  return res.data.find((o) => o.id === id && !!o.tokenId) ?? null;
}

export async function fetchOwners(
  client: ShopClient,
  filters: { contractAddress: string; itemId: string; first?: number; skip?: number; sortBy?: "issuedId"; orderDirection?: "asc" | "desc" },
  signal?: AbortSignal,
): Promise<{ data: Owner[]; total: number }> {
  return client.market.owners({ ...filters, contractAddress: filters.contractAddress.toLowerCase() }, { signal });
}

export async function fetchEstateSizes(client: ShopClient, filters: Record<string, string | number | undefined> = {}): Promise<Record<string, number>> {
  return client.market.stats<Record<string, number>>("estate", "size", filters);
}
