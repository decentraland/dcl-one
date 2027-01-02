import { Tooltip } from '@dcl/one-ui';

import type { PublishStatus } from '/shared/types/publish-status';

import { cx } from '/@/lib/cx';
import { AuthServerProvider } from '/@/lib/auth';
import { getCurrentLocale, t } from '/@/modules/store/translation/utils';
import { LIGHT_REGULAR_TOOLTIP } from '/@/themes/tooltip';

import styles from './component.module.css';

function getDetails({ kind, place, publishedAt, isLive, title, deployer }: PublishStatus) {
  const account = AuthServerProvider.getAccount()?.toLowerCase();
  const isOwn = !!deployer && deployer.toLowerCase() === account;
  return t(`scene_list.badges.${kind}.details`, {
    place,
    date: getCurrentLocale().formatDate(publishedAt, { dateStyle: 'medium' }),
    live: String(!!isLive),
    title: title || t('scene_list.badges.untitled'),
    by: isOwn ? 'you' : deployer ? 'address' : 'unknown',
    address: deployer && `${deployer.slice(0, 6)}…${deployer.slice(-4)}`,
  });
}

/** How a scene compares with what is live of it, on its card. */
export function PublishBadge({ status }: { status: PublishStatus }) {
  return (
    <Tooltip
      {...LIGHT_REGULAR_TOOLTIP}
      label={getDetails(status)}
      side="top"
      maxWidth={280}
      keepInViewport
      portal
    >
      <span
        className={cx(styles.badge, styles[status.kind])}
        data-testid="publish-badge"
        tabIndex={0}
      >
        {t(`scene_list.badges.${status.kind}.label`)}
      </span>
    </Tooltip>
  );
}
