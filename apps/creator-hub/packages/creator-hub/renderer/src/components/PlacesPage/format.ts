import { t } from '/@/modules/store/translation/utils';
import type { Place } from '/@/lib/places';

/** One count format for the list, the place page and Analytics. */
export { formatCount, formatExportDate } from '../PlacePage/Analytics/utils';

/** Where a place is: its world, or its Genesis City parcel and size. */
export function placeWhere(place: Place): string {
  if (place.world) return place.world;
  const coords = `${place.base.x},${place.base.y}`;
  return t('places.where.genesis', { coords, parcels: place.parcels.length });
}

export const roleLabel = (place: Pick<Place, 'role'>) => t(`places.role.${place.role}`);

const dayOf = (ms: number) =>
  new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** The seven days a weekly count covers, from its first day: "Dec 7 to Dec 13". */
export function formatWeek(start: number): string {
  return t('places.freshness.week', { from: dayOf(start), to: dayOf(start + 6 * 86_400_000) });
}
