import type { Entity, IEngine } from '@dcl/ecs';
import { engine } from '@dcl/ecs';
import type { EditorComponents } from './components';

export const EDITOR_ENTITIES = [engine.RootEntity, engine.PlayerEntity, engine.CameraEntity];

export const [ROOT, PLAYER, CAMERA] = EDITOR_ENTITIES;

export const getTreeFromEngine = (
  engine: IEngine,
  Nodes: EditorComponents['Nodes'],
): Map<Entity, Set<Entity>> => {
  const tree = getEmptyTree();
  const nodes = Nodes.getOrNull(engine.RootEntity)?.value || [];

  for (const { entity, children } of nodes) {
    tree.set(entity, new Set(children));
  }

  return tree;
};

export function getEmptyTree() {
  const tree = new Map<Entity, Set<Entity>>();
  tree.set(ROOT, new Set<Entity>());
  tree.set(PLAYER, new Set<Entity>());
  tree.set(CAMERA, new Set<Entity>());
  return tree;
}

export function findParent(tree: Map<Entity, Set<Entity>>, entity: Entity) {
  for (const [parent, children] of tree) {
    if (children.has(entity)) return parent;
  }
  return ROOT;
}
