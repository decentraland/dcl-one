import type { Entity } from '@dcl/ecs';

import { canRearrange } from '../sdk/blueprints';
import type { SdkContextValue } from '../sdk/context';
import type { GizmoType } from '../utils/gizmo';

/** Clears the selection and returns the gizmo its first entity had, for the copies to keep. */
export function takeSelectionGizmo(
  sdk: SdkContextValue,
  selected: readonly Entity[],
): GizmoType | undefined {
  const gizmo =
    selected.length > 0 ? sdk.components.Selection.getOrNull(selected[0])?.gizmo : undefined;
  sdk.operations.removeSelectedEntities();
  return gizmo;
}

/** Copies `entities` in order, save the parts of a blueprint copy, each placed after the previous copy, as one change. */
export function duplicateEntities(
  sdk: SdkContextValue,
  entities: readonly Entity[],
  preferredGizmo: GizmoType | undefined,
  insertAfter: Entity | undefined,
) {
  const allowed = entities.filter(entity => canRearrange(sdk.engine, entity));
  if (allowed.length) {
    sdk.operations.duplicateEntities(allowed, preferredGizmo, insertAfter);
  }
  void sdk.operations.dispatch();
}
