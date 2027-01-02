import type { ReactNode } from 'react';
import EmptyAnalytics from '/assets/images/analytics-empty.svg';
import EmptyLands from '/assets/images/empty-lands.svg';
import EmptySignedOut from '/assets/images/empty-signed-out.svg';
import EmptyWorlds from '/assets/images/empty-worlds.svg';

import { t } from '/@/modules/store/translation/utils';

import { DialogButton } from '../../DialogButton';
import { ExternalLink } from '../../ExternalLink';
import { InfoTip } from '../InfoTip';

import styles from './EmptyState.module.css';

export type EmptyStateIcon = 'account' | 'world' | 'land' | 'analytics';

type EmptyStateAction = {
  label: string;
  variant: 'primary' | 'secondary' | 'tertiary';
  onClick: () => void;
  testId?: string;
};

type EmptyStateInfo = { label: string; text: string; readMoreUrl: string };

const EMPTY_STATE_ICONS = {
  account: EmptySignedOut,
  world: EmptyWorlds,
  land: EmptyLands,
  analytics: EmptyAnalytics,
};

const TONE_BY_VARIANT = {
  primary: 'primary',
  secondary: 'secondary',
  tertiary: 'outline',
} as const;

type Props = {
  icon?: EmptyStateIcon;
  title: string;
  info?: EmptyStateInfo;
  description?: ReactNode;
  action?: EmptyStateAction;
  /** `page` for a view that stands in for the whole page, such as the signed-out ones. */
  size?: 'section' | 'page';
};

/** A page's empty, signed-out and error views (Figma empty-view). */
export function EmptyState({ icon, title, info, description, action, size = 'section' }: Props) {
  return (
    <section
      className={styles.root}
      data-size={size}
    >
      {icon && (
        <img
          className={styles.illustration}
          src={EMPTY_STATE_ICONS[icon]}
          alt=""
        />
      )}
      <div className={styles.titleRow}>
        <h2 className={styles.title}>{title}</h2>
        {info && (
          <InfoTip label={info.label}>
            {info.text}{' '}
            <ExternalLink
              className={styles.readMore}
              href={info.readMoreUrl}
            >
              {t('manage.read_more')}
            </ExternalLink>
          </InfoTip>
        )}
      </div>
      {description && <p className={styles.body}>{description}</p>}
      {action && (
        <DialogButton
          type="button"
          size={size === 'page' ? 'dialog' : 'lg'}
          tone={TONE_BY_VARIANT[action.variant]}
          data-testid={action.testId}
          onClick={action.onClick}
        >
          {action.label}
        </DialogButton>
      )}
    </section>
  );
}
