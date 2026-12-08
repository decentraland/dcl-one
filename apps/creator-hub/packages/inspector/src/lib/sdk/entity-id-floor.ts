import type { Entity, IEntityContainer } from '@dcl/ecs';
import { createEntityContainer } from '@dcl/ecs/dist/engine/entity';

/**
 * Entity-id floor for editor-authored entities (#1468). The Bevy scene runs in its own engine
 * and allocates entities from code, so an editor entity could reuse a live code id. The active
 * renderer publishes its highest live entity number here, and the inspector engine allocates
 * above it. Only Bevy sets it; Babylon leaves it 0, a pass-through.
 */

// Ids pack a 16-bit number (low) and version (high). The floor is a number floor, so raw ids
// are masked to the low 16 bits and the floor stays below the number space (#1468).
const ENTITY_NUMBER_MASK = 0xffff;
// Floor at or above this would leave no allocatable id.
const MAX_FLOOR = ENTITY_NUMBER_MASK - 1;

// Module-level: assumes one editor session. Concurrent engines would need per-instance state.
let floor = 0;

export function getEntityIdFloor(): number {
  return floor;
}

/** Raises the floor to the renderer's max live entity number. Monotonic, and capped below the number space. */
export function setEntityIdFloor(maxLiveEntityNumber: number): void {
  const next = maxLiveEntityNumber & ENTITY_NUMBER_MASK;
  if (next > floor && next <= MAX_FLOOR) floor = next;
}

export function resetEntityIdFloor(): void {
  floor = 0;
}

/**
 * Parses the engine's `/scene_entities` reply into the highest live entity number. Versions
 * are masked off, or a reloaded scene's ids would exceed the number space.
 */
export function parseMaxLiveEntityId(sceneEntitiesReply: string): number {
  let max = 0;
  for (const line of sceneEntitiesReply.split('\n')) {
    const n = Number(line.trim());
    if (!Number.isFinite(n)) continue;
    const number = n & ENTITY_NUMBER_MASK;
    if (number > max) max = number;
  }
  return max;
}

/** Entity container that pushes fresh ids past the floor and delegates everything else. */
export function createFloorEntityContainer(): IEntityContainer {
  const inner = createEntityContainer();
  return {
    ...inner,
    generateEntity(networked?: boolean): Entity {
      let entity = inner.generateEntity(networked);
      // Skip ids whose number is at or below the floor, bounded so a bad floor cannot spin.
      let guard = 0;
      while (
        floor > 0 &&
        ((entity as number) & ENTITY_NUMBER_MASK) < floor &&
        guard++ < ENTITY_NUMBER_MASK
      ) {
        entity = inner.generateEntity(networked);
      }
      return entity;
    },
  };
}
