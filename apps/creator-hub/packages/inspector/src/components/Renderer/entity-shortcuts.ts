import type { Entity, IEngine } from '@dcl/ecs';

import { canRearrange } from '../../lib/sdk/blueprints';
import { Event } from '../../lib/logic/analytics';
import { duplicateEntities, takeSelectionGizmo } from '../../lib/logic/duplicate-entities';
import { trackEntityAction } from '../../lib/logic/entity-analytics';
import type { SdkContextValue } from '../../lib/sdk/context';

/** What was copied. In another tab the same numbers are other entities, or none. */
export type Copied = { engine: IEngine; entities: readonly Entity[] };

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
  sdk.renderer.camera.setControlEnabled(false);
  const selectedEntities = sdk.operations.getSelectedEntities();
  const preferredGizmo = takeSelectionGizmo(sdk, selectedEntities);
  const insertAfter =
    selectedEntities.length > 1 ? selectedEntities[selectedEntities.length - 1] : undefined;
  duplicateEntities(sdk, selectedEntities, preferredGizmo, insertAfter);
  setTimeout(() => {
    sdk.renderer.camera.setControlEnabled(true);
  }, 100);
  trackEntityAction(Event.DUPLICATE_ENTITY, selectedEntities, 'shortcut');
}

/** Pastes beside the originals. Returns false, and changes nothing, in another tab than theirs. */
export function pasteEntities(sdk: SdkContextValue, { engine, entities }: Copied): boolean {
  if (engine !== sdk.engine) return false;
  const preferredGizmo = takeSelectionGizmo(sdk, sdk.operations.getSelectedEntities());
  const insertAfter = entities.length > 1 ? entities[entities.length - 1] : undefined;
  duplicateEntities(sdk, entities, preferredGizmo, insertAfter);
  return true;
}
