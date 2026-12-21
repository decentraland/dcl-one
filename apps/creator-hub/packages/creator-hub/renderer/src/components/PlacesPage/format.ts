import { t } from '/@/modules/store/translation/utils';
import type { CreatorFundPlace, PlaceReason } from '/shared/types/creator-fund';
import type { Place } from '/@/lib/places';
import type { PlaceNeed } from '/@/modules/store/places';

const numbers = new Intl.NumberFormat('en-US');

export const formatCount = (value: number | null | undefined) =>
  value === null || value === undefined ? '–' : numbers.format(value);

/** Where a place is: its world and which of its scenes, or its Genesis City parcel and size. */
export function placeWhere(place: Place): string {
  const coords = `${place.base.x},${place.base.y}`;
  if (place.world) {
    return place.sceneCount > 1
      ? t('places.where.world_scene', {
          world: place.world,
          index: place.sceneIndex,
          count: place.sceneCount,
        })
      : place.world;
  }
  return t('places.where.genesis', { coords, parcels: place.parcels.length });
}

export const roleLabel = (place: Pick<Place, 'role'>) => t(`places.role.${place.role}`);

const KNOWN_REASONS: PlaceReason[] = [
  'content_policy',
  'excluded',
  'not_owner',
  'creator_not_eligible',
  'terms_outdated',
];

/** The Creator Fund status of a place, and its reason when it is not in the program. */
export function fundLabel(fund: CreatorFundPlace | null): { status: string; reason?: string } {
  if (!fund) return { status: t('places.fund.unknown') };
  const reason = fund.reasons[0];
  return {
    status: t(`places.fund.status.${fund.status}`),
    reason: reason
      ? KNOWN_REASONS.includes(reason as PlaceReason)
        ? t(`places.fund.reason.${reason as PlaceReason}`)
        : reason
      : fund.payout
        ? t('places.fund.paid', { amount: fund.payout.amount_usdc })
        : undefined,
  };
}

export const needLabel = (need: PlaceNeed) => t(`places.needs.${need}`);

export function trendLabel(trend: number | null): string {
  if (trend === null) return '';
  if (trend === 0) return t('places.trend.flat');
  return trend > 0 ? `▲ ${trend}%` : `▼ ${Math.abs(trend)}%`;
}

export { formatExportDate } from '../PlacePage/Analytics/utils';
