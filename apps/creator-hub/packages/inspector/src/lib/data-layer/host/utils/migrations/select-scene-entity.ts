import type { IEngine, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';

import type { EditorComponentsTypes } from '../../../../sdk/components';
import { EditorComponentNames } from '../../../../sdk/components';
import { GizmoType } from '../../../../utils/gizmo';

export function selectSceneEntity(engine: IEngine) {
  const Selection = engine.getComponentOrNull(
    EditorComponentNames.Selection,
  ) as LastWriteWinElementSetComponentDefinition<EditorComponentsTypes['Selection']> | null;

  if (Selection) {
    for (const [entity] of engine.getEntitiesWith(Selection)) {
      Selection.deleteFrom(entity);
    }

    // Now rather than in a system: that could wait for the creator's first click, and undo it.
    Selection.createOrReplace(engine.RootEntity, { gizmo: GizmoType.FREE });
  }
}
