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
import type { BidsEnvelope } from "@catalyst-api/market/BidsEnvelope";
import type { Collection } from "@catalyst-api/market/Collection";
import type { Item } from "@catalyst-api/market/Item";
import type { NftResult } from "@catalyst-api/market/NftResult";
import type { Order } from "@catalyst-api/market/Order";
import type { Owner } from "@catalyst-api/market/Owner";
import type { Sale } from "@catalyst-api/market/Sale";
import { isShopApiError } from "../../api/client";
import { readPages, type PagesOptions } from "../../api/pages";
import { toGender, type Gender } from "../../discovery/lib/catalogItem";
import { catalogCategoryParams } from "../../discovery/lib/categories";
import { CATALOG_IDS_PER_READ, catalogRowsByIds } from "../../discovery/lib/catalogRows";
import { type ShopClient } from "../../api/shop";
import { isPolygon } from "../../model/chain";
import { parseManaWei, type ManaWei } from "../../model/money";

export type { Account, Bid, Collection, Order, Owner, Sale };

/** What a 503 unavailable envelope says is missing (`src/marketplace/mod.rs` `unavailable`). */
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

/** The price an open order carries: MANA wei for a MANA order, USD wei for a USD-pegged one. */
export type ListingPrice = { kind: "mana"; wei: ManaWei } | { kind: "usdPegged"; usdWei: bigint };

/** One owned token, as My Items and the owner's manage view render it. */
export type MyAsset = {
  id: string;
  contractAddress: string;
  tokenId: string;
  issuedId?: string;
  itemId: string | null;
  name: string;
  category: string;
  image: string;
  gender?: Gender;
  rarity?: string;
  network: string;
  chainId: number;
  urn?: string;
  isOnSale: boolean;
  /** The open listing's signed price; a resale, so never a credit price. */
  listing?: { tradeId: string | null; orderId: string; price: ListingPrice | null };
  /** A LAND/estate rented out through the rentals contract. */
  openRentalId: string | null;
  /** That rental's state: "open" while it is listed for rent, "executed" while a tenant holds it. */
  rentalStatus?: string | null;
};

function rarityOf(data: NftResult["nft"]["data"]): string | undefined {
  if ("wearable" in data) return data.wearable.rarity;
  if ("emote" in data) return data.emote.rarity;
  return undefined;
}

/** A price as the order stores it: a trade's USD-pegged amount is marked `usd:` by the feed only through its trade. */
function orderPrice(order: Order): ListingPrice | null {
  const wei = parseManaWei(order.price);
  return wei === null || wei === 0n ? null : { kind: "mana", wei };
}

/** Upstream `toMyAsset`, with the listing price kept in its signed currency. */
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
    ...("wearable" in r.nft.data ? { gender: toGender(r.nft.data.wearable.bodyShapes) } : {}),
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
export type MyAssetsCategory = "wearable" | "emote" | "ens";

export type MyAssetsFilters = {
  category?: MyAssetsCategory;
  first?: number;
  skip?: number;
  search?: string;
  rarities?: string[];
  network?: "ethereum" | "polygon";
  wearableCategories?: string[];
  emoteCategories?: string[];
  onlyOnSale?: boolean;
  /** Only what is not listed: the server filters, so every page holds a full page of them. */
  onlyNotOnSale?: boolean;
  onlyOnRent?: boolean;
  sortBy?: MyAssetsSort;
};

/** Upstream `fetchMyAssets`: an account's owned NFTs from `/v1/nfts`, filtered and sorted server-side. */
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
    network: filters.network && (filters.network === "ethereum" ? "ETHEREUM" : "MATIC"),
    // One category per read, as the catalog's: a group (Head, Accessories) is its flag, never a list of categories,
    // which /v1/nfts would narrow to the first.
    ...catalogCategoryParams(filters.wearableCategories),
    ...catalogCategoryParams(filters.emoteCategories),
    isOnSale: filters.onlyOnSale ? "true" : filters.onlyNotOnSale ? "false" : undefined,
    isOnRent: filters.onlyOnRent ? "true" : undefined,
  });
  return { assets: res.data.map(toMyAsset), total: res.total };
}

/** Upstream `fetchOwnedToken`: `owner`'s token, or null when they do not hold it (or on a failed read). */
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

/** Any token by id, whoever holds it (the public token page, a bid target). Null when unknown. */
export async function fetchToken(client: ShopClient, contractAddress: string, tokenId: string): Promise<(MyAsset & { owner: string }) | null> {
  const res = await client.market.nfts({ contractAddress: contractAddress.toLowerCase(), tokenId, first: 1 });
  const row = res.data[0];
  if (!row || row.nft.tokenId !== tokenId) return null;
  return { ...toMyAsset(row), owner: row.nft.owner.toLowerCase() };
}

/** Upstream `SaleRecord`: one completed sale, prices in MANA wei. */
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

/** marketplace FETCH_SALES: sales of an asset, a contract or an account. */
export async function fetchSales(
  client: ShopClient,
  filters: { contractAddress?: string; tokenId?: string; itemId?: string; seller?: string; buyer?: string; first?: number; skip?: number },
  signal?: AbortSignal,
): Promise<{ items: SaleRecord[]; total: number }> {
  const res = await client.market.sales({ ...filters, sortBy: "recently_sold" }, { signal });
  return { items: res.data.map(toSaleRecord), total: res.total };
}

/** marketplace FETCH_ACCOUNT_METRICS: sales, purchases, spent, earned and royalties of accounts. */
export async function fetchAccountMetrics(client: ShopClient, addresses: string[], opts: { network?: "ETHEREUM" | "MATIC" } = {}): Promise<Account[]> {
  const res = await client.market.accounts({ address: addresses.map((a) => a.toLowerCase()), network: opts.network });
  return res.data;
}

export type AnalyticsTimeframe = "day" | "week" | "month" | "all";

/** v2's `VolumeData` (src/marketplace/rankings.rs): sums as MANA wei decimal strings. */
export type VolumeData = { sales: number; volume: string; creatorsEarnings: string; daoEarnings: string };

/** marketplace FETCH_ANALYTICS_VOLUME_DATA. */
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

/** marketplace FETCH_RANKINGS: the top entities of a timeframe (items ids are `<contract>-<itemId>`). */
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

/** The most bids the server answers at once, whatever is asked. */
const BIDS_PAGE = 100;
/** The server reads no more than this many of an account's off-chain bids, nor counts more: a longer list may miss some. */
const BIDS_COUNTED = 1000;

/**
 * Every open bid `bidder` made on `network`, over as many pages as they take, for a write that rests on all of them.
 * Unlike the lists' reads it takes nothing on trust: it throws unless each page is the server's own envelope, full except
 * the last, and the pages add up to one total, the same on all of them, of bids that don't repeat. The newest come first,
 * so after several pages the first is read again: a bid made meanwhile shows there, even when another's end hid it from the
 * total. `signal` stops it between pages.
 */
export async function fetchOpenBidsOf(client: ShopClient, bidder: string, network: "MATIC" | "ETHEREUM", signal?: AbortSignal): Promise<Bid[]> {
  const page = async (offset: number) => {
    const query = { bidder: bidder.toLowerCase(), network, status: "open", sortBy: "recently_offered", limit: BIDS_PAGE, offset };
    const { ok, data } = ((await client.market.bids<unknown>(query, { signal })) ?? {}) as Partial<BidsEnvelope>;
    if (signal?.aborted) throw new Error("Stopped while the bids were read.");
    if (ok !== true || !Array.isArray(data?.results) || !Number.isSafeInteger(data.total) || data.total < 0) throw new Error("The list of bids can't be read.");
    return data;
  };
  const made = new Map<string, Bid>();
  let total: number | null = null;
  do {
    const { results, total: counted } = await page(made.size);
    total ??= counted;
    if (counted !== total || total >= BIDS_COUNTED || results.length !== Math.min(BIDS_PAGE, total - made.size)) throw new Error("The list of bids isn't whole.");
    for (const bid of results) {
      if (typeof bid?.id !== "string" || bid.id === "" || made.has(bid.id)) throw new Error("The list of bids repeats one, or doesn't name it.");
      made.set(bid.id, bid);
    }
  } while (made.size < total);
  const bids = [...made.values()];
  if (total > BIDS_PAGE) {
    const again = await page(0);
    if (again.total !== total || again.results.length !== BIDS_PAGE || again.results.some((bid, i) => bid?.id !== bids[i]!.id)) throw new Error("The list of bids changed while it was read.");
  }
  return bids;
}

/**
 * The open bids of a list, `BIDS_COUNTED` at most, one page after another. A bid made meanwhile pushes another onto the
 * next page: it is listed once. An on-chain bid's id doesn't name its network.
 */
async function openBids(client: ShopClient, of: { seller: string } | { bidder: string } | { contractAddress: string; tokenId: string }, pages: PagesOptions): Promise<Bid[]> {
  const { rows } = await readPages(
    async ({ first, skip }) => {
      const { results, total } = bidsPage(await client.market.bids({ ...of, status: "open", limit: first, offset: skip }, { signal: pages.signal }));
      return { data: results, total };
    },
    BIDS_COUNTED,
    pages,
  );
  return [...new Map(rows.map((bid) => [`${bid.chainId}:${bid.id}`, bid])).values()];
}

/** marketplace FETCH_BIDS_BY_ADDRESS: open bids an address received (as the owner) and made (as bidder). */
export async function fetchBidsByAddress(client: ShopClient, address: string, pages: PagesOptions = {}): Promise<{ received: Bid[]; made: Bid[] }> {
  const owner = address.toLowerCase();
  const [received, made] = await Promise.all([openBids(client, { seller: owner }, pages), openBids(client, { bidder: owner }, pages)]);
  return { received, made };
}

/** The open bids on a token. */
export function fetchBidsOnToken(client: ShopClient, contractAddress: string, tokenId: string, pages: PagesOptions = {}): Promise<Bid[]> {
  return openBids(client, { contractAddress: contractAddress.toLowerCase(), tokenId }, pages);
}

/** What a bid is on, for a list: its name, its picture, its rarity (none for LAND and NAMEs) and a token's number. */
export type BidAsset = { name: string; image: string; rarity: string | null; category: string; issuedId: string | null };

type BidTarget = Pick<Bid, "chainId" | "contractAddress" | "tokenId" | "itemId">;

/** A bid's asset in `fetchBidAssets`' answer. The chain is part of it: two can hold the same contract and number. */
export const bidAssetKey = (bid: BidTarget): string => `${bid.chainId}:${bid.tokenId ? "token" : "item"}:${assetId(bid)}`;

/** The id the API gives an asset, which says no chain. */
const assetId = (bid: BidTarget): string => `${bid.contractAddress.toLowerCase()}-${bid.tokenId || bid.itemId || ""}`;

/** Tokens asked for at once: each one's id and contract take up to 190 characters of the address. */
const TOKENS_PER_READ = 40;
/** Reads under way at once: a hundred bids seldom take more. */
const ASSET_READS_AT_ONCE = 8;

/**
 * The assets of a list of bids, with the items, Polygon's tokens and each Ethereum contract's tokens read apart
 * (the server answers a read that names its contracts sooner, and one of LAND or NAMEs alone). An asset is kept only under
 * its own chain, kind, contract and number, and only if a bid is on it: one the server doesn't know, or answers for another
 * chain, is left out. So are those of a read that fails twice, unless every read does.
 */
export async function fetchBidAssets(client: ShopClient, bids: readonly BidTarget[]): Promise<Record<string, BidAsset>> {
  const asked = new Set(bids.map(bidAssetKey));
  const assets: Record<string, BidAsset> = {};
  const keep = (of: BidTarget, asset: BidAsset) => {
    const key = bidAssetKey(of);
    if (asked.has(key)) assets[key] = asset;
  };
  const readItems = async (id: string[]) => {
    for (const item of await catalogRowsByIds<Item>(client, id)) {
      keep({ chainId: item.chainId, contractAddress: item.contractAddress, itemId: item.itemId }, { name: item.name, image: item.thumbnail, rarity: item.rarity || null, category: item.category, issuedId: null });
    }
  };
  const readTokens = async (id: string[]) => {
    const contractAddress = [...new Set(id.map((token) => token.slice(0, token.indexOf("-"))))];
    // Room for two rows per id: Ethereum and Polygon contracts can share an address.
    for (const { nft } of (await client.market.nfts({ id, contractAddress, first: id.length * 2 })).data) {
      const data = nft.data as { wearable?: { rarity?: string }; emote?: { rarity?: string } };
      keep({ chainId: nft.chainId, contractAddress: nft.contractAddress, tokenId: nft.tokenId }, { name: nft.name, image: nft.image, rarity: data.wearable?.rarity ?? data.emote?.rarity ?? null, category: nft.category, issuedId: nft.issuedId });
    }
  };

  const items = new Set<string>();
  const tokens = new Map<string, Set<string>>();
  for (const bid of bids) {
    if (!bid.tokenId) {
      items.add(assetId(bid));
      continue;
    }
    const group = isPolygon(bid.chainId) ? "polygon" : bid.contractAddress.toLowerCase();
    if (!tokens.has(group)) tokens.set(group, new Set());
    tokens.get(group)!.add(assetId(bid));
  }
  // One request each, so that one that fails is asked again, and goes missing, alone.
  const reads: (() => Promise<void>)[] = [];
  const schedule = (all: Iterable<string>, size: number, read: (id: string[]) => Promise<void>) => {
    const ids = [...all];
    for (let i = 0; i < ids.length; i += size) reads.push(() => read(ids.slice(i, i + size)));
  };
  schedule(items, CATALOG_IDS_PER_READ, readItems);
  for (const group of tokens.values()) schedule(group, TOKENS_PER_READ, readTokens);
  const done: PromiseSettledResult<void>[] = [];
  for (let i = 0; i < reads.length; i += ASSET_READS_AT_ONCE) done.push(...(await Promise.allSettled(reads.slice(i, i + ASSET_READS_AT_ONCE).map((read) => read().catch(read)))));
  const failed = done.filter((read) => read.status === "rejected");
  if (failed.length > 0 && failed.length === done.length) throw failed[0]!.reason;
  return assets;
}

/**
 * marketplace FETCH_BIDS_BY_ASSET: open bids on a token, or on any token of an item. The server answers 100 at most, whatever
 * `first` asks: `bidder` narrows it to one account's, so theirs are never past that page, and `total` counts them all.
 */
export async function fetchBidsByAsset(
  client: ShopClient,
  asset: { contractAddress: string } & ({ tokenId: string } | { itemId: string }),
  opts: { status?: BidStatus; sortBy?: string; first?: number; skip?: number; bidder?: string } = {},
): Promise<{ results: Bid[]; total: number }> {
  const target = "tokenId" in asset ? { tokenId: asset.tokenId } : { itemId: asset.itemId };
  return bidsPage(
    await client.market.bids({
      contractAddress: asset.contractAddress.toLowerCase(),
      ...target,
      bidder: opts.bidder?.toLowerCase(),
      status: opts.status ?? "open",
      sortBy: opts.sortBy,
      limit: opts.first ?? 1000,
      offset: opts.skip ?? 0,
    }),
  );
}

/** marketplace FETCH_LEGACY_ORDERS: on-chain (pre-trades) orders of a token. */
export async function fetchLegacyOrders(client: ShopClient, filters: { contractAddress: string; tokenId?: string; owner?: string; status?: "open" | "sold" | "cancelled" }): Promise<Order[]> {
  const res = await client.market.orders({ ...filters, contractAddress: filters.contractAddress.toLowerCase(), status: filters.status ?? "open" });
  return res.data;
}

/** An open order of `owner` by its id (an old link naming only `?order=`), or null when it is not open any more. */
export async function fetchOpenOrderById(client: ShopClient, owner: string, id: string, pages: PagesOptions = {}): Promise<Order | null> {
  const { rows } = await readPages((page) => client.market.orders({ owner: owner.toLowerCase(), status: "open", ...page }, { signal: pages.signal }), 1000, pages);
  return rows.find((o) => o.id === id && !!o.tokenId) ?? null;
}

/** marketplace `GET /v1/owners`: who holds the tokens of an item. */
export async function fetchOwners(
  client: ShopClient,
  filters: { contractAddress: string; itemId: string; first?: number; skip?: number; sortBy?: "issuedId"; orderDirection?: "asc" | "desc" },
  signal?: AbortSignal,
): Promise<{ data: Owner[]; total: number }> {
  return client.market.owners({ ...filters, contractAddress: filters.contractAddress.toLowerCase() }, { signal });
}

/** marketplace `GET /v1/stats/estate/size`: estate counts by size (deferred on v2 until its indexer runs). */
export async function fetchEstateSizes(client: ShopClient, filters: Record<string, string | number | undefined> = {}): Promise<Record<string, number>> {
  return client.market.stats<Record<string, number>>("estate", "size", filters);
}
