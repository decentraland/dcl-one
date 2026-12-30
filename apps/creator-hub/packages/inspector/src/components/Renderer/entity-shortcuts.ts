import type { Entity, IEngine } from '@dcl/ecs';

import type { Clip } from '../../lib/sdk/blueprints';
import { areBlueprintsEnabled, canRearrange, copyEntities } from '../../lib/sdk/blueprints';
import { Event } from '../../lib/logic/analytics';
import { duplicateEntities, takeSelectionGizmo } from '../../lib/logic/duplicate-entities';
import { trackEntityAction } from '../../lib/logic/entity-analytics';
import type { SdkContextValue } from '../../lib/sdk/context';
import { isRoot } from '../../lib/sdk/nodes';

/**
 * What was copied. In another tab the same numbers are other entities, or none, so it gets `clip`,
 * which is null when none of them can go there.
 */
export type Copied = { engine: IEngine; entities: readonly Entity[]; clip: Clip | null };

/** Without the root, which is selected while an editor tool is open. */
const getSelected = ({ operations }: SdkContextValue) =>
  operations.getSelectedEntities().filter(entity => !isRoot(entity));

export function copySelectedEntities(sdk: SdkContextValue): Copied {
  const { engine } = sdk;
  const entities = getSelected(sdk);
  return { engine, entities, clip: areBlueprintsEnabled() ? copyEntities(engine, entities) : null };
}

export function deleteSelectedEntities(sdk: SdkContextValue) {
  const selectedEntities = sdk.operations
    .getSelectedEntities()
    .filter(entity => canRearrange(sdk.engine, entity));
  if (selectedEntities.length === 0) return;
  selectedEntities.forEach(entity => sdk.operations.removeEntity(entity));
  void sdk.operations.dispatch();
  trackEntityAction(Event.DELETE_ENTITY, selectedEntities, 'shortcut');
}

export function duplicateSelectedEntities(sdk: SdkContextValue) {
  const selectedEntities = getSelected(sdk);
  if (!selectedEntities.length) return;
  sdk.renderer.camera.setControlEnabled(false);
  const preferredGizmo = takeSelectionGizmo(sdk, selectedEntities);
  const insertAfter =
    selectedEntities.length > 1 ? selectedEntities[selectedEntities.length - 1] : undefined;
  duplicateEntities(sdk, selectedEntities, preferredGizmo, insertAfter);
  setTimeout(() => {
    sdk.renderer.camera.setControlEnabled(true);
  }, 100);
  trackEntityAction(Event.DUPLICATE_ENTITY, selectedEntities, 'shortcut');
}

/** Pastes beside the originals, in their own tab. */
export function pasteBeside(sdk: SdkContextValue, entities: readonly Entity[]) {
  if (!entities.length) return;
  const preferredGizmo = takeSelectionGizmo(sdk, sdk.operations.getSelectedEntities());
  const insertAfter = entities.length > 1 ? entities[entities.length - 1] : undefined;
  duplicateEntities(sdk, entities, preferredGizmo, insertAfter);
}
