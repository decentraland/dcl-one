import React, { useMemo, useState } from 'react';
import { useDrag } from 'react-dnd';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import type { Blueprint } from '../../lib/sdk/blueprints';
import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { AssetSearchField } from '../AssetSearchField';
import { Alert } from '../ui';
import { useBlueprints } from './context';
import { SdkNotice } from './SdkNotice';

import styles from './Blueprints.module.css';

function BlueprintTile({ id, name }: Pick<Blueprint, 'id' | 'name'>) {
  const [, drag] = useDrag(
    () => ({ type: DropTypesEnum.Blueprint, item: { value: id, context: {} } }),
    [id],
  );
  return (
    <li className={styles.tile}>
      <div
        className={styles.picture}
        ref={drag}
        title={`Drag “${name}” into the scene`}
        data-test-id="blueprint-tile"
      >
        <EditorNodeTypePrefab aria-hidden />
      </div>
      <span className={styles.name}>{name}</span>
    </li>
  );
}

/** The blueprints of the scene, to drag into it. */
export function BlueprintsTab() {
  const blueprints = useBlueprints();
  const [search, setSearch] = useState('');
  const state = blueprints?.state;

  const sorted = useMemo(
    () => [...(state?.blueprints.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [state?.blueprints],
  );
  const term = search.trim().toLowerCase();
  const visible = sorted.filter(({ name }) => name.toLowerCase().includes(term));

  if (blueprints?.isSdkTooOld) return <SdkNotice />;
  if (!state?.isLoaded) return null;

  const problems = [
    ...state.problems.map(({ path, message }) => `${path} can’t be used: ${message}.`),
    ...sorted
      .filter(({ id }) => state.loops.has(id))
      .map(({ name }) => `“${name}” contains itself, so its copies don’t follow it.`),
  ];

  return (
    <div className={styles.browser}>
      {sorted.length > 0 && (
        <div className="Assets-toolbar">
          <AssetSearchField
            value={search}
            placeholder="Search blueprints"
            onChange={setSearch}
          />
        </div>
      )}
      {problems.map(problem => (
        <Alert
          key={problem}
          severity="warning"
        >
          {problem}
        </Alert>
      ))}
      {sorted.length === 0 ? (
        <p className={styles.empty}>
          Select one or more entities, then choose <strong>Create Blueprint</strong> from the
          right-click menu.
        </p>
      ) : visible.length === 0 ? (
        <p className={styles.empty}>No blueprints match your search.</p>
      ) : (
        <ul className={styles.tiles}>
          {visible.map(({ id, name }) => (
            <BlueprintTile
              key={id}
              id={id}
              name={name}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
