import { DAY_7_RETENTION_BENCHMARK } from '/shared/types/place-analytics';

/** Shown wherever a Place has not collected a metric yet. */
export const NO_VALUE = '-';

const compactNumber = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  // Two decimals so 1,470 reads 1.47K; whole thousands still read 2K.
  maximumFractionDigits: 2,
});

const decimalNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

/** Large counts read as "2K", small ones stay exact. */
export function formatCount(value: number | null | undefined) {
  return value === null || value === undefined ? NO_VALUE : compactNumber.format(value);
}

/** Concurrent users are fractional averages, so they keep their decimals. */
export function formatDecimal(value: number | null) {
  return value === null ? NO_VALUE : decimalNumber.format(value);
}

// formatRevenue: awaiting a revenue metric. `formatDecimal` covers the same shape.

export function formatPercentage(value: number | null) {
  return value === null ? NO_VALUE : `${decimalNumber.format(value)}%`;
}

const dateFormat = new Intl.DateTimeFormat('en-US', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

/** The export stamp, as a plain date — the time of day it ran is not meaningful. */
export function formatExportDate(exportedAt: string) {
  const date = new Date(exportedAt);
  return Number.isNaN(date.getTime()) ? NO_VALUE : dateFormat.format(date);
}

/** Day 3 or Day 7 retention: at or above the benchmark reads as positive, below it is called out in the brand colour. */
export function getRetentionColor(value: number | null) {
  if (value === null) return undefined;
  return value >= DAY_7_RETENTION_BENCHMARK ? 'success.main' : 'primary.main';
}
