import type {
  DeepReadonlyObject,
  Entity,
  IEngine,
  LastWriteWinElementSetComponentDefinition,
} from '@dcl/ecs';
import { Name as NameEngine, Transform as TransformEngine } from '@dcl/ecs';
import { ComponentName } from '@dcl/asset-packs';

import type {
  BlueprintInstanceComponent,
  BlueprintOverride,
  EditorComponents,
} from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { getNodes } from '../nodes';
import type { EntityValues, Tokens } from '../smart-item-updates/composite';
import { readValues, withoutSuffix } from '../smart-item-updates/composite';
import type { Json } from '../smart-item-updates/merge';
import { FIRST_PART } from './format';
import type { Path } from './paths';
import { findDifferences } from './paths';

/** What ties a copy to its blueprint, as the engine gives it. */
export type Link = DeepReadonlyObject<BlueprintInstanceComponent>;

/** The top entity of a blueprint, whose place is each copy's own. */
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

const BLUEPRINT_INSTANCE = EditorComponentNames.BlueprintInstance;

export const getLinks = (engine: IEngine) =>
  engine.getComponent(BLUEPRINT_INSTANCE) as EditorComponents['BlueprintInstance'];
export const getTransforms = (engine: IEngine) =>
  engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;
export const getNames = (engine: IEngine) =>
  engine.getComponent(NameEngine.componentId) as typeof NameEngine;
export const getLwwComponent = (engine: IEngine, name: string) =>
  engine.getComponentOrNull(name) as LastWriteWinElementSetComponentDefinition<unknown> | null;

/** The children of every entity, in the order the tree shows them. */
export function getChildren(engine: IEngine): Map<Entity, Entity[]> {
  const children = new Map<Entity, Entity[]>();
  for (const [entity, { parent }] of engine.getEntitiesWith(getTransforms(engine))) {
    const key = (parent ?? engine.RootEntity) as Entity;
    if (key === entity) continue;
    const siblings = children.get(key);
    if (siblings) siblings.push(entity);
    else children.set(key, [entity]);
  }
  for (const node of getNodes(engine)) {
    const siblings = children.get(node.entity);
    if (!siblings || siblings.length < 2) continue;
    const order = new Map(node.children.map((child, index) => [child, index]));
    const last = node.children.length;
    siblings.sort((a, b) => (order.get(a) ?? last) - (order.get(b) ?? last));
  }
  return children;
}

/** `top` and everything below it, each after its parent. */
export function getTree(children: Map<Entity, Entity[]>, top: Entity): Entity[] {
  const tree = [top];
  for (const entity of tree) tree.push(...(children.get(entity) ?? []));
  return tree;
}

export const toEntityMap = ({ parts }: Pick<Link, 'parts'>) =>
  new Map(parts.map(({ part, entity }) => [part, entity as Entity]));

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
  if (part === TOP_PART) values.delete(BLUEPRINT_INSTANCE);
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

/** What a part of a copy has changed from the blueprint's values. A nested link is never one. */
export function findOverrides(
  part: number,
  base: EntityValues,
  mine: EntityValues,
  components: Iterable<string> = new Set([...base.keys(), ...mine.keys()]),
): BlueprintOverride[] {
  return [...components]
    .filter(component => component !== BLUEPRINT_INSTANCE)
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
