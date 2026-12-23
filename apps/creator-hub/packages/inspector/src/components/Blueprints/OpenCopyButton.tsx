import React from 'react';
import type { Entity } from '@dcl/ecs';

import { withSdk } from '../../hoc/withSdk';
import { useHasComponent } from '../../hooks/sdk/useHasComponent';
import { findCopy } from '../../lib/sdk/blueprints';
import { cx } from '../../lib/utils/cx';
import { useBlueprints } from './context';
import { VscGoToFile as OpenIcon } from 'react-icons/vsc';

import styles from './Blueprints.module.css';

/** Opens the blueprint of the copy that this row of the tree is about. */
export const OpenCopyButton = withSdk<{ entity: Entity }>(({ sdk, entity }) => {
  const blueprints = useBlueprints();
  const isCopy = useHasComponent(entity, sdk.components.BlueprintInstance);
  if (!isCopy || !blueprints?.tabs) return null;

  const copy = findCopy(sdk.engine, entity);
  const blueprint = copy?.top === entity && blueprints.state.blueprints.get(copy.link.blueprint);
  if (!blueprint) return null;
  return (
    <button
      type="button"
      className={cx('action-button', styles.openRow)}
      aria-label={`Open the ${blueprint.name} blueprint`}
      title="Open the blueprint (double-click)"
      onClick={event => {
        // The row would select the copy.
        event.stopPropagation();
        blueprints.tabs?.open(blueprint.id, entity);
      }}
    >
      <OpenIcon aria-hidden />
    </button>
  );
});
