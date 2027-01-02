import React, { useId } from 'react';
import { TbChevronDown } from 'react-icons/tb';

import styles from './Overlay.module.css';

import { t } from '../../../lib/i18n';

/** The accessible name of a tool's "More settings" row: it says when a closed one hides a change. */
export const moreSettingsName = (changedOutOfSight: boolean) =>
  changedOutOfSight ? t('More settings, some changed') : t('More settings');

/** Which tools' further settings are open, kept while the inspector runs. */
export const openSections = new Set<string>();

/**
 * A tool's further settings, under its card: one row opens and closes them in place. The row
 * carries a dot while it is closed and one of the settings differs from a new terrain's.
 */
export const MoreSection: React.FC<{
  open: boolean;
  changed: boolean;
  onToggle(): void;
  children: React.ReactNode;
}> = ({ open, changed, onToggle, children }) => {
  const id = useId();
  return (
    <div className={styles.moreSection}>
      <button
        type="button"
        className={styles.moreRow}
        aria-expanded={open}
        aria-controls={id}
        aria-label={moreSettingsName(changed && !open)}
        onClick={onToggle}
        onKeyDown={e => {
          // An editor hotkey on the page cancels Space before a button sees it, so the row
          // answers Space itself and keeps the key from that hotkey.
          if (e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onToggle();
        }}
      >
        <span>{t('More settings')}</span>
        {changed && !open && (
          <span
            className={styles.changedDot}
            aria-hidden="true"
          />
        )}
        <TbChevronDown
          className={styles.moreChevron}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div
          id={id}
          className={styles.moreBody}
          role="group"
          aria-label={t('More settings')}
        >
          {children}
        </div>
      )}
    </div>
  );
};
