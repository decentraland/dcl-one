import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { Vector3 } from '@dcl/ecs-math';

import { getWorldTransform } from '../../logic/transform-input/apply';
import type { BevySceneContext } from './BevySceneContext';
import { boxHull, parseGltfHulls } from './gltf-hulls';
import type { Hull } from './gltf-hulls';

/**
 * The space each of the scene's items takes, for area selection. Computed from the
 * components and the model files, since the engine cannot report it for a frozen scene.
 */

// Below this are reserved entities, which are not items.
const FIRST_SCENE_ENTITY = 512;

const UNIT_BOX = boxHull([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
const UNIT_PLANE = boxHull([-0.5, -0.5, 0], [0.5, 0.5, 0]);
// The same box the editor agent puts over an NPC to make it clickable.
const AVATAR = boxHull([-0.4, 0, -0.4], [0.4, 1.9, 0.4]);
const NFT = boxHull([-0.25, -0.25, 0], [0.25, 0.25, 0]);
// The extent of a text depends on its font, which only the engine knows.
const TEXT: Hull = [{ x: 0, y: 0, z: 0 }];
// A model that can't be read: the size of the marker shown for a missing one.
const UNREADABLE_MODEL = boxHull([-0.25, -0.25, -0.25], [0.25, 0.25, 0.25]);

const CONCURRENT_LOADS = 4;
const DEFAULT_LOAD_TIMEOUT_MS = 5000;

export interface EntityHullsOptions {
  context: Pick<
    BevySceneContext,
    'engine' | 'Transform' | 'editorComponents' | 'getForwardableComponent'
  >;
  /** Load a scene file's bytes by path; null when unavailable. */
  loadAsset(src: string): Promise<Uint8Array | null>;
  /** While stopped, the viewport shows an item's placeholder model in place of its own. */
  isStopped(): boolean;
  /** How long a read waits for models that are still loading. */
  loadTimeoutMs?: number;
}

export interface EntityHulls {
  /** Start loading the models a later {@link EntityHulls.read} needs. */
  preload(): void;
  /** Every item's hulls, in scene space. Items that draw nothing are left out. */
  read(): Promise<Map<Entity, Hull[]>>;
  /** Forget the models, after the scene's files changed. */
  clear(): void;
}

type Mesh = { mesh?: { $case: string } };

function meshHull({ mesh }: Mesh): Hull {
  return mesh?.$case === 'plane' ? UNIT_PLANE : UNIT_BOX;
}

export function createEntityHulls(options: EntityHullsOptions): EntityHulls {
  const { context, loadAsset, isStopped } = options;
  const { Placeholder } = context.editorComponents;
  const timeoutMs = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;

  let models = new Map<string, Hull[]>();
  const loading = new Map<string, Promise<void>>();
  const queues: Promise<void>[] = Array.from({ length: CONCURRENT_LOADS }, () => Promise.resolve());
  let nextQueue = 0;

  const loadModel = (src: string): Promise<void> => {
    const pending = loading.get(src);
    if (pending) return pending;
    const target = models;
    const load = queues[nextQueue]
      .then(() => loadAsset(src))
      .then(bytes => {
        if (bytes) target.set(src, parseGltfHulls(bytes));
      })
      .catch(() => {})
      .finally(() => {
        if (loading.get(src) === load) loading.delete(src);
      });
    queues[nextQueue] = load;
    nextQueue = (nextQueue + 1) % CONCURRENT_LOADS;
    loading.set(src, load);
    return load;
  };

  const entries = <T>(componentName: string): Iterable<[Entity, T]> => {
    const component = context.getForwardableComponent(componentName) as ComponentDefinition<T>;
    return Array.from(context.engine.getEntitiesWith(component)) as [Entity, T][];
  };

  const modelSources = (): Map<Entity, string> => {
    const sources = new Map<Entity, string>();
    for (const [entity, { src }] of entries<{ src: string }>('core::GltfContainer')) {
      if (src) sources.set(entity, src);
    }
    if (isStopped()) {
      for (const [entity, { src }] of context.engine.getEntitiesWith(Placeholder)) {
        if (src) sources.set(entity, src);
      }
    }
    return sources;
  };

  const loadModels = () =>
    Promise.all(
      Array.from(new Set(modelSources().values()))
        .filter(src => !models.has(src))
        .map(loadModel),
    );

  const localHulls = (): Map<Entity, Hull[]> => {
    const hulls = new Map<Entity, Hull[]>();
    const add = (entity: Entity, added: Hull[]) => {
      if (entity < FIRST_SCENE_ENTITY) return;
      hulls.set(entity, [...(hulls.get(entity) ?? []), ...added]);
    };
    for (const [entity, src] of modelSources()) {
      const model = models.get(src);
      add(entity, model?.length ? model : [UNREADABLE_MODEL]);
    }
    for (const name of ['core::MeshRenderer', 'core::MeshCollider']) {
      for (const [entity, value] of entries<Mesh>(name)) add(entity, [meshHull(value)]);
    }
    for (const [entity] of entries('core::AvatarShape')) add(entity, [AVATAR]);
    for (const [entity] of entries('core::NftShape')) add(entity, [NFT]);
    for (const [entity] of entries('core::TextShape')) add(entity, [TEXT]);
    // Drawn on the player or the camera, not at its own place in the scene.
    for (const [entity] of entries('core::AvatarAttach')) hulls.delete(entity);
    return hulls;
  };

  return {
    preload: () => void loadModels(),
    read: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([loadModels(), timeout]);
      clearTimeout(timer);

      const placed = new Map<Entity, Hull[]>();
      for (const [entity, hulls] of localHulls()) {
        const world = getWorldTransform(entity, e => context.Transform.getOrNull(e));
        const place = (point: Hull[number]) =>
          Vector3.add(
            world.position,
            Vector3.rotate(Vector3.multiply(world.scale, point), world.rotation),
          );
        placed.set(
          entity,
          hulls.map(hull => hull.map(place)),
        );
      }
      return placed;
    },
    clear: () => {
      models = new Map();
      loading.clear();
    },
  };
}
