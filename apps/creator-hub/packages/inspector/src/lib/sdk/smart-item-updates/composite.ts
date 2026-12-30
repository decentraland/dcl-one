import type {
  ComponentDefinition,
  Entity,
  IEngine,
  LastWriteWinElementSetComponentDefinition,
} from '@dcl/ecs';
import { Name as NameEngine, Transform as TransformEngine } from '@dcl/ecs';
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer';
import type { AssetComposite } from '@dcl/asset-packs';
import {
  COMPONENTS_WITH_ID,
  ComponentName,
  mapEntityReferences,
  readMethodInputs,
} from '@dcl/asset-packs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import { CoreComponents, EditorComponentNames } from '../components';
import { createEnumEntityId } from '../enum-entity';
import { addAsset } from '../operations/add-asset';
import { getSuffixDigits } from '../operations/add-child';
import { ROOT } from '../tree';
import type { Json } from './merge';

/** Component values of one entity, by component name, with ids and entities as tokens. */
export type EntityValues = Map<string, Json>;

/** An item of a scene: its entities by their id in the item's composite. */
export type ItemEntities = Map<number, Entity>;

type AnyComponent = LastWriteWinElementSetComponentDefinition<any>;

// State of the editor or of the scene as a whole, which some old composites carry by mistake, and
// what the update handles on its own.
const IGNORED_COMPONENTS: ReadonlySet<string> = new Set([
  NameEngine.componentName,
  CoreComponents.NETWORK_ENTITY,
  EditorComponentNames.Selection,
  EditorComponentNames.Nodes,
  EditorComponentNames.TransformConfig,
  EditorComponentNames.Hide,
  EditorComponentNames.Lock,
  EditorComponentNames.Ground,
  EditorComponentNames.Tile,
  EditorComponentNames.CustomAsset,
  EditorComponentNames.SmartItem,
  EditorComponentNames.BlueprintInstance,
  EditorComponentNames.InspectorUIState,
  ComponentName.ACTION_TYPES,
  ComponentName.COUNTER,
  'core-schema::Tags',
  'composite::root',
]);

const isIgnored = (name: string) =>
  IGNORED_COMPONENTS.has(name) || name.startsWith('inspector::SceneMetadata');

/** The composite without what never belonged to the item. */
export function cleanComposite(composite: AssetComposite): AssetComposite {
  const kept = composite.components.filter(
    ({ name }) => name === NameEngine.componentName || !isIgnored(name),
  );
  const owned = new Set(
    kept
      .filter(({ name }) => name !== NameEngine.componentName)
      .flatMap(({ data }) => Object.keys(data)),
  );
  return {
    ...composite,
    components: kept.map(component =>
      component.name === NameEngine.componentName
        ? {
            ...component,
            data: Object.fromEntries(
              Object.entries(component.data).filter(([id]) => owned.has(id)),
            ),
          }
        : component,
    ),
  };
}

export type CompositeEntity = {
  id: number;
  parent: number | null;
  name: string | undefined;
  /** Its own components, without Transform and Name. */
  components: string[];
  model: string | undefined;
};

/** The entities of an item's composite, each after its parent. */
export function readEntities(composite: AssetComposite): CompositeEntity[] {
  const entities = new Map<number, CompositeEntity>();
  const entityOf = (id: number) => {
    let entity = entities.get(id);
    if (!entity) {
      entity = { id, parent: null, name: undefined, components: [], model: undefined };
      entities.set(id, entity);
    }
    return entity;
  };
  for (const { name, data } of composite.components) {
    for (const [id, { json }] of Object.entries(data)) {
      const entity = entityOf(Number(id));
      if (name === CoreComponents.TRANSFORM) {
        if (typeof json.parent === 'number') entity.parent = entityOf(json.parent).id;
      } else if (name === NameEngine.componentName) {
        entity.name = json.value;
      } else {
        entity.components.push(name);
        if (typeof json.src === 'string') entity.model = fileName(json.src);
      }
    }
  }
  const sorted: CompositeEntity[] = [];
  const visit = (parent: number | null) => {
    for (const entity of entities.values()) {
      if (entity.parent !== parent || sorted.includes(entity)) continue;
      sorted.push(entity);
      visit(entity.id);
    }
  };
  visit(null);
  return sorted;
}

const fileName = (path: string) => path.split('/').pop();

export const withoutSuffix = (name: string) =>
  (getSuffixDigits(name) === -1 ? name : name.slice(0, name.lastIndexOf('_'))).toLowerCase();

const component = (engine: IEngine, name: string) =>
  engine.getComponentOrNull(name) as AnyComponent | null;

function childrenOf(engine: IEngine): Map<Entity, Entity[]> {
  const Transform = engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
  const children = new Map<Entity, Entity[]>();
  for (const [entity, { parent }] of engine.getEntitiesWith(Transform)) {
    const siblings = children.get((parent ?? ROOT) as Entity) ?? [];
    siblings.push(entity);
    children.set((parent ?? ROOT) as Entity, siblings);
  }
  return children;
}

/**
 * Pairs the entities of an item's composite with the ones a placed item has, going down from
 * `root`. A child is recognised by its name, then by its model, then by being the only one left
 * with the same components. A child the creator deleted or moved out of the item is left out.
 */
export function matchEntities(
  engine: IEngine,
  composite: AssetComposite,
  root: Entity,
): ItemEntities {
  const Name = engine.getComponent(NameEngine.componentName) as typeof NameEngine;
  const children = childrenOf(engine);
  const matched: ItemEntities = new Map();
  const taken = new Set<Entity>([root]);
  const nameOf = (entity: Entity) => Name.getOrNull(entity)?.value ?? '';
  const modelOf = (entity: Entity) => {
    const src =
      component(engine, CoreComponents.GLTF_CONTAINER)?.getOrNull(entity)?.src ??
      component(engine, ComponentName.PLACEHOLDER)?.getOrNull(entity)?.src;
    return typeof src === 'string' ? fileName(src) : undefined;
  };

  for (const entry of readEntities(composite)) {
    if (entry.parent === null) {
      matched.set(entry.id, root);
      continue;
    }
    const parent = matched.get(entry.parent);
    if (parent === undefined) continue;
    const candidates = (children.get(parent) ?? []).filter(entity => !taken.has(entity));
    const { name, model } = entry;
    const alike = candidates.filter(
      entity => modelOf(entity) === model && similarity(engine, entity, entry.components) >= 0.5,
    );
    const found =
      candidates.find(entity => name !== undefined && nameOf(entity) === name) ??
      candidates.find(
        entity => name !== undefined && withoutSuffix(nameOf(entity)) === withoutSuffix(name),
      ) ??
      (model !== undefined || alike.length === 1 ? alike[0] : undefined);
    if (found === undefined) continue;
    matched.set(entry.id, found);
    taken.add(found);
  }
  return matched;
}

/** The share of `components` that the entity has, from 0 to 1. */
export function similarity(engine: IEngine, entity: Entity, components: string[]): number {
  const own = components.filter(name => !isIgnored(name));
  if (!own.length) return 1;
  return own.filter(name => component(engine, name)?.has(entity)).length / own.length;
}

/** The item placed in an engine of its own, so its values go through the same steps as a drop. */
export function placeInScratchEngine(
  composite: AssetComposite,
  base: string,
): { engine: IEngine; entities: ItemEntities } {
  const { engine } = createEngineContext();
  const root = addAsset(engine)(
    ROOT,
    '',
    'item',
    { x: 0, y: 0, z: 0 },
    base,
    createEnumEntityId(engine),
    composite,
  );
  return { engine, entities: matchEntities(engine, composite, root) };
}

const entityToken = (id: number) => `{entity:${id}}`;
const ENTITY_TOKEN = /^\{entity:(\d+)\}$/;
const idToken = (id: number, name: string) => `{${id}:${name}}`;
const ID_TOKEN = /^\{(\d+):(.+)\}$/;

/** Turns the ids and entity numbers of one placed item into tokens, and back. */
export type Tokens = {
  read: (name: string, value: Json) => Json;
  /** Null when a token has nothing to stand for in this item. */
  write: (name: string, value: Json) => Json;
};

function mapJson(value: Json, map: (key: string, value: Json) => Json, key = ''): Json {
  const mapped = map(key, value);
  if (Array.isArray(mapped)) return mapped.map(item => mapJson(item, map, key));
  if (typeof mapped === 'object' && mapped !== null) {
    return Object.fromEntries(
      Object.entries(mapped).map(([k, item]) => [k, mapJson(item, map, k)]),
    );
  }
  return mapped;
}

export function createTokens(
  engine: IEngine,
  entities: ItemEntities,
  nextId: () => number = () => 0,
  /** What stands for an entity that isn't one of `entities`. It stays as it is by default. */
  mapOther: (entity: Entity) => unknown = () => undefined,
): Tokens {
  const idOf = (entity: Entity, name: string): number | undefined =>
    component(engine, name)?.getOrNull(entity)?.id;
  const compositeIds = new Map([...entities].map(([id, entity]) => [entity, id]));
  const tokenOfId = new Map<number, string>();
  for (const [id, entity] of entities) {
    for (const name of COMPONENTS_WITH_ID) {
      const own = idOf(entity, name);
      if (own !== undefined) tokenOfId.set(own, idToken(id, name));
    }
  }
  const methods = readMethodInputs(engine);
  const idOfToken = new Map([...tokenOfId].map(([id, token]) => [token, id]));

  const read: Tokens['read'] = (name, value) => {
    if (name === CoreComponents.SYNC_COMPONENTS) {
      const names = ((value as { componentIds: number[] }).componentIds ?? []).map(
        id => engine.getComponentOrNull(id)?.componentName ?? `${id}`,
      );
      return { components: names.sort() };
    }
    const definition = component(engine, name);
    const toToken = (entity: Entity) => {
      const id = compositeIds.get(entity);
      return id === undefined ? mapOther(entity) : entityToken(id);
    };
    const withTokens = definition
      ? mapEntityReferences(definition, value, toToken, methods)
      : value;
    const hasIds = COMPONENTS_WITH_ID.includes(name) || name === ComponentName.TRIGGERS;
    return mapJson(withTokens, (key, item) => {
      if (hasIds && key === 'id' && typeof item === 'number') return tokenOfId.get(item) ?? item;
      if (key === 'jsonPayload' && typeof item === 'string') return parseJson(item);
      if (key === 'layout' && typeof item === 'string') return parseJson(item);
      return item;
    });
  };

  const write: Tokens['write'] = (name, value) => {
    if (name === CoreComponents.SYNC_COMPONENTS) {
      const names = (value as { components: string[] }).components;
      return {
        componentIds: names.flatMap(item => engine.getComponentOrNull(item)?.componentId ?? []),
      };
    }
    const restore = (key: string, item: Json): Json => {
      if (typeof item !== 'string') return item;
      const entity = ENTITY_TOKEN.exec(item);
      if (entity) return entities.get(Number(entity[1])) ?? ROOT;
      if (key === 'id' && ID_TOKEN.test(item)) {
        let id = idOfToken.get(item);
        if (id === undefined) {
          id = nextId();
          idOfToken.set(item, id);
        }
        return id;
      }
      return item;
    };
    // The payloads are JSON text in the component, so they go back to text after their own tokens.
    const restoreAll = (item: Json, key = ''): Json => {
      if (Array.isArray(item)) return item.map(entry => restoreAll(entry, key));
      if (typeof item === 'object' && item !== null) {
        return Object.fromEntries(
          Object.entries(item).map(([k, entry]) => {
            const restored = restoreAll(entry, k);
            const isText = (k === 'jsonPayload' || k === 'layout') && typeof restored !== 'string';
            return [k, isText && restored !== undefined ? JSON.stringify(restored) : restored];
          }),
        );
      }
      return restore(key, item);
    };
    return restoreAll(value);
  };

  return { read, write };
}

function parseJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * The value as a saved scene gives it back: same float precision, same empty fields. A composite
 * from before a component got one of its fields can't be written as it is, so it stays as read.
 */
function normalize(definition: ComponentDefinition<unknown>, value: Json): Json {
  try {
    const buffer = new ReadWriteByteBuffer();
    definition.schema.serialize(value as never, buffer);
    return definition.schema.deserialize(new ReadWriteByteBuffer(buffer.toBinary()));
  } catch {
    return value;
  }
}

/** Every component of the entity that an update looks at, with ids and entities as tokens. */
export function readValues(
  engine: IEngine,
  entity: Entity,
  tokens: Tokens,
  isSkipped: (name: string) => boolean = isIgnored,
): EntityValues {
  const values: EntityValues = new Map();
  for (const definition of engine.componentsIter()) {
    const name = definition.componentName;
    if (isSkipped(name) || !definition.has(entity)) continue;
    const value = normalize(definition, (definition as AnyComponent).get(entity));
    values.set(name, tokens.read(name, JSON.parse(JSON.stringify(value))));
  }
  return values;
}
