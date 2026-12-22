import { ArrowDropDownIcon, ArrowDropUpIcon, FiberManualRecordIcon } from '/@/atoms/icons-material';

import type { Place, PlaceRole } from '/@/lib/places';
import { t } from '/@/modules/store/translation/utils';

import { RoleTag, type RoleTagVariant } from '../ManagePage/RoleTag';
import { formatCount, roleLabel } from './format';
import styles from './parts.module.css';

/** The roles shown as a tag; the others read as text. */
const TAG: Partial<Record<PlaceRole, RoleTagVariant>> = {
  collaborator: 'collaborator',
  tenant: 'tenant',
};

/** The account's role: a World collaborator or a tenant as a tag, any other role in words. */
export function PlaceRoleValue({ place }: { place: Pick<Place, 'role'> }) {
  const tag = TAG[place.role];
  return tag ? <RoleTag variant={tag} /> : <span>{roleLabel(place)}</span>;
}

/** The week-on-week change: an arrow and the percentage, named in words for screen readers. */
export function Trend({ trend }: { trend: number | null }) {
  if (trend === null) return null;
  if (trend === 0) return <span className={styles.trend}>{t('places.trend.flat')}</span>;
  const up = trend > 0;
  const value = Math.abs(trend);
  return (
    <span
      className={styles.trend}
      data-direction={up ? 'up' : 'down'}
    >
      {up ? <ArrowDropUpIcon fontSize="small" /> : <ArrowDropDownIcon fontSize="small" />}
      <span aria-hidden>{value}%</span>
      <span className={styles.visuallyHidden}>
        {t(up ? 'places.trend.up' : 'places.trend.down', { value })}
      </span>
    </span>
  );
}

/** People in the place now, with a green dot while anyone is there. */
export function LiveCount({ live }: { live: number | null }) {
  if (live === null) return <span>{formatCount(live)}</span>;
  return (
    <span
      className={styles.live}
      data-active={live > 0 || undefined}
    >
      {live > 0 && <FiberManualRecordIcon className={styles.dot} />}
      {formatCount(live)}
    </span>
  );
}
