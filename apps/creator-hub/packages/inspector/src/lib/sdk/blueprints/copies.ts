import type { Entity, IEngine } from '@dcl/ecs';

import type { Blueprint } from './blueprint';
import type { Link } from './parts';
import { getChildren, getLinks, getTransforms, getTree, toEntityMap } from './parts';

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

/** The parts under another entity than in `version`, the blueprint as the copy was made from it. */
export function findMovedParts(
  engine: IEngine,
  { link }: Copy,
  version: Blueprint,
): { part: number; entity: Entity; parent: Entity }[] {
  const Transform = getTransforms(engine);
  const entities = toEntityMap(link);
  return [...version.parts].flatMap(([part, { parent: above }]) => {
    const entity = entities.get(part);
    const parent = above === null ? undefined : entities.get(above);
    if (entity === undefined || parent === undefined) return [];
    if (!Transform.has(entity) || !Transform.has(parent)) return [];
    return Transform.get(entity).parent === parent ? [] : [{ part, entity, parent }];
  });
}

/**
 * Whether the copy still has its parts, where they were, and nothing else. An editor without
 * blueprints lets the creator add, delete and move them. Moves inside the copy only show when the
 * version it was made from is known.
 */
export function isIntact(
  engine: IEngine,
  copy: Copy,
  version: Blueprint | undefined,
  children = getChildren(engine),
): boolean {
  const { top, link } = copy;
  if (!getTransforms(engine).has(top)) return false;
  const entities = new Set(link.parts.map(({ entity }) => entity as Entity));
  const tree = getTree(children, top);
  return (
    tree.length === entities.size &&
    tree.every(entity => entities.has(entity)) &&
    (!version || !findMovedParts(engine, copy, version).length)
  );
}

/** Whether the parts of the scene can change: a copy has the ones of its blueprint. */
export const isInsideCopy = (engine: IEngine, entity: Entity) => {
  const copy = findCopy(engine, entity);
  return copy !== null && copy.top !== entity;
};
