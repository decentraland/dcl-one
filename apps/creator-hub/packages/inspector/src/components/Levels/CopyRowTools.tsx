import React from 'react';
import type { Entity } from '@dcl/ecs';
import { TbLogin2 } from 'react-icons/tb';

import { t } from '../../lib/i18n';
import { withSdk } from '../../hoc/withSdk';
import { findCopy } from '../../lib/sdk/levels';
import { cx } from '../../lib/utils/cx';
import { useLevels } from './context';

import { useCopyRow } from './useOverview';

import styles from './CopyRowTools.module.css';

/** What a row of the tree says about its copy, and the button that opens the level of it. */
export const CopyRowTools = withSdk<{ entity: Entity }>(({ sdk, entity }) => {
  const levels = useLevels();
  const row = useCopyRow(entity);
  if (!row) return null;
  const { isCopy, changes } = row;
  const id = isCopy ? findCopy(sdk.engine, entity)?.link.level : undefined;
  const level = id === undefined ? undefined : levels?.state.levels.get(id);
  const canOpen = !!level && !!levels?.tabs;
  if (!changes && !canOpen) return null;
  return (
    <span className={cx(styles.tools, { [styles.canOpen]: canOpen })}>
      {changes > 0 && (
        <span
          className={styles.changes}
          role="img"
          aria-label={t('{count, plural, one {# change} other {# changes}} on this copy only', {
            count: changes,
          })}
          title={t('{count, plural, one {# change} other {# changes}} on this copy only', {
            count: changes,
          })}
        >
          <span className={styles.dot} />
          {isCopy && changes}
        </span>
      )}
      {canOpen && (
        <button
          type="button"
          className={styles.open}
          aria-label={t('Open level')}
          title={t('Open level (Enter)')}
          onClick={event => {
            // The row would select the copy.
            event.stopPropagation();
            levels.tabs?.open(level.id, entity);
          }}
        >
          <TbLogin2
            size={12}
            aria-hidden
          />
        </button>
      )}
    </span>
  );
});
