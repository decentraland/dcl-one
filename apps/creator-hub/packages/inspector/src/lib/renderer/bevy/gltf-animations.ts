import type { Entity } from '@dcl/ecs';

import { parseGltfJson } from '../../utils/gltf';

/**
 * Animation clip names of an entity's GLTF, parsed from the model file. The engine's
 * copy refreshes only on a scene tick, which an edit must not trigger.
 * Unnamed clips are `Animation<index>`, as in the engine's GltfNames::extract.
 */

export function parseGltfAnimationNames(bytes: Uint8Array): string[] {
  const animations = parseGltfJson(bytes)?.animations as { name?: unknown }[] | undefined;
  if (!Array.isArray(animations)) return [];
  return animations.map((animation, index) =>
    typeof animation?.name === 'string' && animation.name !== ''
      ? animation.name
      : `Animation${index}`,
  );
}

export interface GltfAnimationsLookupOptions {
  getSrc: (entity: Entity) => string | null;
  loadAsset: (src: string) => Promise<Uint8Array | null>;
  srcWaitMs?: number;
  srcPollMs?: number;
}

export interface GltfAnimationsLookup {
  query(entity: Entity): Promise<string[]>;
  dispose(): void;
}

const DEFAULT_SRC_WAIT_MS = 2000;
const DEFAULT_SRC_POLL_MS = 100;

export function createGltfAnimationsLookup(
  options: GltfAnimationsLookupOptions,
): GltfAnimationsLookup {
  const srcWaitMs = options.srcWaitMs ?? DEFAULT_SRC_WAIT_MS;
  const srcPollMs = options.srcPollMs ?? DEFAULT_SRC_POLL_MS;
  let disposed = false;
  const inflightBySrc = new Map<string, Promise<string[]>>();
  const sleepers = new Set<() => void>();

  const sleep = (): Promise<void> =>
    new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer);
        sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, srcPollMs);
      sleepers.add(wake);
    });

  // A dropped model's GltfContainer may reach the engine a beat after selection.
  const awaitSrc = async (entity: Entity): Promise<string | null> => {
    const deadline = Date.now() + srcWaitMs;
    while (!disposed) {
      const src = options.getSrc(entity);
      if (src) return src;
      if (Date.now() >= deadline) return null;
      await sleep();
    }
    return null;
  };

  const readNames = (src: string): Promise<string[]> => {
    const pending = inflightBySrc.get(src);
    if (pending) return pending;
    const promise = options
      .loadAsset(src)
      .then(bytes => (bytes && !disposed ? parseGltfAnimationNames(bytes) : []))
      .catch(() => [])
      .finally(() => {
        inflightBySrc.delete(src);
      });
    inflightBySrc.set(src, promise);
    return promise;
  };

  const query = async (entity: Entity): Promise<string[]> => {
    const src = await awaitSrc(entity);
    return src ? readNames(src) : [];
  };

  const dispose = () => {
    disposed = true;
    for (const wake of Array.from(sleepers)) wake();
  };

  return { query, dispose };
}
