// from: shop@94584a5c:app/src/lib/activity.ts
// One chronological feed of what the account did: credit purchases (per-checkout orders), MANA
// purchases (the buyer side of the chain, which the credits feed never sees), secondary sales, and
// credit-pack top-ups. A resale settles in MANA and the seller received MANA, so a sale shows its exact
// MANA amount and never a credit figure (SHOP.md: no credit price on a resale); the unified Shop does not
// route resale proceeds to credits, so no payout row changes that.

import type { CreditOrder, PurchaseRecord } from "../credits/credits";
import { groupPurchases, type PurchaseOrder } from "../credits/purchases";

export type ActivityFilter = "all" | "purchases" | "sales";

/** A completed sale as marketplace-server lists it (`GET /shop-api/v1/sales`). MANA wei, epoch ms. */
export type SaleRecord = {
  id: string;
  buyer: string;
  seller: string;
  contractAddress: string;
  tokenId: string | null;
  itemId: string | null;
  manaWei: string;
  createdAt: number;
  txHash: string;
  category: string;
  chainId: number | null;
};

/** A sale, normalised for the feed: the exact MANA the seller received. */
export type ActivitySale = {
  id: string;
  contractAddress: string;
  tokenId: string | null;
  itemId: string | null;
  counterparty: string;
  manaWei: string;
  createdAt: number;
  txHash: string;
  chainId: number | null;
};

export type ActivityEntry =
  | { kind: "purchase"; id: string; createdAt: number; order: PurchaseOrder }
  | { kind: "sale"; id: string; createdAt: number; sale: ActivitySale }
  | { kind: "credit"; id: string; createdAt: number; order: CreditOrder }
  | { kind: "mana-purchase"; id: string; createdAt: number; sale: SaleRecord };

export function toActivitySale(sale: SaleRecord): ActivitySale {
  return {
    id: sale.id,
    contractAddress: sale.contractAddress,
    tokenId: sale.tokenId,
    itemId: sale.itemId,
    counterparty: sale.buyer,
    manaWei: sale.manaWei,
    createdAt: sale.createdAt,
    txHash: sale.txHash,
    chainId: sale.chainId,
  };
}

/**
 * PENDING and SETTLED intents always show. EXPIRED shows only when a transaction carrying it reached
 * the chain (`submittedTxHash`): a purchase the buyer attempted and got nothing from. An EXPIRED intent
 * nobody submitted is an opened-and-closed buy modal, noise.
 */
function isWorthShowing(purchase: PurchaseRecord): boolean {
  return purchase.status !== "EXPIRED" || !!purchase.submittedTxHash;
}

/** The rows of the pages read, in the order they came; one that moved onto the next page meanwhile counts once. */
function distinct<T extends { id: string }>(rows: T[]): T[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

export function buildActivityFeed(input: {
  purchases: PurchaseRecord[];
  sales: SaleRecord[];
  creditOrders?: CreditOrder[];
  manaPurchases?: SaleRecord[];
}): ActivityEntry[] {
  const purchaseEntries: ActivityEntry[] = groupPurchases(distinct(input.purchases).filter(isWorthShowing)).map((order) => ({
    kind: "purchase",
    id: `purchase:${order.id}`,
    createdAt: order.createdAt,
    order,
  }));
  const saleEntries: ActivityEntry[] = distinct(input.sales).map((s) => {
    const sale = toActivitySale(s);
    return { kind: "sale", id: `sale:${sale.id}`, createdAt: sale.createdAt, sale };
  });
  const creditEntries: ActivityEntry[] = distinct(input.creditOrders ?? [])
    .filter((o) => o.status !== "failed" && o.status !== "abandoned")
    .map((order) => ({ kind: "credit", id: `credit:${order.id}`, createdAt: order.createdAt, order }));
  const creditsTxs = new Set(input.purchases.flatMap((p) => (p.txHash ? [p.txHash.toLowerCase()] : [])));
  const manaEntries: ActivityEntry[] = distinct(input.manaPurchases ?? [])
    .filter((s) => !creditsTxs.has(s.txHash.toLowerCase()))
    .map((sale) => ({ kind: "mana-purchase", id: `mana-purchase:${sale.id}`, createdAt: sale.createdAt, sale }));
  // Rows of one moment: by kind, then as their list has them, so a later page's rows follow the earlier ones'.
  return [...purchaseEntries, ...saleEntries, ...creditEntries, ...manaEntries].sort(
    (a, b) => b.createdAt - a.createdAt || (a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1),
  );
}

/**
 * The feed as far as it is complete. `readTo` holds, for each list that has more pages, the date of the last row read:
 * the next page may put a row above anything of another list that comes after it, so that waits for the page. Purchases are
 * read by line: the order read last may have more lines there, so it waits too.
 */
export function completeFeed(feed: ActivityEntry[], readTo: Partial<Record<ActivityEntry["kind"], number>>): ActivityEntry[] {
  const { purchase: lastLine } = readTo;
  const open = new Set(lastLine === undefined ? [] : feed.filter((entry) => entry.kind === "purchase" && entry.order.lines.some((line) => line.createdAt <= lastLine)));
  const lists = (Object.entries(readTo) as [ActivityEntry["kind"], number][]).map(
    ([kind, last]) => [kind, kind === "purchase" ? Math.max(last, ...[...open].map((order) => order.createdAt)) : last] as const,
  );
  return feed.filter(
    (entry) => !open.has(entry) && lists.every(([kind, last]) => entry.kind === kind || entry.createdAt > last || (entry.createdAt === last && entry.kind < kind)),
  );
}

export function filterActivity(entries: ActivityEntry[], filter: ActivityFilter): ActivityEntry[] {
  if (filter === "all") return entries;
  if (filter === "sales") return entries.filter((e) => e.kind === "sale");
  return entries.filter((e) => e.kind === "purchase" || e.kind === "credit" || e.kind === "mana-purchase");
}
