import type { Entity, IEngine } from '@dcl/ecs';

import type { Blueprint } from './blueprint';
import type { Copy } from './copies';
import { findCopy } from './copies';
import { getLinks } from './links';
import { getNames, TOP_PART } from './parts';

/** What the tree shows of an entity that belongs to a copy. */
export type CopyRow = {
  /** Whether the entity is the copy itself, or one of its parts. */
  isCopy: boolean;
  /** How many of its values are its own. For a copy, those of all its parts. */
  changes: number;
};

/** The copies in an engine, read once for everything that shows them. */
export type Overview = {
  rows: ReadonlyMap<Entity, CopyRow>;
  /** By the id of their blueprint, the copies that are not inside another. */
  copies: ReadonlyMap<string, readonly Copy[]>;
  /** By the id of a blueprint, how many of its copies are inside copies of which others. */
  inside: ReadonlyMap<string, ReadonlyMap<string, number>>;
};

export const EMPTY_OVERVIEW: Overview = { rows: new Map(), copies: new Map(), inside: new Map() };

export function readOverview(engine: IEngine): Overview {
  const rows = new Map<Entity, CopyRow>();
  const copies = new Map<string, Copy[]>();
  const inside = new Map<string, Map<string, number>>();
  for (const [entity, link] of engine.getEntitiesWith(getLinks(engine))) {
    const around = findCopy(engine, entity);
    if (around && around.top !== entity) {
      const counts = inside.get(link.blueprint) ?? new Map<string, number>();
      counts.set(around.link.blueprint, (counts.get(around.link.blueprint) ?? 0) + 1);
      inside.set(link.blueprint, counts);
      continue;
    }
    const others = copies.get(link.blueprint);
    if (others) others.push({ top: entity, link });
    else copies.set(link.blueprint, [{ top: entity, link }]);
    const changes = new Map<number, number>();
    for (const { part } of link.overrides) changes.set(part, (changes.get(part) ?? 0) + 1);
    for (const { part, entity } of link.parts) {
      rows.set(entity as Entity, { isCopy: false, changes: changes.get(part) ?? 0 });
    }
    rows.set(entity, { isCopy: true, changes: link.overrides.length });
  }
  return { rows, copies, inside };
}

/** How many copies follow a blueprint: the ones on their own and the ones inside others. */
export const countCopies = ({ copies, inside }: Overview, id: string): number =>
  [...(inside.get(id)?.values() ?? [])].reduce(
    (sum, count) => sum + count,
    copies.get(id)?.length ?? 0,
  );

/** The names of what is in a blueprint. One inside it counts as one part. */
export function getPartNames({ engine, parts }: Pick<Blueprint, 'engine' | 'parts'>): string[] {
  if (parts.size === 1) return [parts.get(TOP_PART)?.name ?? ''];
  const Names = getNames(engine);
  return [...parts.keys()].flatMap(part => {
    const entity = part as Entity;
    const around = part === TOP_PART ? null : findCopy(engine, entity);
    const isInside = around !== null && around.top !== entity;
    return part === TOP_PART || isInside ? [] : [Names.getOrNull(entity)?.value ?? ''];
  });
}
