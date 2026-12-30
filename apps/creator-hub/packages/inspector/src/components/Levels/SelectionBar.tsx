import React from 'react';
import type { Entity } from '@dcl/ecs';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { withSdk } from '../../hoc/withSdk';
import { useEntitiesWith } from '../../hooks/sdk/useEntitiesWith';
import { getSelectedCopy } from '../../lib/sdk/levels';
import { useAppSelector } from '../../redux/hooks';
import { getSceneRunIntent } from '../../redux/ui';
import { useLevels } from './context';

import { OpenHint } from './OpenHint';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useOverview } from './useOverview';

import styles from './SelectionBar.module.css';

/** What the selected entity is and what can be done with it as a level, over the viewport. */
export const SelectionBar = withSdk(({ sdk }) => {
  const levels = useLevels();
  useEntitiesWith(({ Selection }) => Selection);
  const selection = useCreateSelection();
  const overview = useOverview();
  const isRunning = useAppSelector(getSceneRunIntent);
  if (!levels?.state.isLoaded || isRunning) return null;

  const { tabs, actions } = levels;
  const { Name, Nodes } = sdk.components;
  const getName = (entity: Entity) => Name.getOrNull(entity)?.value ?? '';
  const isGroup = (entity: Entity) =>
    !!Nodes.getOrNull(sdk.engine.RootEntity)?.value.find(node => node.entity === entity)?.children
      .length;

  const copy = getSelectedCopy(sdk);
  const level = copy && levels.state.levels.get(copy.link.level);
  const others = level ? (overview.copies.get(level.id)?.length ?? 0) : 0;
  const canCreate = !copy && !!selection && (selection.length > 1 || isGroup(selection[0]));

  return (
    <>
      <div className={styles.place}>
        {copy && level ? (
          <div
            key={copy.top}
            className={styles.bar}
            role="toolbar"
            aria-label={t('Selected copy')}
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
                title={t('Open {name}', { name: level.name })}
                onClick={() => tabs.open(level.id, copy.top)}
              >
                {t('Open')} <kbd aria-hidden>↵</kbd>
              </SmallButton>
            )}
            {others > 1 && (
              <SmallButton onClick={() => void actions.selectAll(level.id)}>
                {t('Select all {others}', { others })}
              </SmallButton>
            )}
          </div>
        ) : canCreate ? (
          <div
            key={selection.join()}
            className={styles.bar}
            role="toolbar"
            aria-label={t('Selected entities')}
          >
            <strong className={styles.name}>
              <span className={styles.ellipsis}>
                {selection.length > 1
                  ? t('{count, plural, one {# entity} other {# entities}}', {
                      count: selection.length,
                    })
                  : getName(selection[0])}
              </span>
            </strong>
            <SmallButton
              tinted
              onClick={() => levels.startCreating(selection)}
            >
              {t('Create level')}
            </SmallButton>
          </div>
        ) : null}
      </div>
      {tabs && overview.copies.size > 0 && <OpenHint />}
    </>
  );
});
