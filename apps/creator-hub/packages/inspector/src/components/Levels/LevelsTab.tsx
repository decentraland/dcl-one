import React, { useMemo, useState } from 'react';
import { useDrop } from 'react-dnd';
import type { Entity } from '@dcl/ecs';
import { GeneralAdd } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { useSdk } from '../../hooks/sdk/useSdk';
import { useSnackbar } from '../../hooks/useSnackbar';
import { canRearrange, countCopies, findCreateProblem } from '../../lib/sdk/levels';
import { cx } from '../../lib/utils/cx';
import { AssetSearchField } from '../AssetSearchField';
import { Alert } from '../ui';
import { useLevels } from './context';
import { LevelCard } from './LevelCard';
import { LevelMenu } from './LevelMenu';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useSceneOverview } from './useOverview';

import styles from './Panel.module.css';

/** What a row of the entity tree carries while it is dragged. */
const TREE_DND_TYPE = 'tree';
type TreeItem = { items?: readonly Entity[] };

/** Makes a level of the entities that are dropped on it, or of the selected ones on a click. */
function DropTile() {
  const sdk = useSdk();
  const levels = useLevels();
  const selection = useCreateSelection();
  const { pushNotification } = useSnackbar();
  const [{ isOver }, drop] = useDrop(
    () => ({
      accept: TREE_DND_TYPE,
      canDrop: ({ items = [] }: TreeItem) =>
        !!sdk &&
        !findCreateProblem(sdk.engine, items) &&
        items.every(entity => canRearrange(sdk.engine, entity)),
      drop: ({ items = [] }: TreeItem) => levels?.startCreating(items),
      collect: monitor => ({ isOver: monitor.isOver() && monitor.canDrop() }),
    }),
    [sdk, levels],
  );
  return (
    <li className={styles.dropItem}>
      <button
        type="button"
        ref={drop}
        className={cx(styles.drop, { [styles.over]: isOver })}
        onClick={() => {
          if (selection) return levels?.startCreating(selection);
          void pushNotification(
            'info',
            t('Select entities in the scene first'),
            t('Then drop them here, or right-click them'),
          );
        }}
      >
        <GeneralAdd
          size={20}
          aria-hidden
        />
        {t('Drop entities here to create one')}
      </button>
    </li>
  );
}

/** The levels of the scene, to drag into it. */
export function LevelsTab() {
  const levels = useLevels();
  const overview = useSceneOverview();
  const selection = useCreateSelection();
  const [search, setSearch] = useState('');
  const state = levels?.state;

  const sorted = useMemo(
    () => [...(state?.levels.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [state?.levels],
  );
  const term = search.trim().toLowerCase();
  const visible = sorted.filter(({ name }) => name.toLowerCase().includes(term));

  if (!state?.isLoaded) return null;

  const problems = [
    ...state.problems.map(({ path, message }) =>
      t('{path} can’t be used: {message}.', { path, message: t(message) }),
    ),
    ...sorted
      .filter(({ id }) => state.loops.has(id))
      .map(({ name }) => t('“{name}” contains itself, so its copies don’t follow it.', { name })),
    ...sorted
      .filter(({ id }) => state.skipped.has(id))
      .map(({ name }) =>
        t('“{name}” has copies that would get too many parts at once. Update them one by one.', {
          name,
        }),
      ),
  ];

  return (
    <div className={styles.browser}>
      <div className={cx('Assets-toolbar', styles.toolbar)}>
        <AssetSearchField
          value={search}
          placeholder={t('Search levels')}
          onChange={setSearch}
        />
        <SmallButton
          disabled={!selection}
          title={selection ? undefined : t('Select the entities to make one of')}
          onClick={() => selection && levels?.startCreating(selection)}
        >
          <GeneralAdd
            size={12}
            aria-hidden
          />
          {t('New from selection')}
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
        <p className={styles.empty}>{t('No levels match your search.')}</p>
      ) : (
        <ul
          className={styles.cards}
          onClick={event => {
            if (event.target === event.currentTarget) levels?.setCard({ selected: null });
          }}
        >
          {visible.map(({ id, name }) => {
            const count = countCopies(overview, id);
            return (
              <LevelCard
                key={id}
                id={id}
                name={name}
                usage={count ? t('{count} in scene', { count }) : t('Not placed yet')}
              />
            );
          })}
          {!term && <DropTile />}
          {sorted.length === 0 && (
            <li className={styles.intro}>
              {t(
                'Group a gate, an enemy or a whole room once and place it many times. Edit the original, and every copy follows.',
              )}
            </li>
          )}
        </ul>
      )}
      <LevelMenu />
    </div>
  );
}
