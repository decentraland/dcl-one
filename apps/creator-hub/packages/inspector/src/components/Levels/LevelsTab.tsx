import React, { useEffect, useMemo, useState } from 'react';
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
import { useLevels, useMyLevels } from './context';
import { LevelCard } from './LevelCard';
import { LevelMenu } from './LevelMenu';
import { MyLevelMenus } from './MyLevelMenu';
import { MySection } from './MySection';
import { Section } from './Section';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useSceneOverview } from './useOverview';

import styles from './Panel.module.css';

/** What a row of the entity tree carries while it is dragged. */
const TREE_DND_TYPE = 'tree';
type TreeItem = { items?: readonly Entity[] };

/**
 * Makes a level of the entities that are dropped on it, or of the selected ones on a click.
 * `isSmall`: as high as the toolbar.
 */
function DropTile({ isSmall }: { isSmall?: boolean }) {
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
    <button
      type="button"
      ref={drop}
      className={cx(styles.drop, { [styles.over]: isOver, [styles.small]: isSmall })}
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
        size={isSmall ? 12 : 20}
        aria-hidden
      />
      {t('Drop entities here to create one')}
    </button>
  );
}

/** The levels of the scene and the ones that all scenes share, to drag into the scene. */
export function LevelsTab() {
  const levels = useLevels();
  const overview = useSceneOverview();
  const selection = useCreateSelection();
  const [search, setSearch] = useState('');
  const state = levels?.state;
  const mine = useMyLevels();
  const setIsShown = mine?.setIsShown;

  useEffect(() => {
    setIsShown?.(true);
    return () => setIsShown?.(false);
  }, [setIsShown]);

  const sorted = useMemo(
    () => [...(state?.levels.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [state?.levels],
  );
  const term = search.trim().toLowerCase();
  const isMatch = ({ name }: { name: string }) => name.toLowerCase().includes(term);
  const visible = sorted.filter(isMatch);
  const shared = mine ? [...mine.levels.values(), ...mine.failed, ...mine.broken] : [];
  const hasMatch = visible.length > 0 || shared.some(isMatch);
  // The panel is low at first, and an empty section would leave no room for what there is.
  const hasOnlyShared = sorted.length === 0 && shared.length > 0;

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

  const cards = (
    <ul
      className={styles.cards}
      aria-label={t('This scene')}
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
      {!term && (
        <li className={styles.dropItem}>
          <DropTile />
        </li>
      )}
      {sorted.length === 0 && !term && (
        <li className={styles.intro}>
          {t(
            'Group a gate, an enemy or a whole room once and place it many times. Edit the original, and every copy follows.',
          )}
        </li>
      )}
    </ul>
  );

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
        {hasOnlyShared && <DropTile isSmall />}
      </div>
      {problems.map(problem => (
        <Alert
          key={problem}
          severity="warning"
        >
          {problem}
        </Alert>
      ))}
      {term && !hasMatch ? (
        <p className={styles.empty}>{t('No levels match your search.')}</p>
      ) : (
        <div
          className={styles.sections}
          onClick={event => {
            if (!(event.target as Element).closest('li, button')) {
              levels?.setCard({ selected: null });
            }
          }}
        >
          {levels && mine ? (
            <>
              {!hasOnlyShared && (
                <Section
                  title={t('This scene')}
                  count={visible.length}
                  isFolded={levels.card.isSceneFolded}
                  onFold={isSceneFolded => levels.setCard({ isSceneFolded })}
                >
                  {cards}
                </Section>
              )}
              <MySection term={term} />
            </>
          ) : (
            cards
          )}
        </div>
      )}
      <LevelMenu />
      <MyLevelMenus />
    </div>
  );
}
