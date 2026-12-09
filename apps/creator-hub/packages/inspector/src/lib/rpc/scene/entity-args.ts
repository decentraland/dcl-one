import type { Entity, IEngine } from '@dcl/ecs';
import { EntityState } from '@dcl/ecs';

// Validate an AI-supplied entity id before branding it as an Entity. The id comes from the
// model, so a hallucinated number would otherwise corrupt the CRDT or throw deep in the ECS;
// this turns it into a readable tool error instead. RootEntity (0) is always valid.
export function requireEntity(engine: IEngine, id: number): Entity {
  const entity = id as Entity;
  if (entity === engine.RootEntity) return entity;
  if (engine.getEntityState(entity) === EntityState.UsedEntity) return entity;
  throw new Error(`No entity with id ${id} exists in the scene.`);
}

// Resolve a component by its full registered name ("core::Transform"), its short name
// ("Transform", as scene_state reports), or a numeric id string. Returns null if not
// registered — the handler turns that into a readable error for the assistant.
export function resolveComponent(engine: IEngine, nameOrId: string) {
  try {
    return engine.getComponent(nameOrId);
  } catch {
    /* not an exact registered name — fall through */
  }
  const asNum = Number(nameOrId);
  if (Number.isFinite(asNum)) {
    try {
      return engine.getComponent(asNum);
    } catch {
      /* not a valid id */
    }
  }
  for (const comp of engine.componentsIter()) {
    if (comp.componentName === nameOrId || comp.componentName.split('::').pop() === nameOrId) {
      return comp;
    }
  }
  return null;
}
