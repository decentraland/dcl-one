import { DAY_7_RETENTION_BENCHMARK } from '/shared/types/place-analytics';

import { t } from '/@/modules/store/translation/utils';

export const NO_VALUE = '-';

const compactNumber = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  // Two decimals so 1,470 reads 1.47K; whole thousands still read 2K.
  maximumFractionDigits: 2,
});

const decimalNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function formatCount(value: number | null) {
  return value === null ? NO_VALUE : compactNumber.format(value);
}

export function formatDecimal(value: number | null) {
  return value === null ? NO_VALUE : decimalNumber.format(value);
}

export function formatPercentage(value: number | null) {
  return value === null ? NO_VALUE : `${decimalNumber.format(value)}%`;
}

/**
 * Minutes come from a seconds metric, so the raw value keeps full float precision; no rounding here.
 */
export function formatMinutes(value: number | null) {
  return value === null ? NO_VALUE : t('analytics.list.minutes', { value: formatDecimal(value) });
}

const dateFormat = new Intl.DateTimeFormat('en-US', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

const timeFormat = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
});

export function formatDateTime(value: number | null) {
  if (value === null) return NO_VALUE;
  const date = new Date(value);
  return `${dateFormat.format(date)} • ${timeFormat.format(date)}`;
}

export function formatExportDate(exportedAt: string) {
  const date = new Date(exportedAt);
  return Number.isNaN(date.getTime()) ? NO_VALUE : dateFormat.format(date);
}

export function getDeltaDirection(value: number | null): 'up' | 'down' | 'flat' {
  if (value === null || value === 0) return 'flat';
  return value > 0 ? 'up' : 'down';
}

export function getRetentionColor(value: number | null) {
  if (value === null) return undefined;
  return value >= DAY_7_RETENTION_BENCHMARK ? 'success.main' : 'primary.main';
}
