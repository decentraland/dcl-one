// The seller's own listing, read again before it is taken down. A cancellation goes to the chain, the contract and the token
// that the answer names, so each of them is checked against the token on screen first: null when it isn't that listing.

import type { ShopClient } from "@shop/api/shop";
import { fetchLegacyOrders, type Order } from "@shop/market/lib/api";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { fetchTrade, TRADE_ASSET, type Trade } from "../lib/trades";

type ListedToken = { chainId: number; contractAddress: string; tokenId: string };

export const sameToken = (a: { chainId: number; contractAddress: string; tokenId?: string | null }, b: ListedToken): boolean => a.chainId === b.chainId && a.tokenId === b.tokenId && sameAddress(a.contractAddress, b.contractAddress);

/** `seller`'s signed listing `id` of `token`. */
export async function fetchOwnTrade(id: string, seller: string, token: ListedToken): Promise<Trade | null> {
  const trade = await fetchTrade(id);
  const isIt = trade.id === id && sameAddress(trade.signer, seller) && trade.sent.some((asset) => asset.assetType === TRADE_ASSET.ERC721 && sameToken({ ...asset, chainId: trade.chainId }, token));
  return isIt ? trade : null;
}

/** `seller`'s classic order for `token`, at its chain's own marketplace. `id`: that order and no other. */
export async function fetchOwnOrder(client: ShopClient, seller: string, token: ListedToken, id?: string): Promise<Order | null> {
  const venue = LEGACY_MARKETPLACE[token.chainId as ChainId]?.address;
  if (!venue) return null;
  const orders = await fetchLegacyOrders(client, { contractAddress: token.contractAddress, tokenId: token.tokenId, owner: seller });
  const order = orders.find((open) => (id === undefined || open.id === id) && sameAddress(open.owner, seller) && sameToken(open, token) && (!open.marketplaceAddress || sameAddress(open.marketplaceAddress, venue)));
  return order ? { ...order, marketplaceAddress: venue } : null;
}
