// What an email account's resale screens read and match before the press (`resaleAuthority.ts`): the listing a new price
// replaces or a removal takes down must be exactly the one its list shows, signed by the account, on a deployed
// marketplace. Its trade is kept whole, signature included: that trade is what the account confirms and the only one its
// in-app wallet then cancels. A later read only confirms that the listing is still that one, never takes its place. An
// on-chain order is matched the same way to what its book holds: the order's id stands for its terms.

import { encodeFunctionData } from "viem";

import { manaToken, MARKETPLACE_ABI, marketplaceForTrade, orderBook } from "@shop/market/lib/contracts";
import { frozenCopy } from "@shop/market/lib/intentProvider";
import { sameAddress } from "@shop/model/address";
import { isPolygon } from "@shop/model/chain";
import { type ManaWei, parseManaWei } from "@shop/model/money";

import { landChainId } from "@/data/lib/shop/land-chain";

import { onChainTrade, signedBySigner, TRADE_ASSET, type Trade, tradePrice } from "../../market/lib/trades";
import { cancelOrderCall, fetchOwnTrade, openOrder, sameToken, type SellerOrder, shownExpiry } from "../../market/purchase/ownListing";
import type { ReviewedListing } from "./resaleAuthority";

export type ListedToken = { contractAddress: string; tokenId: string; chainId: number };

/** A listing as read and matched, with its trade as the node served it, frozen: what a cancellation sends. An on-chain order has none. */
export type PreparedListing = { id: string; trade: Trade | null; reviewed: ReviewedListing };

/** Its price, in the currency it was listed in: an on-chain order's is always MANA. */
export const preparedPrice = ({ trade, reviewed }: PreparedListing) => (trade ? tradePrice(trade) : { kind: "mana" as const, wei: reviewed.priceWei as ManaWei });

/** The listing isn't exactly the one its list shows, or is gone: nothing was confirmed or signed. */
export class ListingNotShownError extends Error {
  override name = "ListingNotShownError";
}

/** A time in milliseconds as the contracts hold it. */
const wholeSeconds = (ms: number) => Math.floor(ms / 1000);

/**
 * `trade` as the listing `order`, a row of the account's list, that an email account may replace or take down: the same id,
 * on the row's marketplace (any deployed one) on `token`'s chain, Polygon or the Shop's Ethereum; signed by `account` there;
 * selling exactly that token, with no fingerprint on Polygon (an Estate's listing has one), for exactly the row's price, in MANA or in dollars, paid in the chain's MANA to `account`, until the second the row
 * shows. `reviewed.usdPegged` says which of the two the price is in. Null for anything else: nothing is confirmed or signed for it.
 */
export async function matchListing(trade: Trade, order: SellerOrder, token: ListedToken, account: string): Promise<PreparedListing | null> {
  const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  const onPolygon = isPolygon(trade.chainId);
  if (!venue || (!onPolygon && trade.chainId !== landChainId()) || trade.chainId !== token.chainId || trade.type !== "public_nft_order") return null;
  if (!order.tradeId || trade.id !== order.tradeId || !sameToken(order, token) || !sameAddress(order.marketplaceAddress, venue.address)) return null;
  if (!sameAddress(trade.signer, account) || !sameAddress(order.owner, account)) return null;
  const [sold, ...moreSold] = trade.sent;
  const [paid, ...morePaid] = trade.received;
  if (!sold || moreSold.length > 0 || sold.assetType !== TRADE_ASSET.ERC721) return null;
  if (!sameAddress(sold.contractAddress, token.contractAddress) || sold.tokenId !== token.tokenId || (onPolygon && (sold.extra || "0x") !== "0x")) return null;
  if (!paid || morePaid.length > 0 || (paid.assetType !== TRADE_ASSET.ERC20 && paid.assetType !== TRADE_ASSET.USD_PEGGED_MANA) || !sameAddress(paid.contractAddress, manaToken(trade.chainId).address)) return null;
  // Paid to the account by name: one that names nobody is paid to its signer, which the in-app signer doesn't take on trust.
  const priceWei = parseManaWei(order.price);
  if (priceWei === null || !sameAddress(paid.beneficiary, account) || parseManaWei(paid.amount) !== priceWei) return null;
  // What the contract holds is whole seconds: the row's date is the one signed when they are the same second.
  if (order.expiresAt === null || !Number.isSafeInteger(trade.checks.expiration) || wholeSeconds(trade.checks.expiration) !== wholeSeconds(order.expiresAt)) return null;
  const kept = frozenCopy(trade);
  if (!(await signedBySigner(kept))) return null;
  const onChain = onChainTrade(kept, account.toLowerCase());
  return {
    id: kept.id,
    trade: kept,
    reviewed: {
      venue: venue.address.toLowerCase(),
      priceWei,
      usdPegged: paid.assetType === TRADE_ASSET.USD_PEGGED_MANA,
      expiration: onChain.checks.expiration,
      cancellation: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[onChain]] }),
    },
  };
}

/**
 * What the book holds as the on-chain order `order`, a row of the account's list, that an email account may replace or take
 * down through the relay: on Polygon, `account`'s order of exactly `token`, with the row's id, at its price and until the
 * date it shows, still ahead. Null for anything else. Throws when the book can't be read.
 */
export async function matchOrder(order: SellerOrder, token: ListedToken, account: string): Promise<PreparedListing | null> {
  const book = isPolygon(token.chainId) ? orderBook(token.chainId, order.marketplaceAddress) : null;
  if (!book || order.tradeId || !sameToken(order, token) || !sameAddress(order.owner, account)) return null;
  const open = await openOrder(book.address, order.id, account, token);
  if (!open || open.price !== parseManaWei(order.price)) return null;
  // One the list lacks was read from the book itself, and keeps the expiry it read.
  if ("rawExpiry" in order ? order.rawExpiry !== String(open.expiry) : order.expiresAt !== shownExpiry(open.expiry)) return null;
  const id = order.id.toLowerCase();
  return { id, trade: null, reviewed: { venue: book.address, order: id, priceWei: open.price, usdPegged: false, expiration: open.expiry, cancellation: cancelOrderCall(token) } };
}

/** Reads `order`'s trade, or its book, and matches it. Throws `ListingNotShownError` when it isn't the row's, and the read's own error when it can't be read. */
export async function prepareListing(order: SellerOrder, token: ListedToken, account: string, signal?: AbortSignal): Promise<PreparedListing> {
  const trade = order.tradeId ? await fetchOwnTrade(order.tradeId, account, token, signal) : null;
  const prepared = order.tradeId ? trade && (await matchListing(trade, order, token, account)) : await matchOrder(order, token, account);
  if (!prepared) throw new ListingNotShownError();
  return prepared;
}

/** Whether two reads are the one listing: the same id and the same cancellation, byte for byte (a signed one's salt and signature included), on the same marketplace. */
export function samePreparedListing(a: PreparedListing, b: PreparedListing): boolean {
  return a.id === b.id && a.reviewed.venue === b.reviewed.venue && a.reviewed.cancellation === b.reviewed.cancellation;
}
