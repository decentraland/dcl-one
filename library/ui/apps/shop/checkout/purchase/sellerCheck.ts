// A purchase of signed listings reads, before each of its requests, whether they still stand (`saleEnd`) and, for a
// token somebody owns, whether its seller lets the marketplace take it (`readSellerPermission`). One that can't be sold
// stops there: nothing more is asked of the buyer or sent. One that Credits pay, in whole or in part, reads only the first.

import { ASSET_TYPE } from "@shop/checkout/lib/trade";
import { MARKETPLACE_ABI } from "@shop/checkout/chain/abi";
import { refusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import type { ChainId } from "@shop/model/chain";
import { decodeFunctionData, type Hex } from "viem";
import { saleEnd, type SaleEnd } from "../lib/listingEnded";
import { readSellerPermission, type ListedToken, type SellerPermission } from "../lib/sellerPermission";
import { getOnChainCoupon, getOnChainTrade, type ListingCoupon, type SignedTrade } from "./encoding";
import type { RailContext } from "./rail";

type Stop = Exclude<SellerPermission, "on">;
/** What went out for the purchase before it stopped: its approval, or only the clearing of an earlier one. */
export type AlreadySent = "authorized" | "cleared";

const WHY: Record<Stop, string> = {
  off: "the seller isn't selling this item right now",
  moved: "this item is no longer available",
  unread: "we couldn't check this listing",
};
const AFTER: Record<AlreadySent, string> = {
  authorized: "Your MANA is authorized, but ",
  cleared: "Your earlier MANA authorization was turned off, but ",
};

/** Credits held for the purchase before it stopped: by a credit that was issued, or `maybe`, by a request whose answer was never read. */
export type CreditsHeld = boolean | "maybe";
const held = (credits: CreditsHeld): string => (credits === "maybe" ? " Any Credits it held come back on their own." : credits ? " The Credits it held come back on their own." : "");

/** Whether an earlier try of the same purchase may have been sent, its result unknown: then nobody can say that nothing was bought. */
export type EarlierTry = () => boolean;

function said(stop: Stop, sent?: AlreadySent, creditsHeld: CreditsHeld = false, earlier = false): string {
  const so = earlier ? ". Your earlier try may have gone through, so check My Items before you try again." : `, so nothing was bought.${stop === "unread" ? " Try again in a moment." : ""}`;
  const why = `${WHY[stop]}${so}${held(creditsHeld)}`;
  return sent ? `${AFTER[sent]}${why}` : why[0]!.toUpperCase() + why.slice(1);
}

/** What is said of an item no longer available after a try that may have bought it. */
export const GONE_AFTER_TRY = said("moved", undefined, false, true);

/** Nothing of what it stopped was signed for or sent. `earlier`: a try before it may have been (`EarlierTry`). */
export class SellerStoppedError extends Error {
  override name = "SellerStoppedError";
  /** Only its discount ended, the listing proved to stand, with nothing sent, held or tried before: a screen may say that instead. */
  readonly discountEnded: boolean;
  constructor(
    readonly stop: Stop,
    sent?: AlreadySent,
    readonly creditsHeld?: CreditsHeld,
    readonly earlier = false,
    end?: SaleEnd | null,
  ) {
    super(said(stop, sent, creditsHeld, earlier));
    this.discountEnded = end === "discount" && !sent && !creditsHeld && !earlier;
  }
}

type SoldAsset = { assetType: number | bigint; contractAddress: string; tokenId?: string | number; value?: string | bigint };
type Listing<Asset extends SoldAsset = SoldAsset> = { contract: string; signer: string; sent: readonly Asset[] };

/** The tokens a signed listing sells, each taken from its signer by the marketplace it was signed for. */
export const listedTokens = (trade: Listing): ListedToken[] =>
  trade.sent.flatMap((asset) =>
    Number(asset.assetType) === ASSET_TYPE.ERC721 ? [{ contractAddress: asset.contractAddress, tokenId: String(asset.tokenId ?? asset.value), seller: trade.signer, operator: trade.contract }] : [],
  );

/** The tokens the call `data` buys at `marketplace`; null for a call that isn't a marketplace's sale. */
export function tokensOfCall(marketplace: string, data: Hex): ListedToken[] | null {
  try {
    const call = decodeFunctionData({ abi: MARKETPLACE_ABI, data });
    if (call.functionName !== "accept" && call.functionName !== "acceptWithCoupon") return null;
    return call.args[0].flatMap(({ signer, sent }) => listedTokens({ contract: marketplace, signer, sent }));
  } catch {
    return null;
  }
}

type CheckContext = Pick<RailContext, "reader" | "wait" | "buyer">;

/** Trades of one marketplace, as a call takes them, with the coupon of each if any. */
const saleOf = (ctx: CheckContext, trades: readonly SignedTrade[], coupons: readonly ListingCoupon[]) => ({
  marketplace: trades[0]!.contract,
  trades: trades.map((trade) => getOnChainTrade(trade, ctx.buyer)),
  coupons: coupons.map((coupon) => getOnChainCoupon(coupon)),
});

/** A check of a purchase's listings: throws `SellerStoppedError` once one ended. `creditsHeld`: whether a credit was issued for it. */
export type ListingCheck = (sent?: AlreadySent, creditsHeld?: CreditsHeld) => Promise<void>;

/**
 * The check a purchase that Credits pay, in whole or in part, makes before its credit is issued and before each request
 * after; undefined for one of no signed listing. A chain that doesn't answer stops nothing. `asked`: whether an earlier
 * request for its Credits may still hold some, and then it isn't said that only its discount ended.
 */
export function listingCheck(ctx: CheckContext, chainId: ChainId, trades: readonly SignedTrade[], coupons: readonly ListingCoupon[] = [], earlier?: EarlierTry, asked?: () => boolean): ListingCheck | undefined {
  if (trades.length === 0) return undefined;
  let sale: ReturnType<typeof saleOf> | undefined;
  return async (sent, creditsHeld) => {
    // Prepared by the first check, as `sellerCheck` does.
    sale ??= saleOf(ctx, trades, coupons);
    const end = await saleEnd(chainId, sale, ctx.reader);
    if (end) throw refusedBeforeWallet(new SellerStoppedError("moved", sent, creditsHeld, earlier?.(), asked?.() ? "sale" : end));
  };
}

/**
 * The check a purchase of `trades`, with the coupon of each if any, makes before each of its requests; undefined for one of
 * no signed listing. An item not minted yet takes nothing from its seller, so it needs no permission. The error
 * says it is the page's own, so no other way of sending is tried.
 */
export function sellerCheck(
  ctx: CheckContext,
  chainId: ChainId,
  trades: readonly SignedTrade[],
  coupons: readonly ListingCoupon[] = [],
  earlier?: EarlierTry,
): ((sent?: AlreadySent) => Promise<void>) | undefined {
  if (trades.length === 0) return undefined;
  // Prepared by the first check, whose caller ends the purchase on a listing that can't be read.
  const prepare = () => ({ tokens: trades.flatMap((trade) => listedTokens(trade)), sale: saleOf(ctx, trades, coupons) });
  let prepared: ReturnType<typeof prepare> | undefined;
  return async (sent) => {
    const { tokens, sale } = (prepared ??= prepare());
    // Read at once: a listing that ended says so, whatever its seller's permission is.
    const permission = tokens.length > 0 ? readSellerPermission(chainId, tokens, ctx.reader, ctx.wait?.sleep ? { sleep: ctx.wait.sleep } : {}) : "on";
    const end = await saleEnd(chainId, sale, ctx.reader);
    const answer = end ? "moved" : await permission;
    if (answer !== "on") throw refusedBeforeWallet(new SellerStoppedError(answer, sent, undefined, earlier?.(), end));
  };
}

/** Whether the buyer holds by now every one of `tokens`. False for none, and while the chain doesn't say. */
export async function heldByBuyer({ reader, wait, buyer }: CheckContext, chainId: ChainId, tokens: readonly Pick<ListedToken, "contractAddress" | "tokenId">[]): Promise<boolean> {
  // Read as a seller's token is: any answer but these two says that the buyer isn't its owner, or nothing.
  const answers = await Promise.all(tokens.map(({ contractAddress, tokenId }) => readSellerPermission(chainId, [{ contractAddress, tokenId, seller: buyer, operator: buyer }], reader, wait?.sleep ? { sleep: wait.sleep } : {})));
  return answers.length > 0 && answers.every((answer) => answer === "on" || answer === "off");
}
