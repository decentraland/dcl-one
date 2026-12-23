import React, { useCallback, useMemo, useState } from 'react';
import type { Entity } from '@dcl/ecs';
import { EditorNodeTypePrefab, GeneralReset } from '@dcl/one-ui';

import { withSdk } from '../../hoc/withSdk';
import { useChange } from '../../hooks/sdk/useChange';
import type { CopyStatus } from '../../lib/sdk/blueprints';
import { findCopy, getPart } from '../../lib/sdk/blueprints';
import { debounce } from '../../lib/utils/debounce';
import { Button } from '../Button';
import MoreOptionsMenu from '../EntityInspector/MoreOptionsMenu';
import { Alert } from '../ui';
import { useBlueprints } from './context';
import { getOverrideLabel } from './labels';

import styles from './Blueprints.module.css';

const REFRESH_MS = 100;

const WARNINGS: Record<Exclude<CopyStatus, 'ok'>, string> = {
  outdated: 'This copy is behind its blueprint.',
  changed: 'Parts of this copy were added, deleted or moved in an editor without blueprints.',
  missing: 'The blueprint of this copy is not in the scene, so the copy no longer follows it.',
};

/** What blueprint the entity is a copy of, or in a copy of, and what was changed on the copy. */
export const CopyDetails = withSdk<{ entity: Entity }>(({ sdk, entity }) => {
  const blueprints = useBlueprints();
  const session = blueprints?.session;
  const [, setVersion] = useState(0);
  // The values change in place, so a new render is what reads them again.
  const refresh = useMemo(() => debounce(() => setVersion(value => value + 1), REFRESH_MS), []);
  useChange(refresh, [refresh]);

  const edit = useCallback(
    (action: () => Promise<unknown>) => () => void blueprints?.run(action),
    [blueprints],
  );

  const copy = findCopy(sdk.engine, entity);
  if (!copy || !session || !blueprints.state.isLoaded) return null;

  const { top, link } = copy;
  const blueprint = blueprints.state.blueprints.get(link.blueprint);
  const status = session.getStatus(copy);
  const isTop = top === entity;
  const part = getPart(link, entity);
  const entities = new Map(link.parts.map(item => [item.part, item.entity as Entity]));
  // The parts show their own changes, the copy all of them.
  const overrides = link.overrides.filter(item => isTop || item.part === part);
  const getLabel = (item: (typeof overrides)[number]) => {
    const owner = entities.get(item.part);
    const name = owner === undefined ? undefined : sdk.components.Name.getOrNull(owner)?.value;
    const label = getOverrideLabel(item);
    return isTop && owner !== top && name ? `${name}: ${label}` : label;
  };

  return (
    <section
      className={styles.copy}
      aria-label="Blueprint"
    >
      <div className={styles.source}>
        <span className={styles.sourceLabel}>{isTop ? 'Copy of:' : 'Part of:'}</span>
        <span className={styles.chip}>
          <EditorNodeTypePrefab
            size={16}
            aria-hidden
          />
          <span className={styles.chipName}>{blueprint?.name ?? 'Missing blueprint'}</span>
        </span>
        {blueprint && blueprints.tabs && (
          <Button
            variant="secondary"
            size="sm"
            aria-label={`Open the ${blueprint.name} blueprint`}
            title="Edit the original, which changes every copy"
            onClick={() => blueprints.tabs?.open(blueprint.id, top)}
          >
            Open
          </Button>
        )}
        {isTop && (
          <Button
            variant="secondary"
            size="sm"
            title="Turn this copy into ordinary entities"
            onClick={edit(() => session.unlink(top))}
          >
            Unlink
          </Button>
        )}
      </div>
      {status !== 'ok' && (
        <Alert severity="warning">
          {WARNINGS[status]}
          {isTop && status !== 'missing' && (
            <Button
              variant="secondary"
              size="sm"
              className={styles.fix}
              onClick={edit(() => session.update(top))}
            >
              {status === 'changed' ? 'Repair' : 'Update'}
            </Button>
          )}
        </Alert>
      )}
      {blueprint && status !== 'changed' && overrides.length > 0 && (
        <>
          <div className={styles.changesHeader}>
            <h3 className={styles.changesTitle}>Changed here ({overrides.length})</h3>
            {isTop && (
              <MoreOptionsMenu
                options={[
                  {
                    label: 'Reset all changes',
                    onClick: edit(() => session.reset(top)),
                  },
                  {
                    label: 'Apply all changes to the blueprint',
                    onClick: edit(() => session.applyToBlueprint(top)),
                  },
                ]}
              />
            )}
          </div>
          <ul className={styles.changes}>
            {overrides.map(item => {
              const label = getLabel(item);
              return (
                <li key={JSON.stringify([item.part, item.component, item.path])}>
                  <span
                    className={styles.change}
                    title={label}
                  >
                    {label}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={`Apply ${label} to the blueprint`}
                    title="Apply to the blueprint and its other copies"
                    onClick={edit(() => session.applyToBlueprint(top, item))}
                  >
                    Apply
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={`Reset ${label}`}
                    title="Reset to the blueprint's value"
                    onClick={edit(() => session.reset(top, item))}
                  >
                    <GeneralReset
                      size={14}
                      aria-hidden
                    />
                  </Button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
});
