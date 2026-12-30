import { DAY_7_RETENTION_BENCHMARK, SortBy } from '/shared/types/place-analytics';

import { getFormatLocale, t } from '/@/modules/store/translation/utils';

/** Shown wherever a Place has not collected a metric yet. */
export const NO_VALUE = '-';

const formatNumber = (value: number, options?: Intl.NumberFormatOptions) =>
  // Two decimals so 1,470 reads 1.47K; whole thousands still read 2K.
  new Intl.NumberFormat(getFormatLocale(), { maximumFractionDigits: 2, ...options }).format(value);

/** Large counts read as "2K", small ones stay exact. */
export function formatCount(value: number | null) {
  return value === null ? NO_VALUE : formatNumber(value, { notation: 'compact' });
}

/** Concurrent users are fractional averages, so they keep their decimals. */
export function formatDecimal(value: number | null) {
  return value === null ? NO_VALUE : formatNumber(value);
}

// formatRevenue: awaiting a revenue metric. `formatDecimal` covers the same shape.

export function formatPercentage(value: number | null) {
  return value === null ? NO_VALUE : `${formatNumber(value)}%`;
}

/**
 * Minutes are derived from a seconds metric, so the raw value carries full float
 * precision — "4.022482166666666 min" without rounding it here.
 */
export function formatMinutes(value: number | null) {
  return value === null ? NO_VALUE : t('analytics.list.minutes', { value: formatDecimal(value) });
}

const formatDate = (date: Date) =>
  new Intl.DateTimeFormat(getFormatLocale(), {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);

const formatTime = (date: Date) =>
  new Intl.DateTimeFormat(getFormatLocale(), { hour: 'numeric', minute: '2-digit' }).format(date);

/** Renders as "12/07/2026 • 5:26 PM" in English. */
export function formatDateTime(value: number | null) {
  if (value === null) return NO_VALUE;
  const date = new Date(value);
  return `${formatDate(date)} • ${formatTime(date)}`;
}

/** The export stamp, as a plain date — the time of day it ran is not meaningful. */
export function formatExportDate(exportedAt: string) {
  const date = new Date(exportedAt);
  return Number.isNaN(date.getTime()) ? NO_VALUE : formatDate(date);
}

/**
 * Which way a change points. Every metric that uses this — playtime so far —
 * is one where more is better, so "up" is styled as positive.
 */
export function getDeltaDirection(value: number | null): 'up' | 'down' | 'flat' {
  if (value === null || value === 0) return 'flat';
  return value > 0 ? 'up' : 'down';
}

/** Day 3 or Day 7 retention: at or above the benchmark reads as positive, below it is called out in the brand colour. */
export function getRetentionColor(value: number | null) {
  if (value === null) return undefined;
  return value >= DAY_7_RETENTION_BENCHMARK ? 'success.main' : 'primary.main';
}

export type SortedColumn = {
  column: 'place' | 'total_visits';
  direction: 'ascending' | 'descending';
};

const SORTED_COLUMNS: Record<SortBy, SortedColumn> = {
  [SortBy.NAME_ASC]: { column: 'place', direction: 'ascending' },
  [SortBy.NAME_DESC]: { column: 'place', direction: 'descending' },
  [SortBy.MOST_VISITS]: { column: 'total_visits', direction: 'descending' },
};

/** The list column the bar's sort orders by, which its header marks. */
export function getSortedColumn(sortBy: SortBy): SortedColumn {
  return SORTED_COLUMNS[sortBy];
}
