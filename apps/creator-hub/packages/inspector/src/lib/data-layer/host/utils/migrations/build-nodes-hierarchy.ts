import type { IEngine, Entity, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';

import { CoreComponents } from '../../../../sdk/components';
import type { EditorComponentsTypes, Node, SdkComponents } from '../../../../sdk/components';
import { EditorComponentNames } from '../../../../sdk/components';
import { cleanPush } from '../../../../utils/array';
import { toNode, withRootNode } from '../../../../sdk/nodes';

/**
 * Build Node component hierarchy from current engine status
 * @param engine engine to build upon
 */
export function buildNodesHierarchy(engine: IEngine): Node[] {
  const Transform = engine.getComponentOrNull(CoreComponents.TRANSFORM) as
    | SdkComponents['Transform']
    | null;

  const initialState = { entity: engine.RootEntity, open: true, children: [] };

  if (!Transform) {
    return [initialState];
  }

  const hierarchy = new Map<Entity, Node>([[engine.RootEntity, initialState]]);

  // Set all engine's entities in hierarchy (entities without component are unretrievable)
  for (const component of engine.componentsIter()) {
    for (const [entity] of engine.getEntitiesWith(component)) {
      hierarchy.set(entity, { entity, children: [] });
    }
  }

  // Update children for nodes in the hierarchy based on Transform's parent value.
  // If there is no parent value, push it to RootEntity children
  for (const [entity] of hierarchy) {
    if (
      entity === engine.RootEntity ||
      entity === engine.PlayerEntity ||
      entity === engine.CameraEntity
    )
      continue;
    const parent = Transform.getOrNull(entity)?.parent;
    if (parent) {
      const children = hierarchy.get(parent)?.children || [];
      hierarchy.set(parent, { entity: parent, children: cleanPush(children, entity) });
    } else {
      const children = hierarchy.get(engine.RootEntity)!.children;
      hierarchy.set(engine.RootEntity, {
        entity: engine.RootEntity,
        open: true,
        children: cleanPush(children, entity),
      });
    }
  }

  hierarchy.set(engine.PlayerEntity, { entity: engine.PlayerEntity, children: [] });
  hierarchy.set(engine.CameraEntity, { entity: engine.CameraEntity, children: [] });

  const root = hierarchy.get(engine.RootEntity)!;
  hierarchy.set(engine.RootEntity, { ...root, open: true });

  return Array.from(hierarchy.values());
}

export function buildNodesHierarchyIfNotExists(engine: IEngine) {
  // A composite saved before the editor wrote Nodes defines the component only once the
  // editor's components are registered, after this migration runs: look it up when the
  // system runs, not now, or the Player and Camera migration makes Nodes without the root.
  function hierarchySystem() {
    engine.removeSystem(hierarchySystem);
    const Nodes = engine.getComponentOrNull(
      EditorComponentNames.Nodes,
    ) as LastWriteWinElementSetComponentDefinition<EditorComponentsTypes['Nodes']> | null;
    if (!Nodes) return;
    const value = Nodes.getOrNull(engine.RootEntity)?.value || [];
    if (!value.length) {
      Nodes.createOrReplace(engine.RootEntity, { value: buildNodesHierarchy(engine) });
    } else if (!value.some(node => node.entity === engine.RootEntity)) {
      Nodes.createOrReplace(engine.RootEntity, { value: withRootNode(value).map(toNode) });
    }
  }

  engine.addSystem(hierarchySystem);
}
