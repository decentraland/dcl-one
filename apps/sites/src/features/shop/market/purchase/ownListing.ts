// The seller's own listing, read again before it is taken down. A cancellation goes to the chain, the contract and the token
// that the answer names, so each of them is checked against the token on screen first: null when it isn't that listing.

import type { ShopClient } from "@shop/api/shop";
import { fetchLegacyOrders, type MyAsset, type Order } from "@shop/market/lib/api";
import { LEGACY_MARKETPLACE, marketplaceForTrade } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { fetchTrade, TRADE_ASSET, TradeNotFoundError, type Trade } from "../lib/trades";

type ListedToken = { chainId: number; contractAddress: string; tokenId: string };

export const sameToken = (a: { chainId: number; contractAddress: string; tokenId?: string | null }, b: ListedToken): boolean => a.chainId === b.chainId && a.tokenId === b.tokenId && sameAddress(a.contractAddress, b.contractAddress);

/** Which listing a token has. One with no id can't be told from another, so nothing is taken down for it. */
export type ListingRef = { kind: "trade" | "order"; id: string };

/** `dead`: a signed listing this page already saw cancelled, which the index may still list for a while. It has none. */
export function listingOf(token: Pick<MyAsset, "isOnSale" | "listing">, dead: (tradeId: string) => boolean = () => false): ListingRef | null {
  if (!token.isOnSale || !token.listing) return null;
  if (token.listing.tradeId) return dead(token.listing.tradeId) ? null : { kind: "trade", id: token.listing.tradeId };
  return { kind: "order", id: token.listing.orderId };
}

export const sameListing = (a: ListingRef | null, b: ListingRef | null): boolean => a?.kind === b?.kind && a?.id === b?.id;

/** `seller`'s signed listing `id` of `token`, at one of its chain's marketplaces. */
export async function fetchOwnTrade(id: string, seller: string, token: ListedToken): Promise<Trade | null> {
  const trade = await fetchTrade(id).catch((e: unknown) => {
    // Gone from the node: it was sold, or taken down.
    if (e instanceof TradeNotFoundError) return null;
    throw e;
  });
  if (!trade) return null;
  const isIt =
    trade.id === id &&
    sameAddress(trade.signer, seller) &&
    marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId }) !== null &&
    trade.sent.some((asset) => asset.assetType === TRADE_ASSET.ERC721 && sameToken({ ...asset, chainId: trade.chainId }, token));
  return isIt ? trade : null;
}

/** `seller`'s classic order `id` for `token`, at its chain's own marketplace. */
export async function fetchOwnOrder(client: ShopClient, id: string, seller: string, token: ListedToken): Promise<Order | null> {
  const venue = LEGACY_MARKETPLACE[token.chainId as ChainId]?.address;
  if (!venue || !id) return null;
  const orders = await fetchLegacyOrders(client, { contractAddress: token.contractAddress, tokenId: token.tokenId, owner: seller });
  const order = orders.find((open) => open.id === id && sameAddress(open.owner, seller) && sameToken(open, token) && (!open.marketplaceAddress || sameAddress(open.marketplaceAddress, venue)));
  return order ? { ...order, marketplaceAddress: venue } : null;
}
