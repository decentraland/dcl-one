import type { Entity, IEngine, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs';
import { Name as NameEngine } from '@dcl/ecs';
import { ComponentName } from '@dcl/asset-packs';

import type { LevelOverride } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { getPlatformConfig, movePlatformTween } from '../operations/platform-tween';
import type { EntityValues, Tokens } from '../smart-item-updates/composite';
import { readValues, withoutSuffix } from '../smart-item-updates/composite';
import type { Json } from '../smart-item-updates/merge';
import { FIRST_PART } from './format';
import { LEVEL_INSTANCE } from './links';
import type { Path } from './paths';
import { findDifferences } from './paths';

/** The top entity of a level, whose place is each copy's own. */
export const TOP_PART = FIRST_PART;

export const NAME = NameEngine.componentName;

// State of the editor or of the scene as a whole, and what is handled on its own.
const NOT_VALUES: ReadonlySet<string> = new Set([
  NAME,
  CoreComponents.NETWORK_ENTITY,
  EditorComponentNames.Selection,
  EditorComponentNames.Nodes,
  EditorComponentNames.TransformConfig,
  EditorComponentNames.Hide,
  EditorComponentNames.Lock,
  EditorComponentNames.Ground,
  EditorComponentNames.Tile,
  EditorComponentNames.InspectorUIState,
  ComponentName.ACTION_TYPES,
  'composite::root',
]);

export const isValue = (component: string) =>
  !NOT_VALUES.has(component) && !component.startsWith('inspector::SceneMetadata');

export const getNames = (engine: IEngine) =>
  engine.getComponent(NameEngine.componentId) as typeof NameEngine;
export const getLwwComponent = (engine: IEngine, name: string) =>
  engine.getComponentOrNull(name) as LastWriteWinElementSetComponentDefinition<unknown> | null;

/**
 * The values of one part, with entities as tokens of their part. Where the top stands and which
 * entity is above another are not values.
 */
export function readPart(
  engine: IEngine,
  part: number,
  entity: Entity,
  tokens: Tokens,
): EntityValues {
  const values = readValues(engine, entity, tokens, name => !isValue(name));
  if (part === TOP_PART) values.delete(LEVEL_INSTANCE);
  const tween = values.get(CoreComponents.TWEEN);
  const platform = part === TOP_PART && getPlatformConfig(engine, entity);
  // The place of the top is not a value, and the Tween of a platform has it in its numbers.
  if (platform && tween) {
    const start = { x: 0, y: 0, z: 0 };
    values.set(CoreComponents.TWEEN, movePlatformTween(platform, tween as object, start) as Json);
  }
  const transform = values.get(CoreComponents.TRANSFORM);
  if (transform) {
    const { position, rotation, scale } = transform as Record<string, Json>;
    values.set(
      CoreComponents.TRANSFORM,
      part === TOP_PART ? { scale } : { position, rotation, scale },
    );
  }
  return values;
}

type ScriptValue = { value: { path: string; layout?: Json }[] };

/**
 * The properties of a component that a copy changed. Which inputs a script has comes from its
 * file, so of those only the values count.
 */
export function findChangedPaths(component: string, base: Json, mine: Json): Path[] {
  const paths = findDifferences(base, mine);
  if (component !== ComponentName.SCRIPT) return paths;
  return paths.flatMap(path => {
    const [, script, layout, params, input, value] = path;
    if (layout !== 'layout') return [path];
    if (params !== 'params' || value !== 'value' || !script) return [];
    return [['value', script, layout, params, input, value]];
  });
}

/** Whether the inputs of a script differ in more than their values. */
export function hasOtherInputs(base: Json, mine: Json): boolean {
  const inputsOf = (value: Json) =>
    new Map(
      ((value as ScriptValue | undefined)?.value ?? []).map(({ path, layout }) => [
        path,
        Object.keys((layout as { params?: object } | undefined)?.params ?? {}).join(),
      ]),
    );
  const mineInputs = inputsOf(mine);
  return [...inputsOf(base)].some(
    ([path, inputs]) => mineInputs.has(path) && mineInputs.get(path) !== inputs,
  );
}

/** What a part of a copy has changed from the level's values. A nested link is never one. */
export function findOverrides(
  part: number,
  base: EntityValues,
  mine: EntityValues,
  components: Iterable<string> = new Set([...base.keys(), ...mine.keys()]),
): LevelOverride[] {
  return [...components]
    .filter(component => component !== LEVEL_INSTANCE)
    .flatMap(component =>
      findChangedPaths(component, base.get(component), mine.get(component)).map(path => ({
        part,
        component,
        path,
      })),
    );
}

/** Names are kept different in a scene with a number at their end, which changes nothing. */
export const isSameName = (a: string, b: string) => withoutSuffix(a) === withoutSuffix(b);
