import React, { useMemo, useState } from 'react';
import { useDrag } from 'react-dnd';
import { EditorNodeTypePrefab } from '@dcl/one-ui';

import type { Blueprint } from '../../lib/sdk/blueprints';
import { DropTypesEnum } from '../../lib/sdk/drag-drop';
import { AssetSearchField } from '../AssetSearchField';
import { Alert } from '../ui';
import { useBlueprints, useBlueprintTabs } from './context';

import styles from './Blueprints.module.css';

function BlueprintTile({ id, name }: Pick<Blueprint, 'id' | 'name'>) {
  const tabs = useBlueprintTabs();
  const picture = tabs?.pictures.get(id);
  const [, drag] = useDrag(
    () => ({ type: DropTypesEnum.Blueprint, item: { value: id, context: {} } }),
    [id],
  );
  return (
    <li className={styles.tile}>
      <button
        type="button"
        className={styles.picture}
        ref={drag}
        aria-label={tabs ? `Open the ${name} blueprint` : name}
        title={`Drag “${name}” into the scene${tabs ? ', or double-click to open it' : ''}`}
        data-test-id="blueprint-tile"
        onDoubleClick={() => tabs?.open(id)}
        onClick={event => {
          // From the keyboard or a screen reader, which have no double click.
          if (event.detail === 0) tabs?.open(id);
        }}
      >
        {picture ? (
          <img
            src={picture}
            alt=""
            draggable={false}
          />
        ) : (
          <EditorNodeTypePrefab aria-hidden />
        )}
      </button>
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
