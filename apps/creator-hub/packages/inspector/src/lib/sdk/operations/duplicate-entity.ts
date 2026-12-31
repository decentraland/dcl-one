import type { DeepReadonlyObject, Entity, IEngine } from '@dcl/ecs';
import {
  Transform as TransformEngine,
  NetworkEntity as NetworkEntityEngine,
  Name as NameEngine,
} from '@dcl/ecs';
import { clone, remapClonedReferences } from '@dcl/asset-packs';
import type { EditorComponents, Node } from '../components';
import { EditorComponentNames } from '../components';
import { createEnumEntityId } from '../enum-entity';
import { getNodes, pushChildToNodes, insertChildAfterInNodes } from '../nodes';
import type { GizmoType } from '../../utils/gizmo';
import updateSelectedEntity from './update-selected-entity';
import { generateUniqueName } from './add-child';

type Copies = {
  cloned: Entity;
  /** The copy of each entity of the tree. */
  entities: Map<Entity, Entity>;
  /** The new id of each action list, states and counter of the tree. */
  ids: Map<number, number>;
};

export function duplicateEntity(engine: IEngine) {
  const duplicate = duplicateTree(engine);
  return (entity: Entity, preferredGizmo?: GizmoType, insertAfter?: Entity): Entity =>
    duplicate(entity, preferredGizmo, insertAfter).cloned;
}

/**
 * Copies `originals` in order, each placed after the previous copy, and returns the copies. What
 * one of them refers to in another is, in the copies, the copy of it.
 */
export function duplicateEntities(engine: IEngine) {
  const duplicate = duplicateTree(engine);
  return function duplicateEntities(
    originals: readonly Entity[],
    preferredGizmo?: GizmoType,
    insertAfter?: Entity,
  ): Entity[] {
    const copies: Copies[] = [];
    let after = insertAfter;
    for (const original of originals) {
      const copy = duplicate(original, preferredGizmo, after);
      after = copy.cloned;
      copies.push(copy);
    }
    if (copies.length > 1) {
      const entities = new Map(copies.flatMap(copy => [...copy.entities]));
      const ids = new Map(copies.flatMap(copy => [...copy.ids]));
      const Triggers = engine.getComponent(
        EditorComponentNames.Triggers,
      ) as EditorComponents['Triggers'];
      const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
      const parents = copies.map(({ cloned }) => Transform.getOrNull(cloned)?.parent);
      remapClonedReferences(
        engine,
        copies.flatMap(copy => [...copy.entities.values()]),
        Triggers as any,
        entities,
        { resolve: id => ids.get(id) },
      );
      // An entity copied along with its own parent stays beside the original.
      copies.forEach(({ cloned }, index) => {
        if (Transform.getOrNull(cloned)?.parent === parents[index]) return;
        Transform.getMutable(cloned).parent = parents[index];
      });
    }
    return copies.map(({ cloned }) => cloned);
  };
}

function duplicateTree(engine: IEngine) {
  const enumEntityId = createEnumEntityId(engine);
  return function duplicateTree(
    entity: Entity,
    preferredGizmo?: GizmoType,
    insertAfter?: Entity,
  ): Copies {
    const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
    const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
    const Triggers = engine.getComponent(
      EditorComponentNames.Triggers,
    ) as EditorComponents['Triggers'];
    const Name = engine.getComponent(NameEngine.componentName) as typeof NameEngine;
    const NetworkEntity = engine.getComponent(
      NetworkEntityEngine.componentId,
    ) as typeof NetworkEntityEngine;

    const { entities, ids, cloned } = clone(
      entity,
      engine as any,
      Transform as any,
      Triggers as any,
    ) as Copies;

    // Update nodes locally instead of calling Nodes.createOrReplace for each entity.
    let newNodes = getNodes(engine);

    for (const [original, duplicate] of Array.from(entities.entries()).reverse()) {
      if (NetworkEntity.has(original)) {
        NetworkEntity.createOrReplace(duplicate, {
          entityId: enumEntityId.getNextEnumEntityId(),
          networkId: 0,
        });
      }

      const originalName = Name.getOrNull(original)?.value;
      Name.createOrReplace(duplicate, {
        value: generateUniqueName(engine, Name, originalName || ''),
      });

      const transform = Transform.getMutableOrNull(duplicate);
      if (transform === null || !transform.parent) {
        const afterEntity = resolveInsertAfter(newNodes, engine.RootEntity, insertAfter, original);
        newNodes = insertChildAfterInNodes(newNodes, engine.RootEntity, duplicate, afterEntity);
      } else {
        const clonedParent = entities.get(transform.parent);
        if (clonedParent) {
          newNodes = pushChildToNodes(newNodes, clonedParent, duplicate);
        } else {
          const parent = transform.parent;
          const afterEntity = resolveInsertAfter(newNodes, parent, insertAfter, original);
          newNodes = insertChildAfterInNodes(newNodes, parent, duplicate, afterEntity);
        }
      }
    }

    // Single atomic update to the Nodes component after all entities are processed
    // This creates only ONE undo operation for all node changes, instead of one per entity.
    Nodes.createOrReplace(engine.RootEntity, { value: newNodes as Node[] });

    updateSelectedEntity(engine)(cloned, true, preferredGizmo);
    return { cloned, entities, ids };
  };
}

function resolveInsertAfter(
  nodes: readonly DeepReadonlyObject<Node>[],
  parent: Entity,
  insertAfter: Entity | undefined,
  original: Entity,
): Entity {
  if (insertAfter !== undefined) {
    const parentNode = nodes.find($ => $.entity === parent);
    if (parentNode?.children.includes(insertAfter)) {
      return insertAfter;
    }
  }
  return original;
}

export default duplicateEntity;
