import type { Entity, IEngine, TransformType } from '@dcl/ecs';
import { ComponentName, getNextId } from '@dcl/asset-packs';
import { Quaternion, Vector3 } from '@dcl/ecs-math';
import { Matrix } from '@dcl/ecs-math/dist/Matrix';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import { getWorldMatrix } from '../../logic/math';
import type { BlueprintInstanceComponent, EditorComponents, Node } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { isRoot, pushChild, removeChild } from '../nodes';
import type { EntityValues } from '../smart-item-updates/composite';
import { createTokens } from '../smart-item-updates/composite';
import type { Json } from '../smart-item-updates/merge';
import type { Blueprint } from './blueprint';
import { saveBlueprint } from './blueprint';
import { findCopy } from './copies';
import { FIRST_PART } from './format';
import { getChildren, getLinks, getTransforms, getTree } from './links';
import { findOverrides, getNames, readPart, TOP_PART } from './parts';
import { createNamer, defineComponents, writeValues } from './write-copies';

/** A new entity to hold the chosen ones, which stay where they are in the world. */
type Group = {
  parent: Entity;
  position: Vector3.MutableVector3;
  places: Map<Entity, TransformType>;
};

/** What becomes a blueprint: the entity of each part, or for the top a group still to be made. */
export type Selection = { entities: Map<number, Entity>; group: Group | null };

function planGroup(engine: IEngine, tops: readonly Entity[]): Group {
  const Transform = getTransforms(engine);
  const parents = new Set(
    tops.map(top => (Transform.get(top).parent ?? engine.RootEntity) as Entity),
  );
  const [first] = parents;
  const parent = parents.size === 1 ? first : engine.RootEntity;
  const toLocal = Matrix.invert(getWorldMatrix(parent, Transform));
  const locals = tops.map(top => Matrix.multiply(getWorldMatrix(top, Transform), toLocal));
  const position = Vector3.scale(
    locals.reduce((sum, local) => Vector3.add(sum, Matrix.getTranslation(local)), Vector3.Zero()),
    1 / tops.length,
  );
  const places = new Map<Entity, TransformType>();
  tops.forEach((top, index) => {
    const place = {
      position: Vector3.create(),
      rotation: Quaternion.create(),
      scale: Vector3.create(),
    };
    if (!Matrix.decompose(locals[index], place.scale, place.rotation, place.position)) {
      Object.assign(place, structuredClone(Transform.get(top)));
    }
    places.set(top, { ...place, position: Vector3.subtract(place.position, position) });
  });
  return { parent, position, places };
}

/** Why the entities can't become a blueprint, or null when they can. */
export function findCreateProblem(engine: IEngine, chosen: readonly Entity[]): string | null {
  if (!chosen.length || chosen.some(isRoot)) return 'Choose the entities to make a blueprint of';
  const Transform = getTransforms(engine);
  for (const entity of chosen) {
    if (!Transform.has(entity)) return 'An entity needs a position to be in a blueprint';
    const copy = findCopy(engine, entity);
    if (copy && copy.top !== entity) return 'A part of a blueprint can’t become another blueprint';
  }
  return null;
}

/** The chosen entities that are not inside another one, and all with what is in them. */
function gatherTrees(engine: IEngine, chosen: readonly Entity[]) {
  const children = getChildren(engine);
  const below = new Set(chosen.flatMap(top => getTree(children, top).slice(1)));
  const tops = chosen.filter(entity => !below.has(entity));
  return { tops, all: tops.flatMap(top => getTree(children, top)) };
}

const numberParts = (entities: readonly Entity[], first: number) =>
  new Map(entities.map((entity, index) => [first + index, entity]));

/** The parts that the chosen entities would make under a new top. */
export function selectGroup(engine: IEngine, chosen: readonly Entity[]) {
  const { tops, all } = gatherTrees(engine, chosen);
  return { entities: numberParts(all, TOP_PART + 1), group: planGroup(engine, tops) };
}

/** The parts that the chosen entities would make, numbered from the top down. */
export function selectParts(engine: IEngine, chosen: readonly Entity[]): Selection {
  const { tops, all } = gatherTrees(engine, chosen);
  // The top holds the link of the copy, so it can't be a copy of something else as well.
  const isSingle = tops.length === 1 && !getLinks(engine).has(tops[0]);
  return isSingle
    ? { entities: numberParts(all, TOP_PART), group: null }
    : selectGroup(engine, tops);
}

const OUTSIDE = '{outside}';

/** Components that work without their entity. The others need a number, and 0 is no entity. */
const OPTIONAL_REFERENCES: ReadonlySet<string> = new Set([
  CoreComponents.BILLBOARD,
  CoreComponents.VIRTUAL_CAMERA,
  'core::MainCamera',
]);

/** The value without what it names outside the blueprint, which other scenes don't have. */
function clearOutside(component: string, value: Json): Json {
  const clear = (item: Json): Json => {
    if (item === OUTSIDE) return OPTIONAL_REFERENCES.has(component) ? undefined : 0;
    if (Array.isArray(item)) return item.map(clear);
    if (typeof item !== 'object' || item === null) return item;
    return Object.fromEntries(
      Object.entries(item)
        .map(([key, entry]) => [key, clear(entry)] as const)
        .filter(([, entry]) => entry !== undefined),
    );
  };
  const cleared = clear(value);
  if (component !== ComponentName.TRIGGERS) return cleared;
  // Triggers name actions and states by id, and the ids of the blueprint's own are tokens here.
  const isInside = ({ id }: { id?: unknown }) => typeof id !== 'number';
  const { value: triggers } = cleared as {
    value: { actions: { id?: unknown }[]; conditions?: { id?: unknown }[] }[];
  };
  return {
    value: triggers.map(trigger => ({
      ...trigger,
      actions: trigger.actions.filter(isInside),
      ...(trigger.conditions && { conditions: trigger.conditions.filter(isInside) }),
    })),
  };
}

/** The values of a part as a blueprint can hold them. */
export function readForBlueprint(
  engine: IEngine,
  entities: Map<number, Entity>,
): (part: number) => EntityValues {
  const tokens = createTokens(engine, entities, undefined, entity =>
    (entity as number) >= FIRST_PART ? OUTSIDE : undefined,
  );
  return part =>
    new Map(
      [...readPart(engine, part, entities.get(part)!, tokens)].map(([component, value]) => [
        component,
        clearOutside(component, value),
      ]),
    );
}

/** The blueprint and its file. The scene stays as it is. */
export function buildBlueprint(
  engine: IEngine,
  { entities, group }: Selection,
  {
    id,
    name,
    path,
    nextPart = 0,
  }: Pick<Blueprint, 'id' | 'name' | 'path'> & Partial<Pick<Blueprint, 'nextPart'>>,
) {
  const { engine: own } = createEngineContext();
  defineComponents(own, engine);
  const Transform = getTransforms(own);
  const Names = getNames(own);
  const parts = new Map([...entities].map(([part, entity]) => [entity, part]));
  const children = getChildren(engine);
  const nodes: Node[] = [{ entity: own.RootEntity, children: [TOP_PART as Entity] }];

  if (group) {
    Transform.create(TOP_PART as Entity);
    Names.create(TOP_PART as Entity, { value: name });
    nodes.push({
      entity: TOP_PART as Entity,
      children: [...group.places.keys()].map(entity => parts.get(entity) as Entity),
    });
  }
  const read = readForBlueprint(engine, entities);
  const values = new Map([...entities.keys()].map(part => [part, read(part)]));
  for (const [part, entity] of entities) {
    const parent = parts.get((getTransforms(engine).get(entity).parent ?? 0) as Entity);
    const isTop = part === TOP_PART;
    Transform.create(part as Entity, {
      parent: (isTop ? 0 : (parent ?? TOP_PART)) as Entity,
    });
    const own = getNames(engine).getOrNull(entity)?.value;
    Names.create(part as Entity, { value: isTop ? name : (own ?? `${name}_${part}`) });
    nodes.push({
      entity: part as Entity,
      children: (children.get(entity) ?? []).map(child => parts.get(child) as Entity),
    });
  }
  const tokens = createTokens(
    own,
    new Map([TOP_PART, ...entities.keys()].map(part => [part, part as Entity])),
    () => getNextId(own),
  );
  for (const [part, value] of values) {
    writeValues(own, part as Entity, value, new Map(), tokens, () => 0 as Entity);
    const place = group?.places.get(entities.get(part)!);
    if (place) Object.assign(Transform.getMutable(part as Entity), toPlace(place));
  }
  const Nodes = own.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  Nodes.createOrReplace(own.RootEntity, { value: nodes });
  return saveBlueprint({
    id,
    name,
    path,
    nextPart: Math.max(nextPart, TOP_PART + 1, ...[...entities.keys()].map(part => part + 1)),
    engine: own,
  });
}

const toPlace = ({ position, rotation, scale }: TransformType) => ({ position, rotation, scale });

/** Makes the entities the first copy of their blueprint. The caller dispatches. */
export function linkSelection(
  engine: IEngine,
  { entities, group }: Selection,
  blueprint: Blueprint,
): Entity {
  const Transform = getTransforms(engine);
  const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  const all = new Map(entities);
  if (group) {
    const top = engine.addEntity();
    getNames(engine).create(top, { value: createNamer(engine)(blueprint.name) });
    Transform.create(top, { parent: group.parent, position: group.position });
    Nodes.createOrReplace(engine.RootEntity, { value: pushChild(engine, group.parent, top) });
    for (const [entity, place] of group.places) {
      const parent = (Transform.get(entity).parent ?? engine.RootEntity) as Entity;
      Nodes.createOrReplace(engine.RootEntity, { value: removeChild(engine, parent, entity) });
      Nodes.createOrReplace(engine.RootEntity, { value: pushChild(engine, top, entity) });
      Transform.createOrReplace(entity, { ...toPlace(place), parent: top });
    }
    all.set(TOP_PART, top);
  }
  const tokens = createTokens(engine, all);
  const link: BlueprintInstanceComponent = {
    blueprint: blueprint.id,
    revision: blueprint.revision,
    parts: [...blueprint.parts.keys()].map(part => ({ part, entity: all.get(part)! })),
    // What a part names outside the blueprint is left out of it, and stays on this copy.
    overrides: [...blueprint.parts].flatMap(([part, { values }]) =>
      findOverrides(part, values, readPart(engine, part, all.get(part)!, tokens)),
    ),
  };
  const top = all.get(TOP_PART)!;
  getLinks(engine).createOrReplace(top, link);
  return top;
}
