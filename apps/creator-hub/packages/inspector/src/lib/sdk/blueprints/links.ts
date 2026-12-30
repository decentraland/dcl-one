import type { DeepReadonlyObject, Entity, IEngine } from '@dcl/ecs';
import { Transform as TransformEngine } from '@dcl/ecs';

import type { BlueprintInstanceComponent, EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { getNodes } from '../nodes';

// The viewports read copies too, and are part of the package's entry for Node: nothing here may
// bring in the editor's operations or its store.

/** What ties a copy to its blueprint, as the engine gives it. */
export type Link = DeepReadonlyObject<BlueprintInstanceComponent>;

export const BLUEPRINT_INSTANCE = EditorComponentNames.BlueprintInstance;

export const getLinks = (engine: IEngine) =>
  engine.getComponent(BLUEPRINT_INSTANCE) as EditorComponents['BlueprintInstance'];
export const getTransforms = (engine: IEngine) =>
  engine.getComponent(TransformEngine.componentId) as typeof TransformEngine;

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
