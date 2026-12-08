// What a purchase from the item page buys: the asset of the row that names the shown listing or token, on that row's own
// chain. Ethereum and Polygon contracts can share an address, so the network is never taken from the item's metadata
// (read by contract and item ID alone) or from the page's placeholder. The offer, the cart line and so the cart's
// re-check and the purchase it settles all use this one asset.

import { parseEvmAddress } from "@shop/model/address";
import { assetKey, itemAsset, tokenAsset, type AssetId } from "@shop/model/asset";
import { isEthereum, isPolygon } from "@shop/model/chain";
import { normalizeDecimal } from "@shop/model/decimal";

export type PurchaseRow = { chainId: number; contractAddress: string; itemId?: string | null; tokenId?: string | null } | null | undefined;

export type PurchaseIdentity =
  | { kind: "ready"; asset: AssetId }
  | { kind: "pending" }
  | { kind: "conflict" };

export type PurchaseRoute = { contractAddress: string; itemId: string | null; tokenId: string | null };

const sameId = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const x = normalizeDecimal(a);
  return x !== null && x === normalizeDecimal(b);
};

const sameContract = (row: NonNullable<PurchaseRow>, contract: string): boolean => row.contractAddress.toLowerCase() === contract.toLowerCase();

const sellsOn = (chainId: number): boolean => isEthereum(chainId) || isPolygon(chainId);

export function purchaseIdentity(route: PurchaseRoute, rows: { listing?: PurchaseRow; token?: PurchaseRow; tokenResale?: PurchaseRow }): PurchaseIdentity {
  const contract = parseEvmAddress(route.contractAddress);
  if (!contract) return { kind: "conflict" };
  if (route.tokenId) {
    const named = [rows.token, rows.tokenResale].filter((row): row is NonNullable<PurchaseRow> => !!row);
    if (!named.length) return { kind: "pending" };
    if (named.some((row) => !sameContract(row, contract) || !sameId(row.tokenId, route.tokenId) || !sellsOn(row.chainId))) return { kind: "conflict" };
    const chainId = named[0]!.chainId;
    if (named.some((row) => row.chainId !== chainId)) return { kind: "conflict" };
    return ready(() => tokenAsset(chainId, contract, route.tokenId!));
  }
  if (!route.itemId) return { kind: "pending" };
  const listing = rows.listing;
  if (!listing) return { kind: "pending" };
  if (!sameContract(listing, contract) || !sameId(listing.itemId, route.itemId) || !sellsOn(listing.chainId)) return { kind: "conflict" };
  if (listing.tokenId) return ready(() => tokenAsset(listing.chainId, contract, listing.tokenId!));
  return ready(() => itemAsset(listing.chainId, contract, route.itemId!));
}

function ready(build: () => AssetId): PurchaseIdentity {
  try {
    return { kind: "ready", asset: build() };
  } catch {
    return { kind: "conflict" };
  }
}

export type ReviewedListing = { tradeId?: string; orderId?: string; acquisition?: string; manaWei?: string | null; orderPrice?: string | null };

export function purchaseReviewKey(asset: AssetId | null, listing: ReviewedListing): string | null {
  if (!asset) return null;
  return [assetKey(asset), listing.tradeId ?? "", listing.orderId ?? "", listing.acquisition ?? "", listing.manaWei ?? "", listing.orderPrice ?? ""].join("|");
}
