// What an email account's resale screens read and match before the press (`resaleAuthority.ts`): the listing a new price
// replaces or a removal takes down must be exactly the one the page shows, signed by the account, on a deployed
// marketplace, so the cancellation the account confirms is of that listing and nothing else.

import { manaToken, marketplaceForTrade } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import { isPolygon } from "@shop/model/chain";
import { parseManaWei } from "@shop/model/money";

import { onChainTrade, signedBySigner, TRADE_ASSET, type Trade } from "../../market/lib/trades";
import type { ReviewedListing } from "./resaleAuthority";

/**
 * `trade` as the listing an email account may replace or take down: on Polygon, `token`'s chain; signed by `account` (its
 * signature recovered on its own marketplace, any deployed one); selling exactly that token, with no fingerprint, for
 * exactly `priceWei` of the chain's MANA paid to `account`. Null for anything else, a legacy order or an Estate included:
 * nothing is confirmed or signed for it.
 */
export async function reviewedListing(
  trade: Trade,
  token: { contractAddress: string; tokenId: string; chainId: number },
  account: string,
  priceWei: bigint,
): Promise<ReviewedListing | null> {
  const venue = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  if (!venue || !isPolygon(trade.chainId) || trade.chainId !== token.chainId || !sameAddress(trade.signer, account)) return null;
  const [sold, ...moreSold] = trade.sent;
  const [paid, ...morePaid] = trade.received;
  if (!sold || moreSold.length > 0 || sold.assetType !== TRADE_ASSET.ERC721) return null;
  if (!sameAddress(sold.contractAddress, token.contractAddress) || sold.tokenId !== token.tokenId || (sold.extra || "0x") !== "0x") return null;
  if (!paid || morePaid.length > 0 || paid.assetType !== TRADE_ASSET.ERC20 || !sameAddress(paid.contractAddress, manaToken(trade.chainId).address)) return null;
  // Paid to the account by name: one that names nobody is paid to its signer, which the in-app signer doesn't take on trust.
  if (!sameAddress(paid.beneficiary, account) || parseManaWei(paid.amount) !== priceWei) return null;
  if (!(await signedBySigner(trade))) return null;
  return { venue: venue.address.toLowerCase(), priceWei, expiration: onChainTrade(trade, account).checks.expiration };
}
