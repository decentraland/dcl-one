import type { Entity, IEngine } from '@dcl/ecs';
import { EntityState, Transform as TransformEngine } from '@dcl/ecs';

import { canHoldChildren, canRearrange } from '../../sdk/blueprints';

/** The longest entity name a scene tool accepts. */
export const MAX_ENTITY_NAME_LENGTH = 100;

/** The id as an Entity; throws unless it is the root or an entity in use. */
export function requireEntity(engine: IEngine, id: number): Entity {
  const entity = id as Entity;
  if (entity === engine.RootEntity) return entity;
  if (engine.getEntityState(entity) === EntityState.UsedEntity) return entity;
  throw new Error(`No entity with id ${id} exists in the scene.`);
}

function isUnsafeNameCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    char === '"' ||
    char === '\\' ||
    code <= 0x1f ||
    code === 0x7f ||
    code === 0x2028 ||
    code === 0x2029
  );
}

/**
 * The name; throws when it is longer than `MAX_ENTITY_NAME_LENGTH` or holds `"`, `\`, a control
 * character, U+2028 or U+2029.
 */
export function requireEntityName(name: string): string {
  if (name.length > MAX_ENTITY_NAME_LENGTH) {
    throw new Error(
      `The name has ${name.length} characters; a name holds at most ${MAX_ENTITY_NAME_LENGTH}.`,
    );
  }
  if ([...name].some(isUnsafeNameCharacter)) {
    throw new Error('A name cannot hold ", \\, control characters, U+2028 or U+2029.');
  }
  return name;
}

/**
 * The component registered under a full name ("core::Transform"), a short name ("Transform") or
 * a numeric id, or null.
 */
export function resolveComponent(engine: IEngine, nameOrId: string) {
  try {
    return engine.getComponent(nameOrId);
  } catch {
    /* not an exact registered name */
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

/** Returns the entity, or throws when it can't be deleted or moved because of the copy it is in. */
export function requireRearrangeable(engine: IEngine, entity: Entity): Entity {
  if (canRearrange(engine, entity)) return entity;
  throw new Error(
    `Entity ${entity} is a part of a blueprint copy, which has the parts of its blueprint. Unlink the copy in the editor first.`,
  );
}

/** Returns the entity, or throws when it can't get children because it is in a copy. */
export function requireRoomForChildren(engine: IEngine, entity: Entity): Entity {
  if (canHoldChildren(engine, entity)) return entity;
  throw new Error(
    `Entity ${entity} is in a blueprint copy, which has the parts of its blueprint. Add to another entity, or unlink the copy in the editor first.`,
  );
}

/** Throws when a Transform with this `parent` would move a part of a copy, or add to one. */
export function requireTransformParent(engine: IEngine, entity: Entity, parent: unknown): void {
  const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
  if (typeof parent !== 'number' || parent === Transform.getOrNull(entity)?.parent) return;
  requireRearrangeable(engine, entity);
  requireRoomForChildren(engine, parent as Entity);
}
