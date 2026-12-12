// from: shop@94584a5c:app/src/lib/api.ts (usdWeiToCents).
// The terms a purchase settles at, held to the ones the buyer confirmed. One rule, read in two places: the checkout's
// settlement (`resolveLine`, which holds a live trade or store price to the reviewed offer before anything is asked of
// the wallet) and the check of the call a wallet is asked to sign for that purchase (`@shop/market/lib/purchaseIntent`).

import { centsFromUsdWeiCeil, discountedCents, discountedMana, usdCents, type ManaWei } from "../../model/money";
import type { OfferCoupon } from "../../model/purchase";
import type { Quote } from "../../model/settlement";
import { ASSET_TYPE } from "./trade";

/** The only coupon the Shop settles: a rate discount, in parts per million of the price. */
export const RATE_DISCOUNT = 1;

/** Upstream `usdWeiToCents`: a USD-pegged amount (1e18 = $1) in cents, rounded UP; 0 when unparseable. */
export function usdWeiToCents(amount?: string | null): number {
  if (!amount) return 0;
  try {
    return centsFromUsdWeiCeil(BigInt(amount)) ?? 0;
  } catch {
    return 0;
  }
}

/** A listing's price as its trade states it: the asset type and amount of what the trade receives. */
export type ListingPrice = { assetType: number; amount: string };

/**
 * The MANA a MANA-priced (ERC-20) listing's sale moves, after its coupon's discount, as the contract computes it
 * (`amount - floor(amount * ppm / 1e6)`). Null for a USD-pegged listing, whose MANA is only fixed when the marketplace
 * reads its feed at settlement, and for a price it cannot read.
 */
export function listingManaPrice(price: ListingPrice | undefined, discountPpm?: number): ManaWei | null {
  if (!price || !price.amount || price.assetType !== ASSET_TYPE.ERC20) return null;
  const wei = BigInt(price.amount) as ManaWei;
  return discountPpm === undefined ? wei : discountedMana(wei, discountPpm);
}

/**
 * Whether a listing's price is the one `quote` priced. A USD-pegged listing's MANA is only fixed at settlement, so on the
 * MANA rail its USD price is held to the offer's Credits quote instead (`usdQuote`, that very USD price), whenever the
 * offer has one: paid either way, it settles at the price the buyer reviewed. With none, nothing holds its price but the
 * trade itself: only the trade the line names (`named`, known by its id) can be its price. Whoever can't tell which trade
 * it holds passes `named: false`.
 */
export function listingPriceMatches(price: ListingPrice | undefined, discountPpm: number | undefined, quote: Quote, usdQuote: Quote | null, named: boolean): boolean {
  if (!price || !price.amount) return false;
  if (price.assetType === ASSET_TYPE.USD_PEGGED_MANA) {
    const usd = quote.method === "credits" ? quote : usdQuote;
    if (usd?.method !== "credits") return quote.method !== "credits" && named;
    const list = usdWeiToCents(price.amount);
    const expected = discountPpm === undefined ? usdCents(list) : discountedCents(usdCents(list), discountPpm);
    return expected === usd.quoted;
  }
  if (quote.method === "credits") return true;
  if (price.assetType !== ASSET_TYPE.ERC20) return true;
  return listingManaPrice(price, discountPpm) === quote.amount;
}

/** A coupon carries the economics the offer was priced with: its contract and its discount. */
export function couponTermsMatch(coupon: { couponAddress: string; discountPpm: number }, priced: OfferCoupon | null | undefined): boolean {
  return !!priced && coupon.couponAddress.toLowerCase() === priced.couponAddress.toLowerCase() && coupon.discountPpm === priced.discountPpm;
}

/** A mint paid in MANA settles at the MANA quote; paid with Credits, at what the store asks (the credit bounds it). */
export function storePriceMatches(priceWei: bigint, quote: Quote): boolean {
  return quote.method !== "mana" || priceWei === quote.amount;
}
