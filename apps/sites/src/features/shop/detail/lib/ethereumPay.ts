// What an email account's purchase on Ethereum takes from its page before the dialog can review it, without React: the
// trade tied to the page's token, and what opening the dialog on a purchase already under way does.
import type { ShopEthereumNoticeReason } from "@dcl/one-ui";
import { TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { UNCONFIRMED_AFTER_MS } from "../../market/ethereum/purchase";
import type { SendRecord } from "../../market/ethereum/records";
import type { EthereumPurchaseView } from "../../market/ethereum/useEthereumPurchase";

/** The listing the buyer pressed Buy on, as its page holds it. */
export type EthereumListing = { tradeId: string | null; chainId: number; contractAddress: string; tokenId: string };

const sameId = (a: string, b: string): boolean => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

/**
 * Why `trade` isn't the listing on the page, or null when it is. The dialog names the page's token and no wallet shows
 * another one before the send, so a trade that gives anything else is never bought. A price in USD is bought only at the
 * MANA quote the node gave for it (`quoted`).
 */
export function tradeFault(trade: Trade, listing: EthereumListing, quoted: boolean): ShopEthereumNoticeReason | null {
  const [sent, ...more] = trade.sent;
  const token =
    trade.id === listing.tradeId &&
    trade.chainId === listing.chainId &&
    more.length === 0 &&
    sent?.assetType === TRADE_ASSET.ERC721 &&
    sent.contractAddress.toLowerCase() === listing.contractAddress.toLowerCase() &&
    sameId(sent.tokenId, listing.tokenId);
  if (!token) return "unsupported";
  const [price, ...others] = trade.received;
  if (others.length > 0 || !price) return "not-in-mana";
  if (price.assetType === TRADE_ASSET.ERC20) return null;
  return price.assetType === TRADE_ASSET.USD_PEGGED_MANA && quoted ? null : "not-in-mana";
}

/** How long after a purchase settled it is still one that just did. */
const JUST_SETTLED_MS = 2 * 60_000;

/**
 * Whether a purchase the page saw being sent went through just now. A page that slept, or that learned it from another tab,
 * finds one that may have been sold since: the chain has to say whose it is.
 */
export const justSettled = ({ sentAt, settledAt }: Pick<SendRecord, "sentAt" | "settledAt">, now: number): boolean =>
  now - sentAt < UNCONFIRMED_AFTER_MS && now - (settledAt ?? now) < JUST_SETTLED_MS;

/**
 * Whether opening the dialog reads its purchase again. The listing may have changed while the dialog was closed, so what
 * was read before isn't shown as it is. Not while the purchase is starting from this browser's records (reading again
 * would hide one on its way behind a new review), nor over one being sent, done, or that a new try would replace. One that
 * failed while the dialog was closed is told first (`seen`: the buyer has seen it).
 */
export function readsAgainOnOpen(view: Pick<EthereumPurchaseView, "funds" | "review" | "send" | "tryAgain">, seen: boolean): boolean {
  switch (view.send?.kind) {
    case undefined:
      return view.review !== null || view.funds !== "checking";
    case "failed":
      return seen;
    case "fee-moved":
      return true;
    case "unconfirmed":
      return view.tryAgain === null;
    default:
      return false;
  }
}
