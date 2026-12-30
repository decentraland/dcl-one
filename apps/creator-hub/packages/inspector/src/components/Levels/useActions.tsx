import React, { useCallback, useMemo, useState } from 'react';

import { t } from '../../lib/i18n';
import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { useSnackbar } from '../../hooks/useSnackbar';
import { findDropPosition } from '../../lib/logic/drop-position';
import type { SdkContextValue } from '../../lib/sdk/context';
import type { Documents, LevelSession, LevelsState } from '../../lib/sdk/levels';
import { countCopies, readOverview } from '../../lib/sdk/levels';
import type { CardState, LevelActions } from './context';
import { DeleteLevelModal } from './DeleteLevelModal';

type Options = {
  /** What is on screen: the scene or an open level. */
  sdk: SdkContextValue | null;
  session: LevelSession | null;
  /** Null where a level can't be opened. */
  documents: Documents | null;
  state: LevelsState;
  setCard: (change: Partial<CardState>) => void;
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

const MIDDLE = { x: 0, y: 0 };
/** How far apart copies are that are placed one after another without moving the camera. */
const PLACE_STEP = 2;
const MAX_STEPS = 50;

/** A free spot at `position`, or beside it. */
function findFreePosition(sdk: SdkContextValue, position: { x: number; y: number; z: number }) {
  const { Transform } = sdk.components;
  const taken = [...sdk.engine.getEntitiesWith(Transform)]
    .filter(([, { parent }]) => !parent)
    .map(([, transform]) => transform.position);
  const isTaken = (x: number) =>
    taken.some(other => Math.hypot(other.x - x, other.z - position.z) < PLACE_STEP / 2);
  let { x } = position;
  for (let step = 0; step < MAX_STEPS && isTaken(x); step++) x += PLACE_STEP;
  return { ...position, x };
}

/** What can be done with a level, from any panel, and the question that deleting one asks. */
export function useActions({ sdk, session, documents, state, setCard, run }: Options) {
  const { pushNotification } = useSnackbar();
  const scene = useSceneSdk();
  const [deleting, setDeleting] = useState<string | null>(null);
  const { levels } = state;
  const edits = documents ?? session;

  const actions = useMemo(
    (): LevelActions => ({
      place: (id, position) =>
        run(async () => {
          if (!sdk || !session) return;
          const at =
            position ?? findFreePosition(sdk, await findDropPosition(sdk.renderer, MIDDLE));
          session.place(id, at);
          await sdk.operations.dispatch();
        }),

      selectAll: (id, { inScene = false } = {}) =>
        run(async () => {
          const target = inScene ? scene : sdk;
          if (!target) return;
          const overview = readOverview(target.engine);
          const tops = overview.copies.get(id)?.map(({ top }) => top) ?? [];
          const name = levels.get(id)?.name ?? '';
          if (!tops.length) {
            void pushNotification(
              'info',
              t('No copies of {name} on their own', { name }),
              countCopies(overview, id)
                ? t('It is only inside other levels')
                : t('Drag its card into the scene'),
            );
            return;
          }
          if (inScene) await documents?.activate(null);
          target.operations.updateSelectedEntities(tops, 'replace');
          await target.operations.dispatch();
          void pushNotification(
            'info',
            t('{count, plural, one {# copy} other {# copies}} of {name} selected', {
              count: tops.length,
              name,
            }),
          );
        }),

      goTo: copy =>
        run(async () => {
          if (!scene) return;
          await documents?.activate(null);
          scene.operations.updateSelectedEntity(copy);
          await scene.operations.dispatch();
          scene.renderer.camera.focusOnEntity(copy);
        }),

      unlink: ({ top, link }) =>
        run(async () => {
          if (!sdk || !session) return;
          await session.unlink(top);
          void pushNotification(
            'info',
            t('{copy} no longer follows {level}', {
              copy: sdk.components.Name.getOrNull(top)?.value,
              level: levels.get(link.level)?.name ?? t('its level'),
            }),
            t('It is an ordinary group now'),
          );
        }),

      rename: (id, name) =>
        run(async () => {
          if (name.trim()) await edits?.rename(id, name.trim());
        }),

      duplicate: id =>
        run(async () => {
          const copy = await edits?.duplicate(id);
          if (copy) setCard({ selected: copy, fresh: copy, renaming: copy });
        }),

      remove: id => {
        const user = documents
          ? documents.findUser(id)
          : [...levels.values()].find(({ uses }) => uses.has(id))?.name;
        if (user) {
          const name = levels.get(id)?.name;
          void pushNotification(
            'warning',
            t('{name} is used inside {user}', { name, user }),
            t('Take it out of there first'),
          );
        } else setDeleting(id);
      },
    }),
    [sdk, scene, session, documents, edits, levels, setCard, run, pushNotification],
  );

  const handleDelete = useCallback(() => {
    const id = deleting;
    setDeleting(null);
    if (id === null) return;
    setCard({ selected: null });
    void run(async () => edits?.remove(id));
  }, [deleting, edits, run, setCard]);

  const level = deleting === null ? undefined : levels.get(deleting);
  const dialog = level && (
    <DeleteLevelModal
      id={level.id}
      name={level.name}
      onDelete={handleDelete}
      onCancel={() => setDeleting(null)}
    />
  );
  return { actions, dialog };
}
