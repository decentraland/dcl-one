// from: shop@94584a5c:app/src/lib/api.ts (the item and token reads of the detail page);
//       marketplace@f3956826:webapp/src/modules/vendor/decentraland/nft/{api,authApi}.ts, webapp/src/modules/{item,nft}/actions.ts (FETCH_ITEM_REQUEST, FETCH_NFT_REQUEST)
// Licence of the Marketplace parts: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd.

import type { NftResult } from "@catalyst-api/market/NftResult";
import { fetchUnified, unifiedListingToItem, type UnifiedListingRaw, type Opts, type UnifiedListing } from "../discovery/api";
import { catalogNetwork, toGender, type CatalogNetwork, type Gender } from "../discovery/lib/catalogItem";
import { isResale } from "../market/access-rule";
import { isEthereum, type ChainId } from "../model/chain";

function o(opts: Opts) {
  return opts.signal ? { signal: opts.signal } : undefined;
}

type DataTotal<T> = { data?: T[]; total?: number };

export function pickItemListing<T extends Pick<UnifiedListing, "tokenId" | "source">>(items: T[]): T | null {
  const rank = (l: T) => (l.tokenId ? 2 : 0) + (l.source === "native" ? 0 : 1);
  return items.reduce<T | null>((best, row) => (!best || rank(row) < rank(best) ? row : best), null);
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

/** Display rows and the summary used by the resale action come from the same book. */
export async function fetchItemListings(
  contractAddress: string,
  itemId: string,
  network: CatalogNetwork,
  page: { sortBy: "cheapest" | "mostExpensive" | "issueNumber"; skip: number; first: number; excludeTradeTokenId?: string },
  opts: Opts,
) {
  const result = await opts.client.catalog.itemListings({ contractAddress, itemId, network, ...page }, o(opts));
  const { data, total } = result;
  if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(data) || data.length !== Math.max(0, Math.min(page.first, total - page.skip))) {
    throw new Error("Invalid listing page");
  }
  return result;
}

/** A purchase refers to a specific copy, independently of the visible activity page. */
export async function fetchTokenResale(contractAddress: string, itemId: string, network: CatalogNetwork, tokenId: string, opts: Opts): Promise<UnifiedListing | null> {
  const row = await opts.client.catalog.tokenResale<UnifiedListingRaw>({ contractAddress, itemId, network, tokenId }, o(opts));
  if (row === null) return null;
  if (row.contractAddress.toLowerCase() !== contractAddress.toLowerCase() || row.itemId !== itemId || row.tokenId !== tokenId ||
      catalogNetwork(row) !== network || row.listingType !== "secondary" || !row.tradeId) {
    throw new Error("Unexpected token resale");
  }
  return unifiedListingToItem(row, opts.creatorSales());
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

/** `chainId`: the token of that chain alone. An address can be a contract on Ethereum and another on Polygon. */
export async function fetchTokenById(contractAddress: string, tokenId: string, opts: Opts, chainId?: number): Promise<OwnedToken | null> {
  const network = chainId === undefined ? {} : { network: isEthereum(chainId as ChainId) ? "ETHEREUM" : "MATIC" };
  const json = await opts.client.market.nfts<DataTotal<NftResult>>({ contractAddress, tokenId, ...network, first: 1 }, o(opts));
  const r = json.data?.[0];
  return r && r.nft.tokenId === tokenId && (chainId === undefined || r.nft.chainId === chainId) ? toOwnedToken(r) : null;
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
