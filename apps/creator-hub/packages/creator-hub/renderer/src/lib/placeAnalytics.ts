import type { ManagedProject } from '/shared/types/manage';
import type { Land } from '/@/lib/land';

import FALLBACK_THUMBNAIL from '/assets/images/scene-thumbnail-fallback.png';

import type { AnalyticsPlace } from './analyticsLocations';
import { collectAnalyticsPlaces } from './analyticsLocations';
import type { LocationMetrics } from './metricsApi';
import { fetchMetrics } from './metricsApi';

export type AnalyticsSnapshot = {
  exportedAt: string;
  places: AnalyticsPlace[];
  metricsByPlaceId: Record<string, LocationMetrics>;
};

export async function fetchAnalytics(
  projects: ManagedProject[],
  lands: Land[],
): Promise<AnalyticsSnapshot> {
  const places = await collectAnalyticsPlaces(projects, lands, FALLBACK_THUMBNAIL);

  if (places.length === 0) {
    // No scenes to ask about. Sending an empty list is a 400, and the page has an
    // empty state for exactly this.
    return { exportedAt: '', places: [], metricsByPlaceId: {} };
  }

  const batch = await fetchMetrics(places.map(place => place.location));

  return {
    exportedAt: batch.exported_at,
    places,
    metricsByPlaceId: Object.fromEntries(
      places.map((place, index) => [place.placeId, batch.locations[index]]),
    ),
  };
}
