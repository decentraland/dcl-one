import { ArrowDropDownIcon, ArrowDropUpIcon, FiberManualRecordIcon } from '/@/atoms/icons-material';

import { RoleType } from '/@/lib/land';
import type { Place, PlaceRole } from '/@/lib/places';
import { WorldRoleType } from '/@/lib/worlds';
import { t } from '/@/modules/store/translation/utils';
import type { CreatorFundPlace } from '/shared/types/creator-fund';

import { StatusChip } from '../EarnPage/joined/parts';
import { getRoleTag, RoleTag } from '../ManagePage/RoleTag';
import { formatCount, fundLabel, roleLabel } from './format';
import styles from './parts.module.css';

const MANAGE_ROLE: Record<PlaceRole, WorldRoleType | RoleType> = {
  owner: WorldRoleType.OWNER,
  collaborator: WorldRoleType.COLLABORATOR,
  land_manager: RoleType.MANAGER,
};

/** The account's role as the Manage cards tag it; an owner, which they leave untagged, reads "Owner". */
export function PlaceRoleValue({ place }: { place: Pick<Place, 'role'> }) {
  const tag = getRoleTag(MANAGE_ROLE[place.role]);
  return tag ? <RoleTag variant={tag} /> : <span>{roleLabel(place)}</span>;
}

/** The Creator Fund status as the Earn page's chip; "eligible" and an unknown status stay text. */
export function FundStatus({ fund }: { fund: CreatorFundPlace | null }) {
  if (fund?.status === 'in_program' || fund?.status === 'replaced') {
    return <StatusChip status={fund.status} />;
  }
  if (fund?.status === 'not_eligible') {
    return (
      <StatusChip
        status="not_eligible"
        reasons={fund.reasons}
      />
    );
  }
  return <span>{fundLabel(fund).status}</span>;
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
