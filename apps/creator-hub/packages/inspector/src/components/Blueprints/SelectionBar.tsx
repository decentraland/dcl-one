import React from 'react';
import type { Entity } from '@dcl/ecs';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { withSdk } from '../../hoc/withSdk';
import { useEntitiesWith } from '../../hooks/sdk/useEntitiesWith';
import { getSelectedCopy } from '../../lib/sdk/blueprints';
import { useAppSelector } from '../../redux/hooks';
import { getSceneRunIntent } from '../../redux/ui';
import { useBlueprints } from './context';
import { countOf } from './labels';
import { OpenHint } from './OpenHint';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useOverview } from './useOverview';

import styles from './SelectionBar.module.css';

/** What the selected entity is and what can be done with it as a blueprint, over the viewport. */
export const SelectionBar = withSdk(({ sdk }) => {
  const blueprints = useBlueprints();
  useEntitiesWith(({ Selection }) => Selection);
  const selection = useCreateSelection();
  const overview = useOverview();
  const isRunning = useAppSelector(getSceneRunIntent);
  if (!blueprints?.state.isLoaded || isRunning) return null;

  const { tabs, actions } = blueprints;
  const { Name, Nodes } = sdk.components;
  const getName = (entity: Entity) => Name.getOrNull(entity)?.value ?? '';
  const isGroup = (entity: Entity) =>
    !!Nodes.getOrNull(sdk.engine.RootEntity)?.value.find(node => node.entity === entity)?.children
      .length;

  const copy = getSelectedCopy(sdk);
  const blueprint = copy && blueprints.state.blueprints.get(copy.link.blueprint);
  const others = blueprint ? (overview.copies.get(blueprint.id)?.length ?? 0) : 0;
  const canCreate = !copy && !!selection && (selection.length > 1 || isGroup(selection[0]));

  return (
    <>
      <div className={styles.place}>
        {copy && blueprint ? (
          <div
            key={copy.top}
            className={styles.bar}
            role="toolbar"
            aria-label="Selected copy"
          >
            <strong className={styles.name}>
              <EditorNodeTypePrefab
                size={16}
                className={styles.mark}
                aria-hidden
              />
              <span className={styles.ellipsis}>{getName(copy.top)}</span>
            </strong>
            {tabs && (
              <SmallButton
                tinted
                title={`Open ${blueprint.name}`}
                onClick={() => tabs.open(blueprint.id, copy.top)}
              >
                Open <kbd aria-hidden>↵</kbd>
              </SmallButton>
            )}
            {others > 1 && (
              <SmallButton onClick={() => void actions.selectAll(blueprint.id)}>
                Select all {others}
              </SmallButton>
            )}
          </div>
        ) : canCreate ? (
          <div
            key={selection.join()}
            className={styles.bar}
            role="toolbar"
            aria-label="Selected entities"
          >
            <strong className={styles.name}>
              <span className={styles.ellipsis}>
                {selection.length > 1
                  ? countOf(selection.length, 'entity', 'entities')
                  : getName(selection[0])}
              </span>
            </strong>
            <SmallButton
              tinted
              onClick={() => blueprints.startCreating(selection)}
            >
              Create blueprint
            </SmallButton>
          </div>
        ) : null}
      </div>
      {tabs && overview.copies.size > 0 && <OpenHint />}
    </>
  );
});
