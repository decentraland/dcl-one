import React, { useMemo, useState } from 'react';
import { useDrop } from 'react-dnd';
import type { Entity } from '@dcl/ecs';
import { GeneralAdd } from '@dcl/one-ui';

import { useSdk } from '../../hooks/sdk/useSdk';
import { useSnackbar } from '../../hooks/useSnackbar';
import { canRearrange, countCopies, findCreateProblem } from '../../lib/sdk/blueprints';
import { cx } from '../../lib/utils/cx';
import { AssetSearchField } from '../AssetSearchField';
import { Alert } from '../ui';
import { BlueprintCard } from './BlueprintCard';
import { BlueprintMenu } from './BlueprintMenu';
import { useBlueprints } from './context';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useSceneOverview } from './useOverview';

import styles from './Panel.module.css';

/** What a row of the entity tree carries while it is dragged. */
const TREE_DND_TYPE = 'tree';
type TreeItem = { items?: readonly Entity[] };

/** Makes a blueprint of the entities that are dropped on it, or of the selected ones on a click. */
function DropTile() {
  const sdk = useSdk();
  const blueprints = useBlueprints();
  const selection = useCreateSelection();
  const { pushNotification } = useSnackbar();
  const [{ isOver }, drop] = useDrop(
    () => ({
      accept: TREE_DND_TYPE,
      canDrop: ({ items = [] }: TreeItem) =>
        !!sdk &&
        !findCreateProblem(sdk.engine, items) &&
        items.every(entity => canRearrange(sdk.engine, entity)),
      drop: ({ items = [] }: TreeItem) => blueprints?.startCreating(items),
      collect: monitor => ({ isOver: monitor.isOver() && monitor.canDrop() }),
    }),
    [sdk, blueprints],
  );
  return (
    <li className={styles.dropItem}>
      <button
        type="button"
        ref={drop}
        className={cx(styles.drop, { [styles.over]: isOver })}
        onClick={() => {
          if (selection) return blueprints?.startCreating(selection);
          void pushNotification(
            'info',
            'Select entities in the scene first',
            'Then drop them here, or right-click them',
          );
        }}
      >
        <GeneralAdd
          size={20}
          aria-hidden
        />
        Drop entities here to create one
      </button>
    </li>
  );
}

/** The blueprints of the scene, to drag into it. */
export function BlueprintsTab() {
  const blueprints = useBlueprints();
  const overview = useSceneOverview();
  const selection = useCreateSelection();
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
    ...sorted
      .filter(({ id }) => state.skipped.has(id))
      .map(
        ({ name }) =>
          `“${name}” has copies that would get too many parts at once. Update them one by one.`,
      ),
  ];

  return (
    <div className={styles.browser}>
      <div className={cx('Assets-toolbar', styles.toolbar)}>
        <AssetSearchField
          value={search}
          placeholder="Search blueprints"
          onChange={setSearch}
        />
        <SmallButton
          disabled={!selection}
          title={selection ? undefined : 'Select the entities to make one of'}
          onClick={() => selection && blueprints?.startCreating(selection)}
        >
          <GeneralAdd
            size={12}
            aria-hidden
          />
          New from selection
        </SmallButton>
      </div>
      {problems.map(problem => (
        <Alert
          key={problem}
          severity="warning"
        >
          {problem}
        </Alert>
      ))}
      {sorted.length > 0 && visible.length === 0 ? (
        <p className={styles.empty}>No blueprints match your search.</p>
      ) : (
        <ul
          className={styles.cards}
          onClick={event => {
            if (event.target === event.currentTarget) blueprints?.setCard({ selected: null });
          }}
        >
          {visible.map(({ id, name }) => {
            const count = countCopies(overview, id);
            return (
              <BlueprintCard
                key={id}
                id={id}
                name={name}
                usage={count ? `${count} in scene` : 'Not placed yet'}
              />
            );
          })}
          {!term && <DropTile />}
          {sorted.length === 0 && (
            <li className={styles.intro}>
              Group a gate, an enemy or a whole level once and place it many times. Edit the
              original, and every copy follows.
            </li>
          )}
        </ul>
      )}
      <BlueprintMenu />
    </div>
  );
}
