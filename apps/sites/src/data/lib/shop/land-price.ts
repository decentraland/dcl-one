// What LAND sells for lately, to tell a seller a price that looks like a mistake: the middle price of the latest parcel
// sales. It says nothing of where a parcel is, so it finds a typing error, not every low price.
import { queryOptions, skipToken } from "@tanstack/react-query";

import { fetchSales } from "@shop/market/lib/api";
import { manaWei, mulMana, type ManaWei } from "@shop/model/money";
import { sitesShopClient as shopClient } from "../auth/shop-client";

/** How many of the latest parcel sales the middle price is taken from; fewer say too little. */
export const LAND_SALES_READ = 20;
/** How old a sale may be and still count as recent: 20 parcels in a row took up to 82 days to sell in 2026. */
export const RECENT_SALE_MS = 90 * 86_400_000;

/** What a parcel sold for, and when. */
export type LandSale = { manaWei: ManaWei; createdAt: number };

/** The middle price of `prices`, or null when they aren't as many as are asked for. */
export function middlePrice(prices: readonly bigint[]): ManaWei | null {
  if (prices.length < LAND_SALES_READ) return null;
  const sorted = [...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const half = sorted.length >> 1;
  return manaWei(sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2n);
}

/** The middle price of the `sales` still recent at `now`, or null when too few are. */
export function recentMiddlePrice(sales: readonly LandSale[], now: number): ManaWei | null {
  return middlePrice(sales.filter((sale) => sale.createdAt >= now - RECENT_SALE_MS).map((sale) => sale.manaWei));
}

/** `perParcel` for `parcels` when `price` is under half of that; null when it isn't. */
export function farBelow(price: bigint, perParcel: ManaWei, parcels: number): ManaWei | null {
  const usual = mulMana(perParcel, parcels);
  return usual !== null && price * 2n < usual ? usual : null;
}

/** `wei` as "around" says it: whole MANA, to two figures ("2,000", "19,000"). */
export function aroundMana(wei: ManaWei): string {
  return Number((Number(wei / 10n ** 15n) / 1000).toPrecision(2)).toLocaleString("en-US");
}

export const landPriceKeys = { recent: (land: string | null) => ["shop-land-price", land] as const };

/**
 * The latest sales of `land`, a network's LAND contract, with their dates: they can stop being recent while they are kept.
 * With no `land` it reads nothing.
 */
export const recentLandSalesQuery = (land: string | null) =>
  queryOptions({
    queryKey: landPriceKeys.recent(land),
    queryFn: land
      ? async ({ signal }): Promise<LandSale[]> => {
          const { items } = await fetchSales(shopClient(), { contractAddress: land, first: LAND_SALES_READ }, signal);
          return items.map(({ manaWei, createdAt }) => ({ manaWei, createdAt }));
        }
      : skipToken,
    staleTime: 5 * 60_000,
    // Only a warning rests on it: a read that fails leaves it out, and the sale goes on.
    retry: false,
  });
