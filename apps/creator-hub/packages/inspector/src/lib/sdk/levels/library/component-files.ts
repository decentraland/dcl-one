import { ActionType, ComponentName } from '@dcl/asset-packs';

import { CoreComponents } from '../../components';
import type { Json } from '../../smart-item-updates/merge';
import type { CompositeJson } from '../format';
import { LEVEL_INSTANCE } from '../links';

/**
 * What a text in a component is. `file`: the component can't work without this file. `text`: it
 * may name a file, and may as well be anything else.
 */
export type TextKind = 'file' | 'text';
/** What takes the place of a text that names a file, or the same text. */
export type MapText = (text: string, kind: TextKind) => string;

/** The keys under which a component keeps the path of a file, or the address of one. */
const FILE_KEYS: Record<string, string> = {
  [CoreComponents.GLTF_CONTAINER]: 'src',
  [CoreComponents.GLTF_NODE_MODIFIERS]: 'src',
  [CoreComponents.MATERIAL]: 'src',
  [CoreComponents.AUDIO_SOURCE]: 'audioClipUrl',
  [CoreComponents.VIDEO_PLAYER]: 'src',
  [ComponentName.PLACEHOLDER]: 'src',
};

/** The actions whose `src` is a file. */
const FILE_ACTIONS: ReadonlySet<Json> = new Set([
  ActionType.SHOW_IMAGE,
  ActionType.PLAY_CUSTOM_EMOTE,
  ActionType.PLAY_SOUND,
  ActionType.SPAWN_ENTITY,
]);

/** The formats of a script's input that are picked with the file field. */
const FILE_FORMATS: ReadonlySet<Json> = new Set(['image', 'audio', 'video', 'model']);

/** How the path of a property leads to a script of the entity: see `listKey` in `paths.ts`. */
export const SCRIPT_KEY = 'script:';

type JsonObject = Record<string, Json>;

const isObject = (value: Json): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mapEntries(value: Json, map: (item: Json, key: string) => Json): Json {
  if (Array.isArray(value)) return value.map(item => map(item, ''));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, map(item, key)]));
}

/** Every text in the value. `fileKey`: the one key that holds a file for certain. */
function mapTexts(value: Json, map: MapText, fileKey?: string, key = ''): Json {
  if (typeof value === 'string') return map(value, key === fileKey ? 'file' : 'text');
  return mapEntries(value, (item, name) =>
    mapTexts(item, map, fileKey, Array.isArray(value) ? key : name),
  );
}

/** Maps what a component keeps as JSON text, which stays as it is when nothing changes in it. */
function mapJsonText(text: Json, map: (value: Json) => Json): Json {
  if (typeof text !== 'string') return text;
  let value: Json;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  const mapped = JSON.stringify(map(value));
  return mapped === JSON.stringify(value) ? text : mapped;
}

/** The value of an input of a script, by what its definition says it holds. */
function mapInput(input: Json, value: Json, map: MapText): Json {
  if (!isObject(input)) return mapTexts(value, map);
  if (typeof value === 'string')
    return map(value, FILE_FORMATS.has(input.format) ? 'file' : 'text');
  if (input.type === 'array' && Array.isArray(value)) {
    return value.map(item => mapInput(input.item, item, map));
  }
  if (input.type === 'object' && isObject(input.fields)) {
    const { fields } = input;
    return mapEntries(value, (item, key) => mapInput((fields as JsonObject)[key], item, map));
  }
  return mapTexts(value, map);
}

const mapLayout = (layout: Json, map: MapText): Json => {
  if (!isObject(layout)) return layout;
  const params = mapEntries(layout.params, param =>
    isObject(param) ? { ...param, value: mapInput(param, param.value, map) } : param,
  );
  return { ...layout, params };
};

const mapScripts = (value: Json, map: MapText): Json =>
  mapEntries(value, scripts =>
    mapEntries(scripts, script =>
      isObject(script)
        ? {
            ...script,
            path: typeof script.path === 'string' ? map(script.path, 'file') : script.path,
            ...('layout' in script && {
              layout: mapJsonText(script.layout, layout => mapLayout(layout, map)),
            }),
          }
        : script,
    ),
  );

const keepInputValues = (layout: Json): Json => {
  if (!isObject(layout) || !isObject(layout.params)) return layout;
  const params = Object.entries(layout.params).map(
    ([name, param]) => [name, isObject(param) ? param.value : param] as [string, Json],
  );
  return params.sort(([a], [b]) => (a < b ? -1 : 1));
};

/** Scripts with only the values of their inputs. The editor reads the rest from their files. */
export const keepScriptValues = (value: Json): Json =>
  mapEntries(value, scripts =>
    mapEntries(scripts, script =>
      isObject(script) && 'layout' in script
        ? { ...script, layout: mapJsonText(script.layout, keepInputValues) }
        : script,
    ),
  );

const mapActions = (value: Json, map: MapText): Json => {
  if (!isObject(value)) return value;
  const actions = mapEntries(value.value, action => {
    if (!isObject(action)) return action;
    const fileKey = FILE_ACTIONS.has(action.type) ? 'src' : undefined;
    const jsonPayload = mapJsonText(action.jsonPayload, item => mapTexts(item, map, fileKey));
    return { ...action, jsonPayload };
  });
  return { ...value, value: actions };
};

/** What was changed of a script on a copy is told by the path of the script. */
const mapLink = (value: Json, map: MapText): Json => {
  if (!isObject(value) || !Array.isArray(value.overrides)) return value;
  const mapKey = (key: Json) =>
    typeof key === 'string' && key.startsWith(SCRIPT_KEY)
      ? `${SCRIPT_KEY}${map(key.slice(SCRIPT_KEY.length), 'text')}`
      : key;
  const overrides = value.overrides.map(override =>
    isObject(override) && Array.isArray(override.path)
      ? { ...override, path: override.path.map(mapKey) }
      : override,
  );
  return { ...value, overrides };
};

/** The value of a component with every text in it that can name a file as `map` gives it. */
export function mapComponentFiles(component: string, value: Json, map: MapText): Json {
  if (component === ComponentName.SCRIPT) return mapScripts(value, map);
  if (component === ComponentName.ACTIONS) return mapActions(value, map);
  if (component === LEVEL_INSTANCE) return mapLink(value, map);
  return mapTexts(value, map, FILE_KEYS[component]);
}

/** Does `edit` to the value that each entity has of each component. */
export const mapComposite = (
  composite: CompositeJson,
  edit: (component: string, value: Json) => Json,
): CompositeJson => ({
  ...composite,
  components: composite.components.map(component => ({
    ...component,
    data: Object.fromEntries(
      Object.entries(component.data).map(([entity, entry]) => [
        entity,
        isObject(entry) ? { ...entry, json: edit(component.name, entry.json) } : entry,
      ]),
    ),
  })),
});

export const mapCompositeFiles = (composite: CompositeJson, map: MapText): CompositeJson =>
  mapComposite(composite, (component, value) => mapComponentFiles(component, value, map));

/** Every text in the composite that can name a file, and whether a component needs that file. */
export function readTexts(composites: Iterable<CompositeJson>): Map<string, TextKind> {
  const texts = new Map<string, TextKind>();
  for (const composite of composites) {
    mapCompositeFiles(composite, (text, kind) => {
      if (kind === 'file' || !texts.has(text)) texts.set(text, kind);
      return text;
    });
  }
  return texts;
}
