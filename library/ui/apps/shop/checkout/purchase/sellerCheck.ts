// A purchase of signed listings reads, before each of its requests, whether they still stand (`signedSaleEnded`) and, for a
// token somebody owns, whether its seller lets the marketplace take it (`readSellerPermission`). One that can't be sold
// stops there: nothing more is asked of the buyer or sent. One that Credits pay, in whole or in part, reads only the first.

import { ASSET_TYPE } from "@shop/checkout/lib/trade";
import { MARKETPLACE_ABI } from "@shop/checkout/chain/abi";
import { refusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import type { ChainId } from "@shop/model/chain";
import { decodeFunctionData, type Hex } from "viem";
import { signedSaleEnded } from "../lib/listingEnded";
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

function said(stop: Stop, sent?: AlreadySent, creditsHeld: CreditsHeld = false): string {
  const why = `${WHY[stop]}, so nothing was bought.${stop === "unread" ? " Try again in a moment." : ""}${held(creditsHeld)}`;
  return sent ? `${AFTER[sent]}${why}` : why[0]!.toUpperCase() + why.slice(1);
}

/** Nothing of what it stopped was signed for or sent. */
export class SellerStoppedError extends Error {
  override name = "SellerStoppedError";
  constructor(
    readonly stop: Stop,
    sent?: AlreadySent,
    readonly creditsHeld?: CreditsHeld,
  ) {
    super(said(stop, sent, creditsHeld));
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
 * after; undefined for one of no signed listing. A chain that doesn't answer stops nothing.
 */
export function listingCheck(ctx: CheckContext, chainId: ChainId, trades: readonly SignedTrade[], coupons: readonly ListingCoupon[] = []): ListingCheck | undefined {
  if (trades.length === 0) return undefined;
  let sale: ReturnType<typeof saleOf> | undefined;
  return async (sent, creditsHeld) => {
    // Prepared by the first check, as `sellerCheck` does.
    sale ??= saleOf(ctx, trades, coupons);
    if (await signedSaleEnded(chainId, sale, ctx.reader)) throw refusedBeforeWallet(new SellerStoppedError("moved", sent, creditsHeld));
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
): ((sent?: AlreadySent) => Promise<void>) | undefined {
  if (trades.length === 0) return undefined;
  // Prepared by the first check, whose caller ends the purchase on a listing that can't be read.
  const prepare = () => ({ tokens: trades.flatMap((trade) => listedTokens(trade)), sale: saleOf(ctx, trades, coupons) });
  let prepared: ReturnType<typeof prepare> | undefined;
  return async (sent) => {
    const { tokens, sale } = (prepared ??= prepare());
    // Read at once: a listing that ended says so, whatever its seller's permission is.
    const permission = tokens.length > 0 ? readSellerPermission(chainId, tokens, ctx.reader, ctx.wait?.sleep ? { sleep: ctx.wait.sleep } : {}) : "on";
    const answer = (await signedSaleEnded(chainId, sale, ctx.reader)) ? "moved" : await permission;
    if (answer !== "on") throw refusedBeforeWallet(new SellerStoppedError(answer, sent));
  };
}
