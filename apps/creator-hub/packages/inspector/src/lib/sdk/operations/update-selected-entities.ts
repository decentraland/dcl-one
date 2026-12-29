import type { Entity, IEngine } from '@dcl/ecs';

import { store } from '../../../redux/store';
import { clearError } from '../../../redux/sdk';
import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { getNodes } from '../nodes';
import { getPreferredGizmo } from './update-selected-entity';

/** What a group of entities does to the current selection. */
export type SelectionMode = 'replace' | 'add' | 'remove';

/**
 * Select, add or deselect many entities at once. An item and one of its descendants are
 * never both selected, or moving the selection would move the descendant twice.
 */
export function updateSelectedEntities(engine: IEngine) {
  return function updateSelectedEntities(entities: Entity[], mode: SelectionMode) {
    const Selection = engine.getComponent(
      EditorComponentNames.Selection,
    ) as EditorComponents['Selection'];
    const current = Array.from(engine.getEntitiesWith(Selection));
    const gizmo = current[0]?.[1].gizmo ?? getPreferredGizmo(engine)();
    const reserved = new Set([engine.RootEntity, engine.PlayerEntity, engine.CameraEntity]);

    const selected = new Set(
      mode === 'replace' ? [] : current.map(([entity]) => entity).filter(e => !reserved.has(e)),
    );
    for (const entity of entities) {
      if (mode === 'remove') selected.delete(entity);
      else selected.add(entity);
    }

    const parents = new Map<Entity, Entity>();
    for (const node of getNodes(engine)) {
      for (const child of node.children) parents.set(child, node.entity);
    }
    const hasSelectedAncestor = (entity: Entity) => {
      const visited = new Set<Entity>();
      let parent = parents.get(entity);
      while (parent !== undefined && !visited.has(parent)) {
        if (selected.has(parent)) return true;
        visited.add(parent);
        parent = parents.get(parent);
      }
      return false;
    };
    const next = new Set(Array.from(selected).filter(entity => !hasSelectedAncestor(entity)));

    if (next.size === 0) {
      // A selected spawn point shows as a selected Player; like a click on empty space, an
      // empty area leaves it selected.
      next.add(Selection.has(engine.PlayerEntity) ? engine.PlayerEntity : engine.RootEntity);
    }
    for (const [entity] of current) {
      if (!next.has(entity)) Selection.deleteFrom(entity);
    }
    for (const entity of next) {
      if (!Selection.has(entity)) Selection.create(entity, { gizmo });
    }
    store.dispatch(clearError());
  };
}

export default updateSelectedEntities;
