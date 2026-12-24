// What an email account's resale screens read and match before the press (`resaleAuthority.ts`): the listing a new price
// replaces or a removal takes down must be exactly the one its list shows, signed by the account, on a deployed
// marketplace. Its trade is kept whole, signature included: that trade is what the account confirms and the only one its
// in-app wallet then cancels. A later read only confirms that the listing is still that one, never takes its place.

import { encodeFunctionData } from "viem";

import { manaToken, MARKETPLACE_ABI, marketplaceForTrade } from "@shop/market/lib/contracts";
import { frozenCopy } from "@shop/market/lib/intentProvider";
import { sameAddress } from "@shop/model/address";
import { isPolygon } from "@shop/model/chain";
import { parseManaWei } from "@shop/model/money";

import { landChainId } from "@/data/lib/shop/land-chain";

import { onChainTrade, signedBySigner, TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { fetchOwnTrade, sameToken, type SellerOrder } from "../../market/purchase/ownListing";
import type { ReviewedListing } from "./resaleAuthority";

export type ListedToken = { contractAddress: string; tokenId: string; chainId: number };

/** A listing as read and matched, with its trade as the node served it, frozen: what a cancellation sends. */
export type PreparedListing = { id: string; trade: Trade; reviewed: ReviewedListing };

/** `usdPegged`: a price in dollars, paid in MANA at the rate when it sells, is taken too. Only where the screen that takes the listing down, or replaces it with one in MANA, shows that price. */
export type ListingTerms = { usdPegged?: boolean };

/** The signed listing isn't exactly the one its list shows, or is gone: nothing was confirmed or signed. */
export class ListingNotShownError extends Error {
  override name = "ListingNotShownError";
}

/** A time in milliseconds as the contracts hold it. */
const wholeSeconds = (ms: number) => Math.floor(ms / 1000);

/**
 * `trade` as the listing `order`, a row of the account's list, that an email account may replace or take down: the same id,
 * on the row's marketplace (any deployed one) on `token`'s chain, Polygon or the Shop's Ethereum; signed by `account` there;
 * selling exactly that token, with no fingerprint on Polygon (an Estate's listing has one), for exactly the row's price in the chain's MANA paid to `account`, until the second the row
 * shows. With `usdPegged`, that price may be in dollars instead. Null for anything else, a legacy order included: nothing is confirmed or signed for it.
 */
export async function matchListing(trade: Trade, order: SellerOrder, token: ListedToken, account: string, { usdPegged = false }: ListingTerms = {}): Promise<PreparedListing | null> {
  const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  const onPolygon = isPolygon(trade.chainId);
  if (!venue || (!onPolygon && trade.chainId !== landChainId()) || trade.chainId !== token.chainId || trade.type !== "public_nft_order") return null;
  if (!order.tradeId || trade.id !== order.tradeId || !sameToken(order, token) || !sameAddress(order.marketplaceAddress, venue.address)) return null;
  if (!sameAddress(trade.signer, account) || !sameAddress(order.owner, account)) return null;
  const [sold, ...moreSold] = trade.sent;
  const [paid, ...morePaid] = trade.received;
  if (!sold || moreSold.length > 0 || sold.assetType !== TRADE_ASSET.ERC721) return null;
  if (!sameAddress(sold.contractAddress, token.contractAddress) || sold.tokenId !== token.tokenId || (onPolygon && (sold.extra || "0x") !== "0x")) return null;
  if (!paid || morePaid.length > 0 || (paid.assetType !== TRADE_ASSET.ERC20 && !(usdPegged && paid.assetType === TRADE_ASSET.USD_PEGGED_MANA)) || !sameAddress(paid.contractAddress, manaToken(trade.chainId).address)) return null;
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

/** Reads `order`'s trade and matches it. Throws `ListingNotShownError` when it isn't the row's, and the read's own error when it can't be read. */
export async function prepareListing(order: SellerOrder, token: ListedToken, account: string, signal?: AbortSignal, terms?: ListingTerms): Promise<PreparedListing> {
  const trade = order.tradeId ? await fetchOwnTrade(order.tradeId, account, token, signal) : null;
  const prepared = trade && (await matchListing(trade, order, token, account, terms));
  if (!prepared) throw new ListingNotShownError();
  return prepared;
}

/** Whether two reads are the one signed listing: the same cancellation, byte for byte (its salt and signature included), on the same marketplace. */
export function sameSignedListing(a: PreparedListing, b: PreparedListing): boolean {
  return a.id === b.id && a.reviewed.venue === b.reviewed.venue && a.reviewed.cancellation === b.reviewed.cancellation;
}
