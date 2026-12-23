import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { withSdk } from '../../hoc/withSdk';
import { useHasComponent } from '../../hooks/sdk/useHasComponent';
import { fetchLatestCatalog } from '../../lib/logic/catalog';
import { onSmartItemUpdateRequest } from '../../lib/logic/smart-item-update-requests';
import { getSceneClient } from '../../lib/rpc/scene';
import type { SmartItemsNotice } from '../../lib/rpc/scene/client';
import type { SdkContextValue } from '../../lib/sdk/context';
import {
  countItems,
  findEditedFiles,
  findNotices,
  findUpdatableItems,
  groupItems,
  HalfUpdatedError,
  updateItems,
  type PlacedItem,
  type UpdateNotice,
} from '../../lib/sdk/smart-item-updates';
import { ROOT } from '../../lib/sdk/tree';
import {
  getAssetCatalog,
  getDataLayerInterface,
  type IDataLayer,
  refreshUndoRedoState,
} from '../../redux/data-layer';
import { useAppDispatch } from '../../redux/hooks';
import { formatLabel } from '../EntityInspector/ScriptInspector/ScriptParamField/labels';
import { SmartItemUpdateModal, type Warnings } from './SmartItemUpdateModal';

const UNDO_CHECK_MS = 250;
const UNDO_CHECKS = 40;

type Pending = { items: PlacedItem[]; warnings: Warnings };

/** Reports where an update stands. The host shows it: the editor has no notices of its own. */
function notify(notice: SmartItemsNotice): void {
  getSceneClient()
    ?.notifySmartItems(notice)
    .catch(error => console.error('Failed to notify about the smart items:', error));
}

/**
 * Waits until the host has something to undo. It files a change once the scene is saved, which for
 * this many items is after the editor asked whether there is one.
 */
async function waitForUndo(dataLayer: NonNullable<IDataLayer>): Promise<void> {
  for (let check = 0; check < UNDO_CHECKS; check++) {
    if ((await dataLayer.getUndoRedoState({})).canUndo) return;
    await new Promise(resolve => setTimeout(resolve, UNDO_CHECK_MS));
  }
}

async function findItems(sdk: SdkContextValue): Promise<PlacedItem[]> {
  const dataLayer = getDataLayerInterface();
  if (!dataLayer) return [];
  return findUpdatableItems(sdk, dataLayer, await fetchLatestCatalog());
}

function toWarnings(
  sdk: SdkContextValue,
  notices: UpdateNotice[],
  editedFiles: Warnings['editedFiles'],
): Warnings {
  const nameOf = (entity: Entity) => sdk.components.Name.getOrNull(entity)?.value ?? `${entity}`;
  return {
    adminTools: notices.some(({ kind }) => kind === 'admin-tools'),
    needServer: notices.flatMap(notice =>
      notice.kind === 'multiplayer-server' ? [notice.name] : [],
    ),
    editedFiles,
    lostSettings: notices.flatMap(notice =>
      notice.kind === 'lost-setting'
        ? [{ item: nameOf(notice.entity), setting: formatLabel(notice.setting) }]
        : [],
    ),
    lostActions: notices.flatMap(notice =>
      notice.kind === 'lost-action'
        ? [{ from: nameOf(notice.from), to: nameOf(notice.to), action: notice.action }]
        : [],
    ),
  };
}

/**
 * Tells the host when the scene that just opened has smart items with a newer version in the
 * catalog, and updates them when the creator asks for it there.
 */
const SmartItemUpdates = withSdk(({ sdk }) => {
  // The scene arrives whole some time after the editor is ready, and always with this component.
  const isSceneLoaded = useHasComponent(ROOT, sdk.components.Scene);
  const dispatch = useAppDispatch();
  const [pending, setPending] = useState<Pending | null>(null);
  const isBusy = useRef(false);

  useEffect(() => {
    if (!isSceneLoaded || !getSceneClient()) return;
    let cancelled = false;
    findItems(sdk)
      .then(items => {
        // Also when there are none: an editor that reloads itself may have left a notice up.
        if (!cancelled) notify({ status: 'outdated', count: countItems(items) });
      })
      .catch(error => console.error('Failed to look for outdated smart items:', error));
    return () => {
      cancelled = true;
    };
  }, [sdk, isSceneLoaded]);

  const update = useCallback(
    async (sdk: SdkContextValue, items: PlacedItem[]) => {
      const count = countItems(items);
      notify({ status: 'updating', count });
      const dataLayer = getDataLayerInterface();
      const updated = dataLayer ? countItems(await updateItems(sdk, dataLayer, items)) : 0;
      if (!updated) return notify({ status: 'failed', count });
      dispatch(getAssetCatalog());
      notify({ status: 'updated', count: updated, failed: count - updated });
      if (!dataLayer) return;
      waitForUndo(dataLayer)
        .then(() => dispatch(refreshUndoRedoState()))
        .catch(error => console.error('Failed to look for the undo of the update:', error));
    },
    [dispatch],
  );

  const run = useCallback(async (task: () => Promise<void>) => {
    if (isBusy.current) return;
    isBusy.current = true;
    try {
      await task();
    } catch (error) {
      console.error('Failed to update the smart items:', error);
      const isHalfDone = error instanceof HalfUpdatedError;
      notify({ status: isHalfDone ? 'half-updated' : 'failed', count: 0 });
    } finally {
      isBusy.current = false;
    }
  }, []);

  useEffect(() => {
    return onSmartItemUpdateRequest(() =>
      run(async () => {
        // Looked for again: the scene may have changed since the notice came up.
        const dataLayer = getDataLayerInterface();
        if (!dataLayer) throw new Error('The scene is not connected');
        const items = await findItems(sdk);
        if (!items.length) return notify({ status: 'up-to-date', count: 0 });
        const [notices, editedFiles] = await Promise.all([
          findNotices(sdk.engine, items),
          findEditedFiles(dataLayer, items),
        ]);
        setPending({ items, warnings: toWarnings(sdk, notices, editedFiles) });
      }),
    );
  }, [sdk, run]);

  const handleClose = useCallback(() => setPending(null), []);

  const handlePostpone = useCallback(() => {
    if (!pending) return;
    setPending(null);
    // The host closed its notice when the creator clicked Update on it.
    notify({ status: 'outdated', count: countItems(pending.items) });
  }, [pending]);

  const handleConfirm = useCallback(() => {
    if (!pending) return;
    setPending(null);
    void run(() => update(sdk, pending.items));
  }, [sdk, pending, run, update]);

  if (!pending) return null;
  return (
    <SmartItemUpdateModal
      items={groupItems(pending.items)}
      warnings={pending.warnings}
      onClose={handleClose}
      onPostpone={handlePostpone}
      onConfirm={handleConfirm}
    />
  );
});

export default React.memo(SmartItemUpdates);
