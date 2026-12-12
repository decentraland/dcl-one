// from: shop@94584a5c:app/src/lib/api.ts (usdWeiToCents).
// The terms a purchase settles at, held to the ones the buyer confirmed. One rule, read in two places: the checkout's
// settlement (`resolveLine`, which holds a live trade or store price to the reviewed offer before anything is asked of
// the wallet) and the check of the call a wallet is asked to sign for that purchase (`@shop/market/lib/purchaseIntent`).

import { centsFromUsdWeiCeil, discountedCents, discountedMana, usdCents, type ManaWei, type UsdCents } from "../../model/money";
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
 * The USD price a USD-pegged listing is held to: the Credits quote it is paid at, else the offer's Credits quote
 * (`usdQuote`), else the MANA quote's own USD price (`usdCents`). The node computes all three by one function, from the
 * trade's signed USD amount. Null when the offer carries none (a node from before `usdCents`).
 */
function usdReference(quote: Quote, usdQuote: Quote | null): UsdCents | null {
  if (quote.method === "credits") return quote.quoted;
  if (usdQuote?.method === "credits") return usdQuote.quoted;
  return quote.usdCents ?? null;
}

/**
 * Whether a listing's price is the one `quote` priced. A USD-pegged listing's MANA is only fixed at settlement, so its
 * signed USD price is held to the USD price the buyer reviewed (`usdReference`): paid either way, it settles at it. With
 * no USD price on the offer (an older node), nothing holds its price but the trade itself: only the trade the line names
 * (`named`, known by its id) can be its price. A wallet's signer, which can't tell which trade it holds, passes
 * `named: false`, so it signs no USD-pegged listing it has no USD price for.
 */
export function listingPriceMatches(price: ListingPrice | undefined, discountPpm: number | undefined, quote: Quote, usdQuote: Quote | null, named: boolean): boolean {
  if (!price || !price.amount) return false;
  if (price.assetType === ASSET_TYPE.USD_PEGGED_MANA) {
    const reference = usdReference(quote, usdQuote);
    if (reference === null) return quote.method !== "credits" && named;
    const list = usdWeiToCents(price.amount);
    const expected = discountPpm === undefined ? usdCents(list) : discountedCents(usdCents(list), discountPpm);
    return expected === reference;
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
