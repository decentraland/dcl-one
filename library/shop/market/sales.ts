// from: shop@94584a5c:app/src/lib/sales.ts
// A seller's own sales history from /shop-api/v1/sales (rows) and /v1/sales/summary (the exact aggregate).
// Counts are one request (`first=1` reads `total`); sums need the rows, so a big store's earnings from rows
// are capped and say so (`truncated`). Every price is MANA wei, whatever the listing was priced in: the
// trade settled in MANA and that is what the seller was paid.

import type { Sale } from "@catalyst-api/market/Sale";
import type { SalesSummary } from "@catalyst-api/market/SalesSummary";
import { readPages, type PagesOptions } from "../api/pages";
import { type ShopClient } from "../api/shop";

export type { SalesSummary };

export type SaleRow = {
  id: string;
  itemId: string | null;
  contractAddress: string;
  buyer: string;
  seller: string;
  /** MANA wei. */
  price: string;
  /** Milliseconds. */
  timestamp: number;
  type: "mint" | "order" | "bid";
  network: string;
  tokenId: string | null;
};

function toRow(s: Sale): SaleRow {
  const type = s.type === "mint" || s.type === "bid" ? s.type : "order";
  return { id: s.id, itemId: s.itemId, contractAddress: s.contractAddress, buyer: s.buyer, seller: s.seller, price: s.price, timestamp: s.timestamp, type, network: s.network, tokenId: s.tokenId };
}

/** Which network's MANA a sale or a collection is paid in, by the name the feeds give it; Polygon without one. */
export const saleNetwork = (network: string | undefined): "ethereum" | "polygon" => (network?.toLowerCase() === "ethereum" ? "ethereum" : "polygon");

/** Upstream `weiOf`: a wei figure as a bigint, or zero for a malformed row (never throws in a render). */
export function weiOf(value: string | null | undefined): bigint {
  try {
    return BigInt(value || "0");
  } catch {
    return 0n;
  }
}

/** Upstream `fetchSalesSummary`. */
export async function fetchSalesSummary(filters: { seller: string; from?: number; to?: number }, c: ShopClient): Promise<SalesSummary> {
  const res = await c.market.salesSummary<{ data: SalesSummary }>({ seller: filters.seller.toLowerCase(), from: filters.from, to: filters.to });
  return res.data;
}

export type SalesFilters = {
  seller?: string;
  contractAddress?: string;
  itemId?: string;
  type?: SaleRow["type"];
  from?: number;
  to?: number;
  first?: number;
  skip?: number;
};

async function get(filters: SalesFilters, c: ShopClient, signal?: AbortSignal): Promise<{ data: SaleRow[]; total: number }> {
  const res = await c.market.sales({
    seller: filters.seller?.toLowerCase(),
    contractAddress: filters.contractAddress,
    itemId: filters.itemId,
    type: filters.type,
    from: filters.from,
    to: filters.to,
    first: filters.first ?? 100,
    skip: filters.skip || undefined,
    sortBy: "recently_sold",
  }, { signal });
  return { data: (res.data ?? []).map(toRow), total: res.total ?? 0 };
}

/** Upstream `countSales`: how many match, without fetching one. */
export async function countSales(filters: Omit<SalesFilters, "first" | "skip">, c: ShopClient): Promise<number> {
  return (await get({ ...filters, first: 1 }, c)).total;
}

/** Upstream `fetchSalesPage`: one page, for a table that pages. */
export async function fetchSalesPage(
  filters: Omit<SalesFilters, "first" | "skip">,
  page: { first: number; skip: number },
  c: ShopClient,
): Promise<{ rows: SaleRow[]; total: number }> {
  const { data, total } = await get({ ...filters, ...page }, c);
  return { rows: data, total };
}

/** Below the 5,000 the server's `total` stops at (`count_cap`, services/catalyst/shop/src/market/readers.rs): a read up to there couldn't tell it was cut. */
const SALES_CAP = 2000;

/** Upstream `fetchSellerSales`: every sale in the window up to `cap`, and whether that cut it short. */
export async function fetchSellerSales(
  filters: Omit<SalesFilters, "first" | "skip">,
  opts: { cap?: number } & PagesOptions,
  c: ShopClient,
): Promise<{ rows: SaleRow[]; total: number; truncated: boolean }> {
  return readPages((page) => get({ ...filters, ...page }, c, opts.signal), opts.cap ?? SALES_CAP, opts);
}
