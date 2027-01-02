import React, { useCallback, useMemo, useState } from 'react';
import type { Entity } from '@dcl/ecs';
import { EditorHexagons, EditorLink, EditorNodeTypePrefab, GeneralReset } from '@dcl/one-ui';

import { t } from '../../lib/i18n';
import { withSdk } from '../../hoc/withSdk';
import { useChange } from '../../hooks/sdk/useChange';
import { useSnackbar } from '../../hooks/useSnackbar';
import type { CopyStatus, Override } from '../../lib/sdk/levels';
import { countCopies, findCopy, getPart } from '../../lib/sdk/levels';
import { debounce } from '../../lib/utils/debounce';
import MoreOptionsMenu from '../EntityInspector/MoreOptionsMenu';
import { Alert } from '../ui';
import { useLevels } from './context';
import { getOverrideLabel } from './labels';
import { LevelPicture } from './LevelPicture';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useOverview } from './useOverview';

import styles from './CopyDetails.module.css';

const REFRESH_MS = 100;

const WARNINGS: Record<Exclude<CopyStatus, 'ok'>, string> = {
  outdated: t('This copy is behind its level.'),
  changed: t('Parts of this copy were added, deleted or moved in an editor without levels.'),
  missing: t('The level of this copy is not in the scene, so the copy no longer follows it.'),
};

/** Makes a level of the entity that is selected, when that is an ordinary group. */
function CreateButton() {
  const levels = useLevels();
  const selection = useCreateSelection();
  if (!levels || !selection) return null;
  return (
    <div className={styles.create}>
      <SmallButton
        tinted
        onClick={() => levels.startCreating(selection)}
      >
        <EditorNodeTypePrefab
          size={14}
          aria-hidden
        />
        {t('Create level')}
      </SmallButton>
    </div>
  );
}

/** Which level the entity is a copy of, or in a copy of, and what was changed on the copy. */
export const CopyDetails = withSdk<{ entity: Entity }>(({ sdk, entity }) => {
  const levels = useLevels();
  const session = levels?.session;
  const overview = useOverview();
  const { pushNotification } = useSnackbar();
  const [, setVersion] = useState(0);
  // The values change in place, so a new render is what reads them again.
  const refresh = useMemo(() => debounce(() => setVersion(value => value + 1), REFRESH_MS), []);
  useChange(refresh, [refresh]);

  const edit = useCallback(
    (action: () => Promise<unknown>) => () => void levels?.run(action),
    [levels],
  );

  if (!session || !levels.state.isLoaded) return null;
  const copy = findCopy(sdk.engine, entity);
  if (!copy) return sdk.engine.RootEntity === entity ? null : <CreateButton />;

  const { Name, LevelInstance } = sdk.components;
  const { top, link } = copy;
  const status = session.getStatus(copy);
  const isTop = top === entity;
  const topName = Name.getOrNull(top)?.value ?? '';
  // A copy inside this one is of a level of its own.
  const inner = isTop ? null : LevelInstance.getOrNull(entity);
  const id = inner?.level ?? link.level;
  const level = levels.state.levels.get(id);
  const count = countCopies(overview, id);
  const inScene = levels.tabs?.active == null;

  const part = getPart(link, entity);
  const entities = new Map(link.parts.map(item => [item.part, item.entity as Entity]));
  // The parts show their own changes, the copy all of them.
  const overrides = link.overrides.filter(item => isTop || item.part === part);
  const getLabel = (item: Override) => {
    const owner = entities.get(item.part);
    const name = owner === undefined ? undefined : Name.getOrNull(owner)?.value;
    const label = getOverrideLabel(item);
    return isTop && owner !== top && name ? `${name} › ${label}` : label;
  };

  const select = (target: Entity) => {
    sdk.operations.updateSelectedEntity(target);
    void sdk.operations.dispatch();
  };
  const apply = (item?: Override) =>
    edit(async () => {
      await (levels.tabs ?? session).applyToLevel(top, item);
      const all = countCopies(overview, link.level);
      const changed = session.getState().levels.get(link.level);
      const name = changed?.name;
      void pushNotification(
        'success',
        t('Every {name} has it now', { name }),
        t('{count, plural, one {# copy} other {# copies}} updated', { count: all }),
      );
      const picture = changed && (await levels.tabs?.takePicture(changed));
      if (picture) await levels.tabs?.setPicture(link.level, picture);
      const tops = overview.copies.get(link.level)?.map(item => item.top) ?? [];
      levels.tabs?.showChanged(tops);
    });

  const options = [
    ...(isTop
      ? []
      : [
          {
            label: t('Select {topName}', { topName }),
            leftIcon: <EditorNodeTypePrefab size={16} />,
            onClick: () => select(top),
          },
        ]),
    {
      label: t('Select all copies'),
      leftIcon: <EditorHexagons size={16} />,
      onClick: () => void levels.actions.selectAll(id),
    },
    ...(isTop
      ? [
          {
            label: t('Unlink from level'),
            leftIcon: <EditorLink size={16} />,
            onClick: () => void levels.actions.unlink(copy),
          },
        ]
      : []),
  ];

  return (
    <section
      className={styles.card}
      aria-label={t('Level')}
    >
      <div className={styles.head}>
        <LevelPicture
          id={id}
          className={styles.picture}
        />
        <div className={styles.about}>
          <strong
            className={styles.name}
            title={level?.name}
          >
            {level?.name ?? t('Missing level')}
          </strong>
          <span className={styles.role}>
            {isTop
              ? inScene
                ? t('Copy · {count} in this scene', { count })
                : t('Copy · {count} in this level', { count })
              : inner
                ? t('Inside {topName}', { topName })
                : t('Part of {topName}', { topName })}
          </span>
        </div>
      </div>
      <div className={styles.actions}>
        {level && levels.tabs && (
          <SmallButton
            tinted
            title={t('Edit the original, which changes every copy')}
            onClick={() => levels.tabs?.open(id, entity)}
          >
            {t('Open level')}
          </SmallButton>
        )}
        <MoreOptionsMenu options={options} />
      </div>
      {status !== 'ok' && (
        <div className={styles.warning}>
          <Alert severity="warning">
            {WARNINGS[status]}
            {isTop && status !== 'missing' && (
              <SmallButton
                className={styles.fix}
                onClick={edit(() => session.update(top))}
              >
                {status === 'changed' ? t('Repair') : t('Update')}
              </SmallButton>
            )}
          </Alert>
        </div>
      )}
      {level && status !== 'changed' && overrides.length > 0 && (
        <div className={styles.changes}>
          <div className={styles.changesHeader}>
            <h3 className={styles.changesTitle}>
              {t('{count, plural, one {# change} other {# changes}} on this copy only', {
                count: overrides.length,
              })}
            </h3>
            {isTop && overrides.length > 1 && (
              <MoreOptionsMenu
                options={[
                  { label: t('Apply all of them to all copies'), onClick: apply() },
                  { label: t('Reset all of them'), onClick: edit(() => session.reset(top)) },
                ]}
              />
            )}
          </div>
          <ul className={styles.list}>
            {overrides.map(item => {
              const label = getLabel(item);
              const owner = entities.get(item.part);
              return (
                <li key={JSON.stringify([item.part, item.component, item.path])}>
                  <button
                    type="button"
                    className={styles.change}
                    title={label}
                    disabled={owner === undefined || owner === entity}
                    onClick={() => owner !== undefined && select(owner)}
                  >
                    {label}
                  </button>
                  <button
                    type="button"
                    className={styles.link}
                    aria-label={t('Apply {label} to all copies', { label })}
                    title={t('Change the level, and with it every copy')}
                    onClick={apply(item)}
                  >
                    {t('Apply to all')}
                  </button>
                  <button
                    type="button"
                    className={styles.link}
                    aria-label={t('Reset {label}', { label })}
                    title={t('Go back to the level’s value')}
                    onClick={edit(() => session.reset(top, [item]))}
                  >
                    <GeneralReset
                      size={14}
                      aria-hidden
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
});
