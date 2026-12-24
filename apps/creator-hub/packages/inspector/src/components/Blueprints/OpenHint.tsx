import React from 'react';

import { withSdk } from '../../hoc/withSdk';
import { useEntitiesWith } from '../../hooks/sdk/useEntitiesWith';
import { getSelectedCopy } from '../../lib/sdk/blueprints';
import { useAppSelector } from '../../redux/hooks';
import { getSceneRunIntent } from '../../redux/ui';
import { useBlueprints } from './context';

import styles from './DocumentBar.module.css';

/** Says how to open the copy that is selected, over the viewport. */
export const OpenHint = withSdk(({ sdk }) => {
  const blueprints = useBlueprints();
  useEntitiesWith(({ Selection }) => Selection);
  const isRunning = useAppSelector(getSceneRunIntent);
  if (!blueprints?.tabs || isRunning) return null;
  const copy = getSelectedCopy(sdk);
  const blueprint = copy && blueprints.state.blueprints.get(copy.link.blueprint);
  if (!blueprint) return null;
  return (
    <div className={styles.hint}>
      Double-click or press <kbd>Enter</kbd> to open {blueprint.name}
    </div>
  );
});
