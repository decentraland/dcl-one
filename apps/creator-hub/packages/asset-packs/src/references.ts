/**
 * References between entities, wherever a component keeps one: a number under a key such as
 * `targetEntity`, a field a custom component declares as an entity, an action's payload or an
 * input of a script. Whatever copies a group of entities uses this, so that the copies point at
 * each other and not at the originals.
 */

import type {
  ComponentDefinition,
  Entity,
  IEngine,
  ISchema,
  LastWriteWinElementSetComponentDefinition,
} from '@dcl/ecs';
import type { Script } from './definitions';
import { ComponentName } from './enums';

type Json = unknown;
type JsonObject = Record<string, Json>;
type JsonSchema = ISchema['jsonSchema'];

/** What takes the place of a reference, or undefined to leave it as it is. */
export type MapEntity = (entity: Entity) => unknown;

/** What each parameter of a script's method holds, by the parameter's name. */
export type MethodInputs = (scriptPath: string, methodName: string) => JsonObject | undefined;

const ENTITY_KEY = /^entity$|Entity$/;

/** Fields that hold an entity under a name that doesn't say so. */
const REFERENCE_KEYS: Record<string, readonly string[]> = {
  'core::Transform': ['parent'],
  'core::UiTransform': ['parent', 'rightOf'],
};

const isObject = (value: Json): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Maps each entry, and gives the same list or object back when none of them changed. */
function mapEntries<T extends Json[] | JsonObject>(
  value: T,
  map: (item: Json, key: string) => Json,
): T {
  let hasChanged = false;
  const entries = Object.entries(value).map(([key, item]): [string, Json] => {
    const mapped = map(item, key);
    hasChanged ||= mapped !== item;
    return [key, mapped];
  });
  if (!hasChanged) return value;
  return (
    Array.isArray(value) ? entries.map(([, item]) => item) : Object.fromEntries(entries)
  ) as T;
}

/** Maps a value that a component keeps as JSON text. The text stays as it is if nothing changed. */
function mapText(text: string, map: (value: Json) => Json): string {
  const value = parse(text);
  if (value === undefined) return text;
  const mapped = map(value);
  return mapped === value ? text : JSON.stringify(mapped);
}

function parse(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function childSchema(schema: JsonSchema | undefined, parent: Json, key: string) {
  switch (schema?.serializationType) {
    case 'array':
      return schema.items as JsonSchema | undefined;
    case 'map':
      return (schema.properties as Record<string, JsonSchema> | undefined)?.[key];
    case 'one-of': {
      const name = (parent as { $case?: string }).$case;
      if (key !== 'value' || name === undefined) return undefined;
      return (schema.properties as Record<string, JsonSchema> | undefined)?.[name];
    }
    default:
      return undefined;
  }
}

/**
 * Reads what the methods of the scripts take. An action that calls one holds only plain values,
 * so nothing else tells an entity from a number there.
 */
export function readScriptInputs(getScripts: () => Iterable<Script>): MethodInputs {
  let methods: Map<string, JsonObject> | undefined;
  const read = () => {
    const found = new Map<string, JsonObject>();
    for (const script of getScripts()) {
      for (const { path, layout } of script.value) {
        const parsed = layout && parse(layout);
        if (!isObject(parsed) || !Array.isArray(parsed.actions)) continue;
        for (const action of parsed.actions) {
          if (!isObject(action) || !isObject(action.params)) continue;
          found.set(`${path}:${action.methodName}`, action.params);
        }
      }
    }
    return found;
  };
  return (scriptPath, methodName) => (methods ??= read()).get(`${scriptPath}:${methodName}`);
}

/** What the methods of the scene's scripts take: see `readScriptInputs`. */
export function readMethodInputs(engine: IEngine): MethodInputs {
  return readScriptInputs(() => {
    const Script = engine.getComponentOrNull(
      ComponentName.SCRIPT,
    ) as LastWriteWinElementSetComponentDefinition<Script> | null;
    return Script
      ? Array.from(engine.getEntitiesWith(Script), ([, script]) => script as Script)
      : [];
  });
}

/**
 * The value of a component with every entity it refers to replaced by what `map` gives for it.
 * The component's schema finds the entities of a custom component whose fields have other names.
 * The input is not changed, and is returned itself when it names no mapped entity.
 */
export function mapEntityReferences<T>(
  component: Pick<ComponentDefinition<unknown>, 'componentName' | 'schema'>,
  value: T,
  map: MapEntity,
  methods?: MethodInputs,
): T {
  const referenceKeys = REFERENCE_KEYS[component.componentName] ?? [];
  const mapEntity = (value: Json): Json =>
    typeof value === 'number' ? (map(value as Entity) ?? value) : value;

  const mapInput = (input: Json, value: Json): Json => {
    if (!isObject(input)) return value;
    if (input.type === 'entity') return mapEntity(value);
    if (input.type === 'array' && Array.isArray(value)) {
      return mapEntries(value, item => mapInput(input.item, item));
    }
    if (input.type === 'object' && isObject(value) && isObject(input.fields)) {
      const { fields } = input;
      return mapEntries(value, (item, key) => mapInput((fields as JsonObject)[key], item));
    }
    // An action names its entity under a key the walk knows. Any other type holds none.
    return input.type === 'action' ? walk(value, '') : value;
  };

  const mapInputs = (inputs: Json): Json =>
    isObject(inputs)
      ? mapEntries(inputs, input =>
          isObject(input)
            ? mapEntries(input, (item, key) => (key === 'value' ? mapInput(input, item) : item))
            : input,
        )
      : inputs;

  const mapLayout = (layout: Json): Json =>
    isObject(layout)
      ? mapEntries(layout, (item, key) => (key === 'params' ? mapInputs(item) : item))
      : layout;

  const mapPayload = (payload: Json): Json => {
    if (!isObject(payload)) return payload;
    const { scriptPath, methodName } = payload;
    const inputs =
      typeof scriptPath === 'string' && typeof methodName === 'string'
        ? methods?.(scriptPath, methodName)
        : undefined;
    return mapEntries(payload, (item, key) =>
      key === 'params' && inputs && isObject(item)
        ? mapEntries(item, (argument, name) => mapInput(inputs[name], argument))
        : walk(item, key),
    );
  };

  const walk = (value: Json, key: string, schema?: JsonSchema): Json => {
    if (schema?.serializationType === 'optional') {
      return walk(value, key, schema.optionalJsonSchema as JsonSchema);
    }
    if (typeof value === 'number') {
      const isReference =
        ENTITY_KEY.test(key) ||
        referenceKeys.includes(key) ||
        schema?.serializationType === 'entity';
      return isReference ? mapEntity(value) : value;
    }
    if (typeof value === 'string') {
      if (key === 'jsonPayload') return mapText(value, mapPayload);
      if (key === 'layout') return mapText(value, mapLayout);
      return value;
    }
    if (Array.isArray(value)) {
      return mapEntries(value, item => walk(item, key, childSchema(schema, value, key)));
    }
    if (isObject(value)) {
      return mapEntries(value, (item, name) => walk(item, name, childSchema(schema, value, name)));
    }
    return value;
  };

  return walk(value, '', component.schema.jsonSchema) as T;
}
