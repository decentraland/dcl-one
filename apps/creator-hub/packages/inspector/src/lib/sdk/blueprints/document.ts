import type { Entity, IEngine, TransformType } from '@dcl/ecs';
import { getNextId } from '@dcl/asset-packs';

import { pushChild } from '../nodes';
import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { createTokens } from '../smart-item-updates/composite';
import { isEqual } from '../smart-item-updates/merge';
import type { Blueprint } from './blueprint';
import { buildBlueprint } from './create';
import { getChildren, getLinks, getTransforms, getTree } from './links';
import { findOverrides, getNames, readPart, TOP_PART } from './parts';
import { getAt, setAt } from './paths';
import { createNetworkIds, writeCopies, writeValues } from './write-copies';

/** The transforms from the root of a scene down to a copy, which is where its blueprint opens. */
export type Place = Omit<TransformType, 'parent'>[];

/** A blueprint as it is while it is open: ordinary entities, and the part that each one is. */
export type Contents = { top: Entity; parts: Map<Entity, number>; nextPart: number };

export function getPlace(engine: IEngine, top: Entity): Place {
  const Transform = getTransforms(engine);
  const place: Place = [];
  const seen = new Set<Entity>();
  let current: Entity | undefined = top;
  while (current && !seen.has(current)) {
    seen.add(current);
    const transform: ReturnType<typeof Transform.getOrNull> = Transform.getOrNull(current);
    if (!transform) break;
    const { position, rotation, scale } = transform;
    place.unshift(structuredClone({ position, rotation, scale }) as Place[number]);
    current = transform.parent;
  }
  return place;
}

/**
 * Puts the blueprint in an empty engine, where the copy stood. What was above the copy becomes
 * entities that hold it there, which are not among its parts and not in the tree.
 */
export function openContents(engine: IEngine, blueprint: Blueprint, place: Place): Contents {
  const Transform = getTransforms(engine);
  const Names = getNames(engine);
  let parent = engine.RootEntity;
  for (const transform of place.slice(0, -1)) {
    const holder = engine.addEntity();
    Transform.create(holder, { ...transform, parent });
    // The renderer makes an entity once it has a name.
    Names.create(holder, { value: 'Holder' });
    parent = holder;
  }
  const top = engine.addEntity();
  const { position, rotation } = place.at(-1) ?? {};
  Transform.create(top, { parent, position, rotation });
  Names.create(top, { value: blueprint.name });
  const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  const value = pushChild(engine, engine.RootEntity, top).map(node =>
    node.entity === top ? { ...node, open: true } : node,
  );
  Nodes.createOrReplace(engine.RootEntity, { value });
  const contents: Contents = { top, parts: new Map(), nextPart: 0 };
  writeContents(engine, contents, blueprint);
  return contents;
}

/** Makes the open entities what the blueprint is. The ones whose part is still there stay. */
export function writeContents(engine: IEngine, contents: Contents, blueprint: Blueprint): void {
  const { top } = contents;
  const parts = [...contents.parts].map(([entity, part]) => ({ part, entity }));
  const link = parts.length ? { parts, overrides: [] } : null;
  writeCopies(engine, [{ top, blueprint, link }]);

  const Links = getLinks(engine);
  const Names = getNames(engine);
  contents.parts.clear();
  for (const { part, entity } of Links.get(top).parts) {
    contents.parts.set(entity as Entity, part);
    // A copy gets names that its scene has free. The original keeps its own.
    const name = part === TOP_PART ? blueprint.name : blueprint.parts.get(part)!.name;
    Names.createOrReplace(entity as Entity, { value: name });
  }
  Links.deleteFrom(top);
  contents.nextPart = Math.max(contents.nextPart, blueprint.nextPart);
}

/**
 * Gives the open entities the values that changed from one version of their blueprint to the next.
 * What else was edited stays, and so does another value of the same property unless `isForced`.
 */
export function mergeContents(
  engine: IEngine,
  contents: Contents,
  from: Blueprint,
  to: Blueprint,
  { isForced }: { isForced: boolean },
): void {
  // Values can refer to parts, so they don't fit without the parts of their version.
  if (!isEqual([...from.parts.keys()], [...to.parts.keys()])) return;
  const Names = getNames(engine);
  const Transform = getTransforms(engine);
  const entities = new Map(
    [...contents.parts]
      .filter(([entity]) => Transform.has(entity))
      .map(([entity, part]) => [part, entity]),
  );
  const tokens = createTokens(engine, entities, () => getNextId(engine));
  const getNetworkId = createNetworkIds(engine);
  for (const [part, before] of from.parts) {
    const entity = entities.get(part);
    if (entity === undefined) continue;
    const after = to.parts.get(part)!;
    const mine = readPart(engine, part, entity, tokens);
    const values = new Map(mine);
    for (const { component, path } of findOverrides(part, before.values, after.values)) {
      const isEdited = !isEqual(
        getAt(mine.get(component), path),
        getAt(before.values.get(component), path),
      );
      if (isEdited && !isForced) continue;
      const next = setAt(values.get(component), path, getAt(after.values.get(component), path));
      if (!next) continue;
      if (next.value === undefined) values.delete(component);
      else values.set(component, next.value);
    }
    writeValues(engine, entity, values, mine, tokens, getNetworkId);

    if (part === TOP_PART || before.name === after.name) continue;
    if (isForced || Names.get(entity).value === before.name) {
      Names.createOrReplace(entity, { value: after.name });
    }
  }
}

/** The blueprint as its entities are now. New ones get the next numbers, which they then keep. */
export function buildContents(
  engine: IEngine,
  contents: Contents,
  { id, path }: Pick<Blueprint, 'id' | 'path'>,
) {
  const { top, parts } = contents;
  const entities = new Map<number, Entity>();
  for (const entity of getTree(getChildren(engine), top)) {
    if (!parts.has(entity)) parts.set(entity, contents.nextPart++);
    entities.set(parts.get(entity)!, entity);
  }
  const name = getNames(engine).getOrNull(top)?.value || 'Blueprint';
  return buildBlueprint(
    engine,
    { entities, group: null },
    { id, name, path, nextPart: contents.nextPart },
  );
}
