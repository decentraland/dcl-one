import React from 'react';
import type { Entity } from '@dcl/ecs';
import { TbLogin2 } from 'react-icons/tb';

import { withSdk } from '../../hoc/withSdk';
import { findCopy } from '../../lib/sdk/blueprints';
import { cx } from '../../lib/utils/cx';
import { useBlueprints } from './context';
import { countOf } from './labels';
import { useCopyRow } from './useOverview';

import styles from './CopyRowTools.module.css';

/** What a row of the tree says about its copy, and the button that opens the blueprint of it. */
export const CopyRowTools = withSdk<{ entity: Entity }>(({ sdk, entity }) => {
  const blueprints = useBlueprints();
  const row = useCopyRow(entity);
  if (!row) return null;
  const { isCopy, changes } = row;
  const id = isCopy ? findCopy(sdk.engine, entity)?.link.blueprint : undefined;
  const blueprint = id === undefined ? undefined : blueprints?.state.blueprints.get(id);
  const canOpen = !!blueprint && !!blueprints?.tabs;
  if (!changes && !canOpen) return null;
  return (
    <span className={cx(styles.tools, { [styles.canOpen]: canOpen })}>
      {changes > 0 && (
        <span
          className={styles.changes}
          role="img"
          aria-label={`${countOf(changes, 'change')} on this copy only`}
          title={`${countOf(changes, 'change')} on this copy only`}
        >
          <span className={styles.dot} />
          {isCopy && changes}
        </span>
      )}
      {canOpen && (
        <button
          type="button"
          className={styles.open}
          aria-label="Open blueprint"
          title="Open blueprint (Enter)"
          onClick={event => {
            // The row would select the copy.
            event.stopPropagation();
            blueprints.tabs?.open(blueprint.id, entity);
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
