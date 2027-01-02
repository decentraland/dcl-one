import React from 'react';

import type { Changes } from './changes';
import { t } from '../../lib/i18n';
import { useLevels } from './context';
import { getOverrideLabel } from './labels';

import styles from './ResetField.module.css';

/** Gives a field of a copy the level's value back. */
export function ResetField({ changes }: { changes: Changes }) {
  const levels = useLevels();
  const label = changes.overrides.map(getOverrideLabel).join(', ');
  return (
    <button
      type="button"
      className={styles.reset}
      aria-label={t('Reset {label}', { label })}
      title={t('Changed on this copy only. Go back to the level’s value')}
      onClick={() =>
        void levels?.run(async () => levels.session?.reset(changes.top, changes.overrides))
      }
    >
      {t('Reset')}
    </button>
  );
}
