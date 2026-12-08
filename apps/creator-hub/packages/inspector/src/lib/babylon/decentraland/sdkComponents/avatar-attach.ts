import { ComponentType } from '@dcl/ecs';
import type { ComponentOperation } from '../component-operations';
import { setGizmoManager, unsetGizmoManager } from '../editorComponents/selection';

/**
 * Hides AvatarAttach entities from the canvas: avatars attach them and override their Transform.
 */
export const putAvatarAttachComponent: ComponentOperation = (entity, component) => {
  entity.onAssetLoaded().then(() => {
    const container = entity.gltfContainer ?? entity.meshRenderer;
    if (!container) return;

    if (component.componentType === ComponentType.LastWriteWinElementSet) {
      const context = entity.context.deref()!;
      const avatarAttach = component.getOrNull(entity.entityId);
      const hasAvatarAttach = avatarAttach !== null;

      container.setEnabled(!hasAvatarAttach);

      if (hasAvatarAttach) {
        unsetGizmoManager(entity);
      } else {
        const selectionValue = context.editorComponents.Selection.getOrNull(entity.entityId);
        if (selectionValue) setGizmoManager(entity, selectionValue);
      }
    }
  });
};
