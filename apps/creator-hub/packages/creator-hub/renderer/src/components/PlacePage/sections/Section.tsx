import type { ReactNode } from 'react';
import Button from '/@/atoms/Button';
import Text from '/@/atoms/Text';

import { t } from '/@/modules/store/translation/utils';

import type { SceneDataState } from '../useSceneData';
import styles from './sections.module.css';

/** One Place page section: heading, what it does, and its content. */
export function Section({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className={styles.section}
      aria-labelledby="place-section-title"
    >
      <header className={styles.header}>
        <div>
          <Text
            variant="h5"
            as="h2"
            id="place-section-title"
          >
            {title}
          </Text>
          {description && (
            <Text
              variant="body2"
              tone="secondary"
              className={styles.description}
            >
              {description}
            </Text>
          )}
        </div>
        {actions && <div className={styles.actions}>{actions}</div>}
      </header>
      {children}
    </section>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className={styles.card}>
      {title && (
        <Text
          variant="subtitle2"
          as="h3"
          className={styles.cardTitle}
        >
          {title}
        </Text>
      )}
      {children}
    </div>
  );
}

export function Notice({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warning' | 'error';
  children: ReactNode;
}) {
  return (
    <div
      className={styles.notice}
      data-tone={tone}
      role={tone === 'error' ? 'alert' : 'note'}
    >
      {children}
    </div>
  );
}

/**
 * What a section shows while its data is not there: a loading line, why the server refused, that
 * this network has no such service, or the failure with a retry.
 */
export function DataState<T>({
  state,
  onRetry,
  children,
}: {
  state: SceneDataState<T>;
  onRetry: () => void;
  children: (data: T) => ReactNode;
}) {
  switch (state.status) {
    case 'loading':
      return (
        <Text
          variant="body2"
          tone="secondary"
          role="status"
        >
          {t('place.loading')}
        </Text>
      );
    case 'refused':
      return <Notice tone="warning">{t('place.refused', { reason: state.reason })}</Notice>;
    case 'unavailable':
      return <Notice>{t('place.unavailable')}</Notice>;
    case 'failed':
      return (
        <Notice tone="error">
          {t('place.failed', { reason: state.reason })}{' '}
          <Button
            variant="text"
            size="sm"
            onClick={onRetry}
          >
            {t('place.retry')}
          </Button>
        </Notice>
      );
    default:
      return <>{children(state.data)}</>;
  }
}

export const shortAddress = (address: string) =>
  address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
