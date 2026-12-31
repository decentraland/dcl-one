import type { Entity, IEngine, TransformComponentExtended } from '@dcl/ecs';
import { getComponentEntityTree } from '@dcl/ecs';
import {
  createIdMap,
  createEntityMap,
  remapTriggerActionRefs,
  requiresId,
  type EntityMap,
  type IdMap,
} from './mapping';
import { isLastWriteWinComponent } from './lww';
import type { ISDKHelpers, TriggersComponent } from './definitions';
import { getExplorerComponents } from './components';
import { getNextId } from './mapping';
import { mapEntityReferences, readMethodInputs } from './references';

/**
 * Points everything the clones refer to at the clone of it: other entities, and the actions and
 * states that triggers name by id. A reference to something that wasn't cloned stays.
 */
export function remapClonedReferences(
  engine: IEngine,
  clones: Iterable<Entity>,
  Triggers: TriggersComponent,
  entityMap: Pick<EntityMap, 'get'>,
  idMap: Pick<IdMap, 'resolve'>,
) {
  const methods = readMethodInputs(engine);
  for (const cloned of clones) {
    for (const component of engine.componentsIter()) {
      if (!component.has(cloned) || !isLastWriteWinComponent(component)) continue;
      const value = component.get(cloned);
      const mapped = mapEntityReferences(
        component,
        value,
        entity => entityMap.get(entity),
        methods,
      );
      if (mapped !== value) component.createOrReplace(cloned, mapped);
    }

    if (Triggers.has(cloned)) {
      remapTriggerActionRefs(Triggers.getMutable(cloned).value, idMap);
    }
  }
}

export function clone(
  entity: Entity,
  engine: IEngine,
  Transform: TransformComponentExtended,
  Triggers: TriggersComponent,
  sdkHelpers?: ISDKHelpers,
) {
  const idMap = createIdMap();
  const entityMap = createEntityMap();
  // What is loaded there isn't cloned: a level belongs to the place it was loaded in
  const loaded = sdkHelpers?.levels?.getLoaded(entity);
  const tree = getComponentEntityTree(engine, entity, Transform);
  const { NetworkEntity, SyncComponents } = getExplorerComponents(engine);
  for (const original of tree) {
    if (loaded?.has(original)) continue;
    const cloned = engine.addEntity();

    for (const component of engine.componentsIter()) {
      if (component.has(original)) {
        let newValue = JSON.parse(JSON.stringify(component.get(original)));
        if (requiresId(component)) {
          const oldId = newValue.id;
          const newId = getNextId(engine);
          idMap.remember(oldId, newId);
          newValue = {
            ...newValue,
            id: newId,
          };
        }

        if (isLastWriteWinComponent(component)) {
          component.createOrReplace(cloned, newValue);
        }
      }
    }
    entityMap.put(original, cloned);
  }

  const clones = Array.from(entityMap.entries(), ([, dst]) => dst).reverse();
  remapClonedReferences(engine, clones, Triggers, entityMap, idMap);

  for (const cloned of clones) {
    // Fix the NetworkEntity component for the new entity.
    if (NetworkEntity.has(cloned)) {
      const syncComponent = SyncComponents.getOrNull(cloned);

      if (syncComponent && sdkHelpers?.syncEntity) {
        sdkHelpers?.syncEntity(cloned, [...syncComponent.componentIds]);
      } else if (!syncComponent) {
        // Two entities can't have one name. In a level a part that isn't synced itself can have one.
        NetworkEntity.deleteFrom(cloned);
      }
    }
    // TODO: should we fix the parent network entity also ?
  }

  const cloned = clones[0];

  // Maintain the existing shape (`ids: Map<number, number>`, `entities:
  // Map<Entity, Entity>`) for callers that previously read the maps
  // directly. The new primitives back both views with the same data.
  const ids = new Map<number, number>();
  for (const [oldId, newId] of idMap.entries()) ids.set(oldId, newId);
  const entities = new Map<Entity, Entity>();
  for (const [src, dst] of entityMap.entries()) entities.set(src, dst);

  return { ids, entities, cloned };
}
