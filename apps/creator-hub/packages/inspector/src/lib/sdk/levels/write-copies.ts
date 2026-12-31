import type { Entity, IEngine } from '@dcl/ecs';
import { getNextId } from '@dcl/asset-packs';

import type { EditorComponents, LevelInstanceComponent, Node, SdkComponents } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { createEnumEntityId } from '../enum-entity';
import { getNodes, toNode } from '../nodes';
import { getSuffixDigits } from '../operations/add-child';
import { syncPlatformTween } from '../operations/platform-tween';
import type { EntityValues, Tokens } from '../smart-item-updates/composite';
import { createTokens } from '../smart-item-updates/composite';
import { isEqual } from '../smart-item-updates/merge';
import type { Level, Part } from './level';
import type { Link } from './links';
import { getLinks, getTransforms, toEntityMap } from './links';
import { getLwwComponent, getNames, isSameName, isValue, NAME, readPart, TOP_PART } from './parts';
import { getAt, setAt } from './paths';

export type CopyToWrite = {
  top: Entity;
  level: Level;
  /** Null for a copy whose top was only just made. */
  link: Pick<Link, 'parts' | 'overrides'> | null;
};

/** Gives out names that no entity has yet, as the editor does for one: `door`, `door_2`. */
export function createNamer(engine: IEngine) {
  const last = new Map<string, number>();
  const split = (name: string): [string, number] => {
    const digits = getSuffixDigits(name);
    return digits === -1 ? [name, 1] : [name.slice(0, name.lastIndexOf('_')), digits];
  };
  for (const [, { value }] of engine.getEntitiesWith(getNames(engine))) {
    const [base, digits] = split(value.toLowerCase());
    last.set(base, Math.max(last.get(base) ?? 1, digits));
  }
  return (name: string) => {
    const [base] = split(name);
    const key = base.toLowerCase();
    const count = last.has(key) ? last.get(key)! + 1 : 1;
    last.set(key, count);
    return count === 1 ? base : `${base}_${count}`;
  };
}

/** Gives out ids for entities that are kept in sync, which no other has yet. */
export function createNetworkIds(engine: IEngine): () => Entity {
  const { getNextEnumEntityId } = createEnumEntityId(engine);
  let id: Entity | undefined;
  return () => (id = id === undefined ? getNextEnumEntityId() : ((id + 1) as Entity));
}

export function deleteEntity(engine: IEngine, entity: Entity) {
  for (const { componentName } of engine.componentsIter()) {
    const component = getLwwComponent(engine, componentName);
    if (component?.has(entity) && 'deleteFrom' in component) component.deleteFrom(entity);
  }
}

/** The values a part gets: the level's, with the copy's own where it changed them. */
function mergePart(
  part: number,
  { values }: Part,
  mine: EntityValues | undefined,
  overrides: Link['overrides'],
): { values: EntityValues; kept: LevelInstanceComponent['overrides'] } {
  const merged = new Map(values);
  const kept: LevelInstanceComponent['overrides'] = [];
  for (const { component, path } of overrides) {
    const next = setAt(merged.get(component), [...path], getAt(mine?.get(component), [...path]));
    if (!next) continue;
    if (next.value === undefined) merged.delete(component);
    else merged.set(component, next.value);
    kept.push({ part, component, path: [...path] });
  }
  return { values: merged, kept };
}

export function writeValues(
  engine: IEngine,
  entity: Entity,
  values: EntityValues,
  current: EntityValues,
  tokens: Tokens,
  getNetworkId: () => Entity,
) {
  const NetworkEntity = engine.getComponent(
    CoreComponents.NETWORK_ENTITY,
  ) as SdkComponents['NetworkEntity'];
  for (const name of new Set([...current.keys(), ...values.keys()])) {
    if (isEqual(values.get(name), current.get(name))) continue;
    // An edit in place of this one must not reach the level, or its other copies.
    const value = structuredClone(values.get(name));
    const isSync = name === CoreComponents.SYNC_COMPONENTS;
    if (value === undefined) {
      getLwwComponent(engine, name)?.deleteFrom(entity);
      if (isSync) NetworkEntity.deleteFrom(entity);
      continue;
    }
    if (name === CoreComponents.TRANSFORM) {
      Object.assign(getTransforms(engine).getMutable(entity), value);
      continue;
    }
    getLwwComponent(engine, name)?.createOrReplace(entity, tokens.write(name, value));
    if (isSync && !NetworkEntity.has(entity)) {
      NetworkEntity.create(entity, { entityId: getNetworkId(), networkId: 0 });
    }
  }
}

/** Defines the custom components that only `other` has so far. */
export function defineComponents(engine: IEngine, other: IEngine) {
  for (const { componentName, schema } of other.componentsIter()) {
    if (!isValue(componentName) || engine.getComponentOrNull(componentName)) continue;
    engine.defineComponentFromSchema(componentName, schema);
  }
}

/**
 * Makes each copy what its level is now, except for its overrides. Entities that stay keep
 * their numbers. The caller dispatches. Returns how many overrides had nothing to apply to.
 */
export function writeCopies(
  engine: IEngine,
  copies: readonly CopyToWrite[],
  addEntity: (top: Entity, part: number) => Entity = () => engine.addEntity(),
): number {
  const Transform = getTransforms(engine);
  const Names = getNames(engine);
  const Links = getLinks(engine);
  const getName = createNamer(engine);
  const getNetworkId = createNetworkIds(engine);

  const nodes = new Map<Entity, Node>(getNodes(engine).map(node => [node.entity, toNode(node)]));
  const removed = new Set<Entity>();
  let dropped = 0;

  for (const { top, level, link } of copies) {
    defineComponents(engine, level.engine);
    const own = link ? toEntityMap(link) : new Map<number, Entity>();
    own.set(TOP_PART, top);
    for (const [part, entity] of own) {
      if (level.parts.has(part) && Transform.has(entity)) continue;
      own.delete(part);
      if (!Transform.has(entity)) continue;
      deleteEntity(engine, entity);
      removed.add(entity);
    }

    const readTokens = createTokens(engine, own);
    const current = new Map(
      [...own].map(([part, entity]) => [part, readPart(engine, part, entity, readTokens)]),
    );
    const entities = new Map<number, Entity>();
    for (const [part, { parent }] of level.parts) {
      const entity = own.get(part) ?? addEntity(top, part);
      entities.set(part, entity);
      if (parent === null) continue;
      const parentEntity = entities.get(parent)!;
      if (!Transform.has(entity)) Transform.create(entity, { parent: parentEntity });
      else if (Transform.get(entity).parent !== parentEntity) {
        Transform.getMutable(entity).parent = parentEntity;
      }
    }

    const tokens = createTokens(engine, entities, () => getNextId(engine));
    const overrides: LevelInstanceComponent['overrides'] = [];
    for (const [part, definition] of level.parts) {
      const entity = entities.get(part)!;
      const ownOverrides = (link?.overrides ?? []).filter(override => override.part === part);
      const ofName = ownOverrides.find(({ component }) => component === NAME);
      const name = Names.getOrNull(entity)?.value;
      const keepsName =
        name !== undefined &&
        (part === TOP_PART || ofName !== undefined || isSameName(name, definition.name));
      if (!keepsName) Names.createOrReplace(entity, { value: getName(definition.name) });
      if (ofName) overrides.push({ part, component: NAME, path: [] });

      const mine = own.has(part) ? current.get(part) : undefined;
      const others = ownOverrides.filter(override => override !== ofName);
      const merged = mergePart(part, definition, mine, mine ? others : []);
      overrides.push(...merged.kept);
      writeValues(engine, entity, merged.values, mine ?? new Map(), tokens, getNetworkId);
      if (part === TOP_PART) syncPlatformTween(engine, entity);
      nodes.set(entity, {
        ...nodes.get(entity),
        entity,
        children: definition.children.map(child => entities.get(child)!),
      });
    }

    const value: LevelInstanceComponent = {
      level: level.id,
      revision: level.revision,
      parts: [...entities].map(([part, entity]) => ({ part, entity })),
      overrides,
    };
    dropped += (link?.overrides.length ?? 0) - overrides.length;
    if (!isEqual(value, Links.getOrNull(top))) Links.createOrReplace(top, value);
  }

  const kept = [...nodes.values()]
    .filter(({ entity }) => !removed.has(entity))
    .map(node => ({ ...node, children: node.children.filter(child => !removed.has(child)) }));
  const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  if (!isEqual(kept, getNodes(engine))) Nodes.createOrReplace(engine.RootEntity, { value: kept });
  return dropped;
}
