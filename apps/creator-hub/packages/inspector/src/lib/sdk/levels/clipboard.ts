import type { Entity, IEngine } from '@dcl/ecs';
import { getNextId } from '@dcl/asset-packs';
import { Quaternion, Vector3 } from '@dcl/ecs-math';
import { Matrix } from '@dcl/ecs-math/dist/Matrix';

import { getWorldMatrix } from '../../logic/math';
import type { EditorComponents, Node } from '../components';
import { EditorComponentNames } from '../components';
import { getNodes, isRoot, toNode } from '../nodes';
import { syncPlatformTween } from '../operations/platform-tween';
import { createTokens } from '../smart-item-updates/composite';
import { getTop } from '../stage';
import { buildLevel, selectGroup } from './create';
import type { Level } from './level';
import { getTransforms } from './links';
import { getNames, TOP_PART } from './parts';
import { canRearrange } from './switch';
import { createNamer, createNetworkIds, defineComponents, writeValues } from './write-copies';

/** Entities that were copied, as they were then: where they come from can change or close. */
export type Clip = {
  /** They are under its top, which stands for nothing. */
  contents: Pick<Level, 'engine' | 'parts' | 'uses'>;
  /** Where in the world each of the topmost ones was, by its part. */
  places: ReadonlyMap<number, Matrix.ReadonlyMatrix>;
  /** Where in the world the top of the level was that they come from. Null for the scene. */
  origin: Matrix.ReadonlyMatrix | null;
};

/** Farther than this from an open level, about a parcel, is not a place to add to it. */
const FAR = 16;

/** Null when none of them can be copied: the parts of a copy, or the top of an open level. */
export function copyEntities(engine: IEngine, chosen: readonly Entity[]): Clip | null {
  const Transform = getTransforms(engine);
  const allowed = chosen.filter(
    entity => !isRoot(entity) && Transform.has(entity) && canRearrange(engine, entity),
  );
  if (!allowed.length) return null;
  const selection = selectGroup(engine, allowed);
  const { level } = buildLevel(engine, selection, {
    id: 'copied',
    name: 'Copied',
    path: '',
  });
  const top = getTop(engine);
  const { places } = selection.group;
  return {
    contents: level,
    places: new Map(
      [...selection.entities]
        .filter(([, entity]) => places.has(entity))
        .map(([part, entity]) => [part, getWorldMatrix(entity, Transform)]),
    ),
    origin: top === undefined ? null : getWorldMatrix(top, Transform),
  };
}

/**
 * Where the topmost ones go, seen from `parent`. They stay where they are in the world, or in
 * their level when they go from one to another. What is far from a level goes to its top.
 */
function findPlaces(engine: IEngine, { places, origin }: Clip, parent: Entity) {
  const isLevel = getTop(engine) === parent;
  const toParent = Matrix.invert(getWorldMatrix(parent, getTransforms(engine)));
  const toLocal = isLevel && origin ? Matrix.invert(origin) : toParent;
  const locals = new Map(
    [...places].map(([part, place]) => [part, Matrix.multiply(place, toLocal)]),
  );
  if (!isLevel || origin) return locals;
  const at = [...locals.values()].map(local => Matrix.getTranslation(local));
  const middle = Vector3.scale(
    at.reduce((sum, position) => Vector3.add(sum, position), Vector3.Zero()),
    1 / at.length,
  );
  const distance = Vector3.length(
    Vector3.transformNormal(middle, getWorldMatrix(parent, getTransforms(engine))),
  );
  if (distance <= FAR) return locals;
  const toTop = Matrix.translation(-middle.x, -middle.y, -middle.z);
  return new Map([...locals].map(([part, local]) => [part, Matrix.multiply(local, toTop)]));
}

/** Adds what was copied under `parent`. Returns the topmost entities. The caller dispatches. */
export function pasteEntities(engine: IEngine, clip: Clip, parent: Entity): Entity[] {
  const { contents } = clip;
  const Transform = getTransforms(engine);
  const Names = getNames(engine);
  const getName = createNamer(engine);
  const getNetworkId = createNetworkIds(engine);
  const nodes = new Map<Entity, Node>(getNodes(engine).map(node => [node.entity, toNode(node)]));
  const places = findPlaces(engine, clip, parent);
  defineComponents(engine, contents.engine);

  const parts = [...contents.parts].filter(([part]) => part !== TOP_PART);
  const entities = new Map(parts.map(([part]) => [part, engine.addEntity()]));
  const tokens = createTokens(engine, entities, () => getNextId(engine));
  for (const [part, { parent: above, name, children, values }] of parts) {
    const entity = entities.get(part)!;
    Transform.create(entity, { parent: entities.get(above!) ?? parent });
    Names.create(entity, { value: getName(name) });
    writeValues(engine, entity, values, new Map(), tokens, getNetworkId);
    nodes.set(entity, { entity, children: children.map(child => entities.get(child)!) });
  }
  for (const [part, place] of places) {
    const position = Vector3.create();
    const rotation = Quaternion.create();
    const scale = Vector3.create();
    // One without a size has only its position to go by.
    const isWhole = Matrix.decompose(place, scale, rotation, position);
    const entity = entities.get(part)!;
    Object.assign(
      Transform.getMutable(entity),
      isWhole ? { position, rotation, scale } : { position: Matrix.getTranslation(place) },
    );
    syncPlatformTween(engine, entity);
  }
  const tops = contents.parts.get(TOP_PART)!.children.map(part => entities.get(part)!);
  const { children, ...node } = nodes.get(parent) ?? { entity: parent, children: [] };
  nodes.set(parent, { ...node, children: [...children, ...tops] });
  const Nodes = engine.getComponent(EditorComponentNames.Nodes) as EditorComponents['Nodes'];
  Nodes.createOrReplace(engine.RootEntity, { value: [...nodes.values()] });
  return tops;
}
