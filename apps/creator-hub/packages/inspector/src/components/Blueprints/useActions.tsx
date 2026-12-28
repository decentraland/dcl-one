import React, { useCallback, useMemo, useState } from 'react';

import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { useSnackbar } from '../../hooks/useSnackbar';
import { findDropPosition } from '../../lib/logic/drop-position';
import type { BlueprintSession, BlueprintsState, Documents } from '../../lib/sdk/blueprints';
import { countCopies, readOverview } from '../../lib/sdk/blueprints';
import type { SdkContextValue } from '../../lib/sdk/context';
import type { BlueprintActions, CardState } from './context';
import { DeleteBlueprintModal } from './DeleteBlueprintModal';
import { countCopiesLabel } from './labels';

type Options = {
  /** What is on screen: the scene or an open blueprint. */
  sdk: SdkContextValue | null;
  session: BlueprintSession | null;
  /** Null where a blueprint can't be opened. */
  documents: Documents | null;
  state: BlueprintsState;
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

/** What can be done with a blueprint, from any panel, and the question that deleting one asks. */
export function useActions({ sdk, session, documents, state, setCard, run }: Options) {
  const { pushNotification } = useSnackbar();
  const scene = useSceneSdk();
  const [deleting, setDeleting] = useState<string | null>(null);
  const { blueprints } = state;
  const edits = documents ?? session;

  const actions = useMemo(
    (): BlueprintActions => ({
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
          const name = blueprints.get(id)?.name ?? '';
          if (!tops.length) {
            void pushNotification(
              'info',
              `No copies of ${name} on their own`,
              countCopies(overview, id)
                ? 'It is only inside other blueprints'
                : 'Drag its card into the scene',
            );
            return;
          }
          if (inScene) await documents?.activate(null);
          target.operations.updateSelectedEntities(tops, 'replace');
          await target.operations.dispatch();
          void pushNotification('info', `${countCopiesLabel(tops.length)} of ${name} selected`);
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
            `${sdk.components.Name.getOrNull(top)?.value} no longer follows ${
              blueprints.get(link.blueprint)?.name ?? 'its blueprint'
            }`,
            'It is an ordinary group now',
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
          : [...blueprints.values()].find(({ uses }) => uses.has(id))?.name;
        if (user) {
          const name = blueprints.get(id)?.name;
          void pushNotification(
            'warning',
            `${name} is used inside ${user}`,
            'Take it out of there first',
          );
        } else setDeleting(id);
      },
    }),
    [sdk, scene, session, documents, edits, blueprints, setCard, run, pushNotification],
  );

  const handleDelete = useCallback(() => {
    const id = deleting;
    setDeleting(null);
    if (id === null) return;
    setCard({ selected: null });
    void run(async () => edits?.remove(id));
  }, [deleting, edits, run, setCard]);

  const blueprint = deleting === null ? undefined : blueprints.get(deleting);
  const dialog = blueprint && (
    <DeleteBlueprintModal
      id={blueprint.id}
      name={blueprint.name}
      onDelete={handleDelete}
      onCancel={() => setDeleting(null)}
    />
  );
  return { actions, dialog };
}
