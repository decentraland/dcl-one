import React, { useCallback, useMemo, useState } from 'react';
import type { Entity } from '@dcl/ecs';
import { EditorHexagons, EditorLink, EditorNodeTypePrefab, GeneralReset } from '@dcl/one-ui';

import { withSdk } from '../../hoc/withSdk';
import { useChange } from '../../hooks/sdk/useChange';
import { useSnackbar } from '../../hooks/useSnackbar';
import type { CopyStatus, Override } from '../../lib/sdk/blueprints';
import { countCopies, findCopy, getPart } from '../../lib/sdk/blueprints';
import { debounce } from '../../lib/utils/debounce';
import MoreOptionsMenu from '../EntityInspector/MoreOptionsMenu';
import { Alert } from '../ui';
import { BlueprintPicture } from './BlueprintPicture';
import { useBlueprints } from './context';
import { countCopiesLabel, countOf, getOverrideLabel } from './labels';
import { SmallButton } from './SmallButton';
import { useCreateSelection } from './useCreateSelection';
import { useOverview } from './useOverview';

import styles from './CopyDetails.module.css';

const REFRESH_MS = 100;

const WARNINGS: Record<Exclude<CopyStatus, 'ok'>, string> = {
  outdated: 'This copy is behind its blueprint.',
  changed: 'Parts of this copy were added, deleted or moved in an editor without blueprints.',
  missing: 'The blueprint of this copy is not in the scene, so the copy no longer follows it.',
};

/** Makes a blueprint of the entity that is selected, when that is an ordinary group. */
function CreateButton() {
  const blueprints = useBlueprints();
  const selection = useCreateSelection();
  if (!blueprints || !selection) return null;
  return (
    <div className={styles.create}>
      <SmallButton
        tinted
        onClick={() => blueprints.startCreating(selection)}
      >
        <EditorNodeTypePrefab
          size={14}
          aria-hidden
        />
        Create blueprint
      </SmallButton>
    </div>
  );
}

/** What blueprint the entity is a copy of, or in a copy of, and what was changed on the copy. */
export const CopyDetails = withSdk<{ entity: Entity }>(({ sdk, entity }) => {
  const blueprints = useBlueprints();
  const session = blueprints?.session;
  const overview = useOverview();
  const { pushNotification } = useSnackbar();
  const [, setVersion] = useState(0);
  // The values change in place, so a new render is what reads them again.
  const refresh = useMemo(() => debounce(() => setVersion(value => value + 1), REFRESH_MS), []);
  useChange(refresh, [refresh]);

  const edit = useCallback(
    (action: () => Promise<unknown>) => () => void blueprints?.run(action),
    [blueprints],
  );

  if (!session || !blueprints.state.isLoaded) return null;
  const copy = findCopy(sdk.engine, entity);
  if (!copy) return sdk.engine.RootEntity === entity ? null : <CreateButton />;

  const { Name, BlueprintInstance } = sdk.components;
  const { top, link } = copy;
  const status = session.getStatus(copy);
  const isTop = top === entity;
  const topName = Name.getOrNull(top)?.value ?? '';
  // A copy inside this one is of a blueprint of its own.
  const inner = isTop ? null : BlueprintInstance.getOrNull(entity);
  const id = inner?.blueprint ?? link.blueprint;
  const blueprint = blueprints.state.blueprints.get(id);
  const count = countCopies(overview, id);
  const place = blueprints.tabs?.active == null ? 'in this scene' : 'in this blueprint';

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
      await (blueprints.tabs ?? session).applyToBlueprint(top, item);
      const all = countCopies(overview, link.blueprint);
      const changed = session.getState().blueprints.get(link.blueprint);
      const name = changed?.name;
      void pushNotification(
        'success',
        `Every ${name} has it now`,
        `${countCopiesLabel(all)} updated`,
      );
      const picture = changed && (await blueprints.tabs?.takePicture(changed));
      if (picture) await blueprints.tabs?.setPicture(link.blueprint, picture);
      const tops = overview.copies.get(link.blueprint)?.map(item => item.top) ?? [];
      blueprints.tabs?.showChanged(tops);
    });

  const options = [
    ...(isTop
      ? []
      : [
          {
            label: `Select ${topName}`,
            leftIcon: <EditorNodeTypePrefab size={16} />,
            onClick: () => select(top),
          },
        ]),
    {
      label: 'Select all copies',
      leftIcon: <EditorHexagons size={16} />,
      onClick: () => void blueprints.actions.selectAll(id),
    },
    ...(isTop
      ? [
          {
            label: 'Unlink from blueprint',
            leftIcon: <EditorLink size={16} />,
            onClick: () => void blueprints.actions.unlink(copy),
          },
        ]
      : []),
  ];

  return (
    <section
      className={styles.card}
      aria-label="Blueprint"
    >
      <div className={styles.head}>
        <BlueprintPicture
          id={id}
          className={styles.picture}
        />
        <div className={styles.about}>
          <strong
            className={styles.name}
            title={blueprint?.name}
          >
            {blueprint?.name ?? 'Missing blueprint'}
          </strong>
          <span className={styles.role}>
            {isTop
              ? `Copy · ${count} ${place}`
              : inner
                ? `Inside ${topName}`
                : `Part of ${topName}`}
          </span>
        </div>
      </div>
      <div className={styles.actions}>
        {blueprint && blueprints.tabs && (
          <SmallButton
            tinted
            title="Edit the original, which changes every copy"
            onClick={() => blueprints.tabs?.open(id, entity)}
          >
            Open blueprint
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
                {status === 'changed' ? 'Repair' : 'Update'}
              </SmallButton>
            )}
          </Alert>
        </div>
      )}
      {blueprint && status !== 'changed' && overrides.length > 0 && (
        <div className={styles.changes}>
          <div className={styles.changesHeader}>
            <h3 className={styles.changesTitle}>
              {countOf(overrides.length, 'change')} on this copy only
            </h3>
            {isTop && overrides.length > 1 && (
              <MoreOptionsMenu
                options={[
                  { label: 'Apply all of them to all copies', onClick: apply() },
                  { label: 'Reset all of them', onClick: edit(() => session.reset(top)) },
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
                    aria-label={`Apply ${label} to all copies`}
                    title="Change the blueprint, and with it every copy"
                    onClick={apply(item)}
                  >
                    Apply to all
                  </button>
                  <button
                    type="button"
                    className={styles.link}
                    aria-label={`Reset ${label}`}
                    title="Go back to the blueprint’s value"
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
