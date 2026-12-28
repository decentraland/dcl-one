// from: shop@94584a5c:app/src/lib/api.ts (the item and token reads of the detail page);
//       marketplace@f3956826:webapp/src/modules/vendor/decentraland/nft/{api,authApi}.ts, webapp/src/modules/{item,nft}/actions.ts (FETCH_ITEM_REQUEST, FETCH_NFT_REQUEST)
// Licence of the Marketplace parts: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd.

import type { NftResult } from "@catalyst-api/market/NftResult";
import type { Order } from "@catalyst-api/market/Order";
import { fetchUnified, fetchShopListingsRaw, type Opts, type UnifiedListing } from "../discovery/api";
import { toGender, type CatalogNetwork, type Gender } from "../discovery/lib/catalogItem";
import { isResale } from "../market/access-rule";

function o(opts: Opts) {
  return opts.signal ? { signal: opts.signal } : undefined;
}

type DataTotal<T> = { data?: T[]; total?: number };

export function pickItemListing<T extends Pick<UnifiedListing, "tokenId" | "source">>(items: T[]): T | null {
  const rank = (l: T) => (l.tokenId ? 2 : 0) + (l.source === "native" ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

export async function fetchUnifiedListingForItem(contractAddress: string, itemId: string, opts: Opts): Promise<UnifiedListing | null> {
  const { items } = await fetchUnified({ contractAddress, itemId, first: 5 }, opts);
  return pickItemListing(items);
}

/** The item page's listing query: `primary` (the creator's sale only) unless the Marketplace is on for the visitor.
 * The sites loader primes the `primary` key, the one a first render reads while the Marketplace is still pending. */
export function itemListingKey(contractAddress: string, itemId: string, scope: "all" | "primary") {
  return ["shop-item", contractAddress, itemId, scope] as const;
}

export async function fetchPrimaryListingForItem(contractAddress: string, itemId: string, opts: Opts): Promise<UnifiedListing | null> {
  const { items } = await fetchUnified({ contractAddress, itemId, first: 5, listingType: "primary" }, opts);
  return items.find((l) => !isResale(l)) ?? null;
}

/** The most each read answers at once: the feed, and `/v1/orders`. */
const RESALES_PAGE = 1000;
const ORDERS_PAGE = 100;
/** An item with more listings than this shows its cheapest: the reads are asked for on every visit. */
const MAX_LISTINGS = 1000;

/**
 * Every row of a paged read (up to MAX_LISTINGS), once each: a listing made between two
 * pages can move one onto both. One sold between them can hide another, until the next read.
 */
async function everyRow<T>(page: (skip: number) => Promise<{ rows: T[]; total: number }>, key: (row: T) => string): Promise<T[]> {
  const all = new Map<string, T>();
  for (let skip = 0; skip < MAX_LISTINGS; ) {
    const { rows, total } = await page(skip);
    for (const row of rows) all.set(key(row), row);
    skip += rows.length;
    if (rows.length === 0 || skip >= total) break;
  }
  return [...all.values()];
}

/**
 * An item's resales signed as trades on `network` (Ethereum and Polygon contracts can share an address), the cheapest
 * first (the feed's order: one priced in MANA has no Credits price).
 */
export async function fetchItemResales(contractAddress: string, itemId: string, network: CatalogNetwork, opts: Opts): Promise<UnifiedListing[]> {
  const resales = await everyRow(
    async (skip) => {
      const { items, total } = await fetchUnified({ contractAddress, itemId, network, first: RESALES_PAGE, skip, sortBy: "cheapest", listingType: "secondary", manaResales: true }, opts);
      return { rows: items, total };
    },
    (i) => i.tradeId ?? i.id,
  );
  return resales.filter((i) => !!i.tokenId && !!i.tradeId);
}

/**
 * One token's resale among the next MAX_LISTINGS past the item's listed ones (`fetchItemResales`): the feed has no filter
 * by token. Null once every listing was read. With more left unread it fails, since nothing says the token isn't on sale.
 */
export async function fetchUnlistedTokenResale(contractAddress: string, itemId: string, network: CatalogNetwork, tokenId: string, opts: Opts): Promise<UnifiedListing | null> {
  for (let skip = MAX_LISTINGS; skip < 2 * MAX_LISTINGS; ) {
    const { items, total } = await fetchUnified({ contractAddress, itemId, network, first: RESALES_PAGE, skip, sortBy: "cheapest", listingType: "secondary", manaResales: true }, opts);
    const found = items.find((i) => i.tokenId === tokenId && !!i.tradeId);
    skip += items.length;
    if (found || items.length === 0 || skip >= total) return found ?? null;
  }
  throw new Error("too many listings to look for this token's");
}

export async function fetchSecondarySaleState(contractAddress: string, opts: Opts): Promise<Record<string, { tradeId: string }>> {
  const { listings } = await fetchShopListingsRaw({ contractAddress, first: 200 }, opts);
  const map: Record<string, { tradeId: string }> = {};
  for (const l of listings) {
    if (l.listingType !== "secondary" || l.tokenId == null || !l.tradeId) continue;
    map[String(l.tokenId)] = { tradeId: l.tradeId };
  }
  return map;
}

export type ClassicOrder = { tokenId: string; issuedId?: string; seller: string; contractAddress: string; priceWei: string; expiresAt: number | null };

export async function fetchClassicItemOrders(contractAddress: string, itemId: string, network: CatalogNetwork, opts: Opts): Promise<ClassicOrder[]> {
  const orders = await everyRow(
    async (skip) => {
      const json = await opts.client.market.orders<{ data?: (Order & { itemId?: string })[]; total?: string | number }>(
        { contractAddress, itemId, network, status: "open", sortBy: "cheapest", first: ORDERS_PAGE, skip },
        o(opts),
      );
      const rows = json.data ?? [];
      return { rows, total: Number(json.total ?? rows.length) };
    },
    (row) => `${row.id}:${row.tokenId}`,
  );
  return orders
    .filter((row) => !row.tradeId && !!row.tokenId)
    .map((row) => ({
      tokenId: row.tokenId!,
      issuedId: row.issuedId ?? undefined,
      seller: row.owner,
      contractAddress: row.contractAddress,
      priceWei: row.price,
      expiresAt: row.expiresAt || null,
    }));
}

export type OwnedToken = {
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
  owner: string;
  urn?: string;
  isOnSale: boolean;
  orderPriceWei?: string;
  tradeId?: string;
  legacyOrder?: LegacyOrderRef;
  /** A LAND parcel's coordinates. */
  parcel?: { x: string; y: string };
  /** How many parcels an Estate holds. */
  estateSize?: number;
};

export type LegacyOrderRef = { id: string; marketplaceAddress: string; price: string; chainId: number };

function nftRarity(data: NftResult["nft"]["data"]): string | undefined {
  const d = data as { wearable?: { rarity?: string }; emote?: { rarity?: string } } | undefined;
  return d?.wearable?.rarity ?? d?.emote?.rarity;
}

function landOf(data: NftResult["nft"]["data"]): Pick<OwnedToken, "parcel" | "estateSize"> {
  const d = data as { parcel?: { x?: string; y?: string }; estate?: { size?: number } } | undefined;
  if (d?.parcel && typeof d.parcel.x === "string" && typeof d.parcel.y === "string") return { parcel: { x: d.parcel.x, y: d.parcel.y } };
  if (d?.estate && typeof d.estate.size === "number") return { estateSize: d.estate.size };
  return {};
}

function toOwnedToken(r: NftResult): OwnedToken {
  return {
    id: r.nft.id,
    contractAddress: r.nft.contractAddress,
    tokenId: r.nft.tokenId,
    issuedId: r.nft.issuedId ?? undefined,
    itemId: r.nft.itemId ?? null,
    name: r.nft.name,
    category: r.nft.category,
    image: r.nft.image,
    rarity: nftRarity(r.nft.data),
    network: r.nft.network,
    chainId: r.nft.chainId,
    owner: r.nft.owner,
    urn: r.nft.urn,
    isOnSale: r.order != null,
    orderPriceWei: r.order?.price ?? undefined,
    tradeId: r.order?.tradeId ?? undefined,
    ...landOf(r.nft.data),
    ...(r.order && !r.order.tradeId
      ? { legacyOrder: { id: r.order.id, marketplaceAddress: r.order.marketplaceAddress, price: r.order.price, chainId: r.order.chainId } }
      : {}),
  };
}

export async function fetchTokenById(contractAddress: string, tokenId: string, opts: Opts): Promise<OwnedToken | null> {
  const json = await opts.client.market.nfts<DataTotal<NftResult>>({ contractAddress, tokenId, first: 1 }, o(opts));
  const r = json.data?.[0];
  return r && r.nft.tokenId === tokenId ? toOwnedToken(r) : null;
}

export async function fetchOwnedToken(owner: string, contractAddress: string, tokenId: string, opts: Opts): Promise<OwnedToken | null> {
  try {
    const json = await opts.client.market.nfts<DataTotal<NftResult>>({ owner: owner.toLowerCase(), contractAddress, tokenId, first: 1 }, o(opts));
    const r = json.data?.[0];
    return r && r.nft.tokenId === tokenId ? toOwnedToken(r) : null;
  } catch {
    return null;
  }
}

export async function fetchOwnsItem(owner: string, contractAddress: string, itemId: string, opts: Opts): Promise<boolean> {
  return (await fetchOwnedItemCount(owner, contractAddress, itemId, opts)) > 0;
}

export async function fetchOwnedItemCount(owner: string, contractAddress: string, itemId: string, opts: Opts): Promise<number> {
  try {
    const json = await opts.client.market.nfts<DataTotal<NftResult>>({ owner: owner.toLowerCase(), contractAddress, itemId, first: 1 }, o(opts));
    return typeof json.total === "number" ? json.total : 0;
  } catch {
    return 0;
  }
}

export type ResaleTokenInfo = { seller?: string; issuedId?: string };

export async function fetchResaleTokenInfo(contractAddress: string, tokenId: string, opts: Opts): Promise<ResaleTokenInfo> {
  try {
    const json = await opts.client.market.nfts<DataTotal<NftResult>>({ contractAddress, tokenId, first: 1 }, o(opts));
    const row = json.data?.[0];
    if (!row?.nft || row.nft.tokenId !== tokenId) return {};
    return { seller: row.nft.owner ?? row.order?.owner, issuedId: row.nft.issuedId ?? undefined };
  } catch {
    return {};
  }
}

export async function fetchResaleTokenInfos(contractAddress: string, tokenIds: string[], opts: Opts): Promise<Record<string, ResaleTokenInfo>> {
  const entries = await Promise.all(tokenIds.map(async (id) => [id, await fetchResaleTokenInfo(contractAddress, id, opts)] as const));
  return Object.fromEntries(entries);
}

export type ItemMeta = {
  name?: string;
  thumbnail?: string;
  description: string;
  isSmart: boolean;
  utility: string | null;
  urn: string | null;
  wearableCategory: string | null;
  gender: Gender;
  available: number | null;
  creator: string | null;
  rarity: string | null;
  category: string | null;
  chainId: number | null;
  network: string | null;
  emoteLoop?: boolean;
  emoteHasSound?: boolean;
  emoteHasProps?: boolean;
};

function toSupply(raw: string | number | undefined | null): number | null {
  if (raw == null) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export async function fetchItemMeta(contractAddress: string, itemId: string, opts: Opts): Promise<ItemMeta | null> {
  const json = await opts.client.market.items<
    DataTotal<{
      name?: string;
      thumbnail?: string;
      utility?: string | null;
      urn?: string;
      available?: string | number;
      creator?: string;
      rarity?: string;
      category?: string;
      chainId?: number;
      network?: string;
      data?: {
        wearable?: { description?: string; isSmart?: boolean; category?: string; bodyShapes?: string[] };
        emote?: { description?: string; category?: string; loop?: boolean; hasSound?: boolean; hasGeometry?: boolean };
      };
    }>
  >({ contractAddress, itemId, first: 1 }, o(opts));
  const row = json.data?.[0];
  if (!row) return null;
  return {
    name: row.name,
    thumbnail: row.thumbnail,
    description: (row.data?.wearable?.description ?? row.data?.emote?.description ?? "").trim(),
    isSmart: !!row.data?.wearable?.isSmart,
    utility: row.utility?.trim() || null,
    urn: row.urn ?? null,
    wearableCategory: row.data?.wearable?.category ?? row.data?.emote?.category ?? null,
    gender: toGender(row.data?.wearable?.bodyShapes),
    available: toSupply(row.available),
    creator: row.creator ?? null,
    rarity: row.rarity ?? null,
    category: row.category ?? null,
    chainId: row.chainId ?? null,
    network: row.network ?? null,
    ...(row.data?.emote
      ? { emoteLoop: row.data.emote.loop, emoteHasSound: row.data.emote.hasSound, emoteHasProps: row.data.emote.hasGeometry }
      : {}),
  };
}
