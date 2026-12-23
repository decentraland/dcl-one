import type { Entity, IEngine } from '@dcl/ecs';

import type { Link } from './parts';
import { getChildren, getLinks, getTransforms, getTree } from './parts';

export type Copy = { top: Entity; link: Link };

/** The entity and each one above it, up to the scene's root. */
function* walkUp(engine: IEngine, entity: Entity): Iterable<Entity> {
  const Transform = getTransforms(engine);
  const seen = new Set<Entity>();
  for (
    let current: Entity | undefined = entity;
    current && !seen.has(current);
    current = Transform.getOrNull(current)?.parent
  ) {
    seen.add(current);
    yield current;
  }
}

/** The copy an entity belongs to. For a copy inside a copy that is the one around both. */
export function findCopy(engine: IEngine, entity: Entity): Copy | null {
  const Links = getLinks(engine);
  let copy: Copy | null = null;
  for (const top of walkUp(engine, entity)) {
    const link = Links.getOrNull(top);
    if (link) copy = { top, link };
  }
  return copy;
}

/** Every copy that is not inside another. */
export function findCopies(engine: IEngine): Copy[] {
  return [...engine.getEntitiesWith(getLinks(engine))]
    .filter(([top]) => findCopy(engine, top)?.top === top)
    .map(([top, link]) => ({ top, link }));
}

export const getPart = ({ parts }: Link, entity: Entity): number | undefined =>
  parts.find(item => item.entity === entity)?.part;

/**
 * Whether the copy still has its parts and nothing else. An editor without blueprints lets the
 * creator add, delete and move them.
 */
export function isIntact(
  engine: IEngine,
  { top, link }: Copy,
  children = getChildren(engine),
): boolean {
  const entities = new Set(link.parts.map(({ entity }) => entity as Entity));
  const tree = getTree(children, top);
  return tree.length === entities.size && tree.every(entity => entities.has(entity));
}

/** Whether the parts of the scene can change: a copy has the ones of its blueprint. */
export const isInsideCopy = (engine: IEngine, entity: Entity) => {
  const copy = findCopy(engine, entity);
  return copy !== null && copy.top !== entity;
};
