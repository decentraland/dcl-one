import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { Vector3 } from '@dcl/ecs-math';
import { AVATAR_HITBOX, FIRST_SCENE_ENTITY } from '@dcl/inspector-bevy-protocol';

import type { ReadRange } from '../../utils/gltf';
import { getWorldTransform } from '../../logic/transform-input/apply';
import type { Bounds } from '../types';
import type { BevySceneContext } from './BevySceneContext';
import { findPlayerAttachments } from './engine-scene-state';
import { boxHull, readGltfHulls } from './gltf-hulls';
import type { Hull } from './gltf-hulls';

/**
 * The space each of the scene's items takes, for area selection. Computed from the
 * components and the model files, since the engine cannot report it for a frozen scene.
 */

const UNIT_BOX = boxHull([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
const UNIT_PLANE = boxHull([-0.5, -0.5, 0], [0.5, 0.5, 0]);
// The same box the editor agent puts over an NPC to make it clickable.
const AVATAR = boxHull(
  [-AVATAR_HITBOX.width / 2, 0, -AVATAR_HITBOX.width / 2],
  [AVATAR_HITBOX.width / 2, AVATAR_HITBOX.height, AVATAR_HITBOX.width / 2],
);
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
    'engine' | 'Transform' | 'editorComponents' | 'getForwardableComponent' | 'isInView'
  >;
  /** Read parts of a scene file by path. A read rejects when the file is unavailable. */
  openAsset(src: string): ReadRange;
  /** While stopped, the viewport shows an item's placeholder model in place of its own. */
  isStopped(): boolean;
  /** How long one model may take to load, and a read may wait for all of them. */
  loadTimeoutMs?: number;
}

export interface EntityHulls {
  /** Start loading the models a later {@link EntityHulls.read} needs. */
  preload(): void;
  /**
   * Every item's hulls, in scene space. Left out: items that draw nothing, follow the player or
   * the camera, or have a model whose size is still unknown after the wait. With `among`, only
   * these, and their models are the only ones to wait for.
   */
  read(among?: ReadonlySet<Entity>): Promise<Map<Entity, Hull[]>>;
  /** Forget the models, and drop the loads in flight, after the scene's files may have changed. */
  clear(): void;
}

/** The box around the points, or null without any. */
export function getBounds(points: readonly Hull[number][]): Bounds | null {
  if (points.length === 0) return null;
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const point of points) {
    for (const axis of ['x', 'y', 'z'] as const) {
      min[axis] = Math.min(min[axis], point[axis]);
      max[axis] = Math.max(max[axis], point[axis]);
    }
  }
  return { min, max };
}

type Mesh = { mesh?: { $case: string } };

function meshHull({ mesh }: Mesh): Hull {
  return mesh?.$case === 'plane' ? UNIT_PLANE : UNIT_BOX;
}

interface ModelCache {
  /** Null for a model that could not be read. A model still loading has no entry. */
  models: Map<string, Hull[] | null>;
  loading: Map<string, Promise<void>>;
  active: number;
  waiting: (() => void)[];
}

const createCache = (): ModelCache => ({
  models: new Map(),
  loading: new Map(),
  active: 0,
  waiting: [],
});

async function withTimeout(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work, timeout]);
  clearTimeout(timer);
}

export function createEntityHulls(options: EntityHullsOptions): EntityHulls {
  const { context, openAsset, isStopped } = options;
  const { Placeholder } = context.editorComponents;
  const timeoutMs = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;

  let cache = createCache();

  const loadModel = (src: string): Promise<void> => {
    const current = cache;
    const pending = current.loading.get(src);
    if (pending) return pending;

    const load = async () => {
      if (current.active < CONCURRENT_LOADS) current.active++;
      else await new Promise<void>(takeSlot => current.waiting.push(takeSlot));
      if (current !== cache) return;
      // Past the timeout only the wait and the slot are given up: a late answer is still kept.
      const hulls = readGltfHulls(openAsset(src)).then(
        model => void current.models.set(src, model),
        () => void (current.models.get(src) ?? current.models.set(src, null)),
      );
      await withTimeout(hulls, timeoutMs);
      current.loading.delete(src);
      const passSlot = current.waiting.shift();
      if (passSlot) passSlot();
      else current.active--;
    };
    const loading = load();
    current.loading.set(src, loading);
    return loading;
  };

  const entries = <T>(componentName: string): [Entity, T][] => {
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

  // A model that could not be read is tried again: the file may have arrived since.
  const loadModels = async (among?: ReadonlySet<Entity>): Promise<void> => {
    const wanted = [...modelSources()].filter(([entity]) => !among || among.has(entity));
    const sources = Array.from(new Set(wanted.map(([, src]) => src)));
    await Promise.all(sources.filter(src => !cache.models.get(src)).map(loadModel));
  };

  const loadCurrentModels = async (among?: ReadonlySet<Entity>): Promise<void> => {
    let loaded: ModelCache;
    do {
      loaded = cache;
      await loadModels(among);
    } while (loaded !== cache);
  };

  const playerAttachments = (): Set<Entity> => {
    const { engine, Transform } = context;
    const parents = new Map<Entity, Entity | undefined>();
    for (const [entity, { parent }] of engine.getEntitiesWith(Transform)) {
      parents.set(entity, parent);
    }
    const attached = new Set(entries('core::AvatarAttach').map(([entity]) => entity));
    return findPlayerAttachments(
      parents,
      attached,
      new Set([engine.PlayerEntity, engine.CameraEntity]),
    );
  };

  const localHulls = (): Map<Entity, Hull[]> => {
    const hulls = new Map<Entity, Hull[]>();
    const add = (entity: Entity, added: Hull[]) => {
      if (entity < FIRST_SCENE_ENTITY) return;
      hulls.set(entity, [...(hulls.get(entity) ?? []), ...added]);
    };
    for (const [entity, src] of modelSources()) {
      const model = cache.models.get(src);
      if (model === undefined) continue;
      add(entity, model?.length ? model : [UNREADABLE_MODEL]);
    }
    for (const name of ['core::MeshRenderer', 'core::MeshCollider']) {
      for (const [entity, value] of entries<Mesh>(name)) add(entity, [meshHull(value)]);
    }
    for (const [entity] of entries('core::AvatarShape')) add(entity, [AVATAR]);
    for (const [entity] of entries('core::NftShape')) add(entity, [NFT]);
    for (const [entity] of entries('core::TextShape')) add(entity, [TEXT]);
    // Drawn on an avatar or the camera, not at their own place in the scene.
    for (const entity of playerAttachments()) hulls.delete(entity);
    return hulls;
  };

  return {
    preload: () => void loadModels(),
    read: async among => {
      await withTimeout(loadCurrentModels(among), timeoutMs);

      const placed = new Map<Entity, Hull[]>();
      for (const [entity, hulls] of localHulls()) {
        if (among ? !among.has(entity) : !context.isInView(entity)) continue;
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
      const { waiting } = cache;
      cache = createCache();
      for (const release of waiting) release();
    },
  };
}
