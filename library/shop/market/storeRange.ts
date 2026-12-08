// from: shop@053885fd:app/src/lib/storeRange.ts
// The period the store dashboard reads (7, 30 or 90 days, this year, all time or a custom run of days), pinned to
// local day boundaries; the window it is compared against; and the buckets the sales chart draws it in.

import { usdOfSale, type RateBook } from "./manaUsd";
import { weiOf, type SaleRow } from "./sales";

const DAY_MS = 86_400_000;

export type RangeKey = "7d" | "30d" | "90d" | "year" | "all" | "custom";

export type StoreRange = { key: RangeKey; from?: number; to?: number };

export type ResolvedRange = { from: number | undefined; to: number; days: number | null };

export type CompareMode = "previous" | "year" | "none";

export const RANGE_KEYS: RangeKey[] = ["7d", "30d", "90d", "year", "all", "custom"];

const PRESET_DAYS: Partial<Record<RangeKey, number>> = { "7d": 7, "30d": 30, "90d": 90 };

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function endOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

export function resolveRange(range: StoreRange, now: number): ResolvedRange {
  const to = endOfDay(range.key === "custom" && range.to != null ? Math.min(range.to, now) : now);
  if (range.key === "all") return { from: undefined, to, days: null };
  let from: number;
  if (range.key === "custom" && range.from != null) from = startOfDay(Math.min(range.from, to));
  else if (range.key === "year") from = startOfDay(new Date(new Date(to).getFullYear(), 0, 1).getTime());
  else from = addDays(startOfDay(to), -((PRESET_DAYS[range.key] ?? 30) - 1));
  return { from, to, days: Math.max(1, Math.round((to + 1 - from) / DAY_MS)) };
}

export function comparisonRange(range: ResolvedRange, mode: CompareMode): { from: number; to: number } | null {
  if (range.from == null || mode === "none") return null;
  if (mode === "year") return { from: yearEarlier(range.from), to: yearEarlier(range.to) };
  const days = range.days ?? Math.max(1, Math.round((range.to + 1 - range.from) / DAY_MS));
  return { from: addDays(range.from, -days), to: range.from - 1 };
}

function addDays(ms: number, n: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

function yearEarlier(ms: number): number {
  const d = new Date(ms);
  if (d.getMonth() === 1 && d.getDate() === 29) d.setDate(28);
  d.setFullYear(d.getFullYear() - 1);
  return d.getTime();
}

export type BucketUnit = "day" | "week" | "month";

export function bucketUnit(from: number, to: number): BucketUnit {
  const days = (to - from) / DAY_MS;
  if (days <= 62) return "day";
  if (days <= 400) return "week";
  return "month";
}

export function bucketStarts(from: number, to: number, unit: BucketUnit): number[] {
  const starts: number[] = [];
  const cursor = new Date(startOfDay(from));
  if (unit === "month") cursor.setDate(1);
  while (cursor.getTime() <= to) {
    starts.push(cursor.getTime());
    if (unit === "day") cursor.setDate(cursor.getDate() + 1);
    else if (unit === "week") cursor.setDate(cursor.getDate() + 7);
    else cursor.setMonth(cursor.getMonth() + 1);
  }
  return starts;
}

export type SeriesPoint = { start: number; sales: number; earnedWei: bigint; earnedUsd: number; unpriced: number };

export function seriesOf(rows: SaleRow[], starts: number[], to: number, book?: RateBook): SeriesPoint[] {
  const points = starts.map((start) => ({ start, sales: 0, earnedWei: 0n, earnedUsd: 0, unpriced: 0 }));
  const first = starts[0];
  if (first === undefined) return points;
  for (const row of rows) {
    if (row.timestamp < first || row.timestamp > to) continue;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= row.timestamp) lo = mid;
      else hi = mid - 1;
    }
    const point = points[lo]!;
    point.sales += 1;
    point.earnedWei += weiOf(row.price);
    if (book) {
      const usd = usdOfSale(row, book);
      if (usd === null) point.unpriced += 1;
      else point.earnedUsd += usd;
    }
  }
  return points;
}
