import type { CreatorFundPlace } from '/shared/types/creator-fund';

import type { LocationMetrics } from '/@/lib/metricsApi';

type Located = Pick<CreatorFundPlace, 'world' | 'world_name' | 'base_position'>;

export type PlaceRef = Located & Pick<CreatorFundPlace, 'title' | 'image'>;

export const formatUsdc = (amount: number, locale: string) =>
  new Intl.NumberFormat(
    locale,
    Number.isInteger(amount)
      ? { maximumFractionDigits: 0 }
      : { minimumFractionDigits: 2, maximumFractionDigits: 2 },
  ).format(amount);

export const formatCount = (value: number, locale: string) =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);

export const formatRatio = (value: number, locale: string) =>
  new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value);

export const formatDate = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));

export const formatTime = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(new Date(iso));

export const placeLocation = (place: Located, scenesInWorld = 0) => {
  if (!place.world || !place.world_name) return place.base_position;
  return scenesInWorld > 1 ? `${place.world_name} - ${place.base_position}` : place.world_name;
};

export const placeTitle = (place: Located & Pick<CreatorFundPlace, 'title'>) =>
  place.title ?? placeLocation(place);

export const jumpInLocation = (place: Located) => {
  const [x, y] = place.base_position.split(',').map(Number);
  return { world: place.world ? (place.world_name ?? undefined) : undefined, x, y };
};

export const metricValue = (location: LocationMetrics | undefined, name: string) =>
  location?.metrics[name]?.find(row => row.series === 'all' || row.series === null)?.value ?? null;

/**
 * A place's total playtime over the last 30 days, in seconds, AFK time included; `null` when either input is absent.
 * The API exports no total, but `avg_playtime_seconds_30d` averages over the same visits as `unique_visits_30d`, so
 * their product is the sum.
 */
export const totalPlaytimeSeconds30d = (location: LocationMetrics | undefined) => {
  const average = metricValue(location, 'avg_playtime_seconds_30d');
  const visits = metricValue(location, 'unique_visits_30d');
  return average === null || visits === null ? null : average * visits;
};
