import { ComponentType, getComponentEntityTree } from '@dcl/ecs';
import type { ComponentOperation } from '../component-operations';
import type { Layout } from '../../../utils/layout';
import type { SceneSpawnPoint } from '../../../sdk/components';
import { getLayoutManager } from '../layout-manager';

export const putSceneComponent: ComponentOperation = (entity, component) => {
  if (component.componentType === ComponentType.LastWriteWinElementSet) {
    const value = component.getOrNull(entity.entityId) as {
      layout: Layout;
      spawnPoints?: SceneSpawnPoint[];
    } | null;
    if (!value) return;

    const context = entity.context.deref()!;

    context.spawnPoints.updateFromSceneComponent(value.spawnPoints);

    const lm = getLayoutManager(context.scene);
    const previousLayout = lm.getLayout();
    const didChange = lm.setLayout(value.layout);

    if (didChange && previousLayout !== null) {
      const result = Array.from(context.engine.getEntitiesWith(context.editorComponents.Ground))[0];
      if (result) {
        const [ground] = result;

        const tree = getComponentEntityTree(context.engine, ground, context.Transform);

        const paths: string[] = [];
        for (const tile of tree) {
          const gltf = context.GltfContainer.getOrNull(tile);
          if (gltf) {
            paths.push(gltf.src);
          }
        }

        const pathCounts = new Map<string, number>();
        for (const path of paths) {
          pathCounts.set(path, (pathCounts.get(path) || 0) + 1);
        }

        let mostCommonPath = '';
        let maxCount = 0;
        for (const [path, count] of pathCounts.entries()) {
          if (count > maxCount) {
            maxCount = count;
            mostCommonPath = path;
          }
        }

        const path = mostCommonPath;

        if (path) {
          context.operations.setGround(path);
          void context.operations.dispatch();
        }
      }
    }
  }
};
