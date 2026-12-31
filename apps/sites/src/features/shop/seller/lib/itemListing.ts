// A creator's own sale of an item, for Credits, as the dialog that takes it down reads and matches it before the press.

import { manaToken, marketplaceForTrade } from "@shop/market/lib/contracts";
import { frozenCopy } from "@shop/market/lib/intentProvider";
import { shopFlags } from "@dcl/one-ui/apps/shop/flags";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { fetchPrimaryListingForItem } from "@shop/detail/api";
import { sameAddress } from "@shop/model/address";
import { isPolygon } from "@shop/model/chain";

import { fetchTrade, signedBySigner, TRADE_ASSET, type Trade, TradeNotFoundError } from "../../market/lib/trades";

export type ListedItem = { contractAddress: string; itemId: string; tradeId: string };

/** The listing isn't the one shown. Nothing was asked of anyone. */
export class ItemListingChangedError extends Error {
  override name = "ItemListingChangedError";
}
/** It is over: sold out, or taken down elsewhere. */
export class ItemListingGoneError extends Error {
  override name = "ItemListingGoneError";
}

/**
 * The listing `item` names, frozen: `account`'s order of that one item for Credits, on a deployed marketplace on Polygon.
 * `proven`: its signature is recovered too, for an in-app signer, which asks nobody; a contract wallet's can't be.
 */
export async function prepareItemRemoval(item: ListedItem, account: string, proven: boolean): Promise<Trade> {
  const trade: Trade & { status?: string } = await fetchTrade(item.tradeId).catch((e: unknown) => {
    throw e instanceof TradeNotFoundError ? new ItemListingGoneError() : e;
  });
  if (trade.status === "cancelled" || trade.status === "sold") throw new ItemListingGoneError();
  const [sent, ...moreSent] = trade.sent;
  const [received, ...moreReceived] = trade.received;
  const isIt =
    trade.id === item.tradeId &&
    trade.type === "public_item_order" &&
    isPolygon(trade.chainId) &&
    !!marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId }) &&
    sameAddress(trade.signer, account) &&
    moreSent.length === 0 &&
    sent?.assetType === TRADE_ASSET.COLLECTION_ITEM &&
    sameAddress(sent.contractAddress, item.contractAddress) &&
    sent.itemId === item.itemId &&
    moreReceived.length === 0 &&
    received?.assetType === TRADE_ASSET.USD_PEGGED_MANA &&
    sameAddress(received.contractAddress, manaToken(trade.chainId).address);
  if (!isIt || (proven && !(await signedBySigner(trade)))) throw new ItemListingChangedError();
  return frozenCopy(trade);
}

/** The creator's sale of `item` for Credits that the Shop has now, at its price before any discount. `old`: the one just taken down, which it may still have. */
export async function findItemListing(item: { contractAddress: string; blockchainItemId: string }, old: string): Promise<{ tradeId: string; credits: number } | null> {
  const listing = await fetchPrimaryListingForItem(item.contractAddress, item.blockchainItemId, { client: shopClient(), creatorSales: () => shopFlags().creatorSales });
  if (listing?.source !== "native" || !listing.tradeId || listing.tradeId === old) return null;
  return { tradeId: listing.tradeId, credits: listing.compareAtCredits ?? listing.priceCredits };
}
