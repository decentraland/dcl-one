import { STAGE_DEPTH } from '@dcl/inspector-bevy-protocol';
import type { Entity, IEngine, IEntityContainer, TransformType } from '@dcl/ecs';
import { Transform as TransformEngine } from '@dcl/ecs';
import { createEntityContainer } from '@dcl/ecs/dist/engine/entity';

/**
 * The entities that are on screen without being in the scene: the parts of the blueprints open in
 * tabs. One engine draws them together with the scene, so no number can be in both. They get the
 * upper half of the numbers, which only a scene with over 32,000 entities reaches.
 */
const FIRST = 0x8000;
const LAST = 0xfffe;
const NUMBER_MASK = 0xffff;
const LAST_VERSION = 0xffff;

/** Holds what is out of view, in the Bevy engine only. */
export const PARKED = 0xffff as Entity;

/** An open blueprint is drawn far below the scene, in the Bevy engine only. */
export function lowerStage<T extends { position?: TransformType['position']; parent?: unknown }>(
  entity: Entity,
  transform: T,
): T {
  if (transform.parent || !isStaged(entity)) return transform;
  const { x, y, z } = transform.position ?? { x: 0, y: 0, z: 0 };
  return { ...transform, position: { x, y: y - STAGE_DEPTH, z } };
}

const getNumber = (entity: Entity) => (entity as number) & NUMBER_MASK;

let next = FIRST;
/** Given back, with the version that each can have next: an engine never takes one twice. */
const free: Entity[] = [];

/** Whether it is on the stage, or was. */
export const isStaged = (entity: Entity): boolean => {
  const number = getNumber(entity);
  return number >= FIRST && number < next;
};

export const isSceneEntity = (entity: Entity): boolean => !isStaged(entity);

function allocate(): Entity {
  const known = free.shift();
  if (known !== undefined) return known;
  if (next > LAST) throw new Error('Too much is open. Close a blueprint and try again');
  return next++ as Entity;
}

/** Gives the numbers back, once nothing draws their entities any more. */
export function releaseStaged(entities: Iterable<Entity>): void {
  for (const entity of entities) {
    const version = (entity as number) >>> 16;
    if (version >= LAST_VERSION) continue;
    free.push(((((version + 1) << 16) | getNumber(entity)) >>> 0) as Entity);
  }
}

/** Whether the scene leaves the upper half of the numbers alone. */
export function canStage(engine: IEngine): boolean {
  const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
  for (const [entity] of engine.getEntitiesWith(Transform)) {
    if (getNumber(entity) >= FIRST) return false;
  }
  return true;
}

/** Gives every new entity of an engine a number of the stage. `onAdd` is told of each. */
export function createStageContainer(onAdd: (entity: Entity) => void): IEntityContainer {
  const inner = createEntityContainer();
  return {
    ...inner,
    generateEntity() {
      const entity = allocate();
      inner.updateUsedEntity(entity);
      onAdd(entity);
      return entity;
    },
  };
}

/** The entity that holds everything in the engine of an open blueprint. */
const tops = new WeakMap<IEngine, Entity>();

export const setTop = (engine: IEngine, top: Entity) => void tops.set(engine, top);
/** The top of what the engine holds, or undefined for the scene. */
export const getTop = (engine: IEngine) => tops.get(engine);
export const isTop = (engine: IEngine, entity: Entity) => tops.get(engine) === entity;
