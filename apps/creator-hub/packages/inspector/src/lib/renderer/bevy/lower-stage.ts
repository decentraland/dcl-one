import { STAGE_DEPTH } from '@dcl/inspector-bevy-protocol';
import type { Entity, TransformType } from '@dcl/ecs';

import { isStaged } from '../../sdk/stage';

/** Where the engine draws it: an open blueprint is far below the scene, out of its landscape. */
export function lowerStage<T extends { position?: TransformType['position']; parent?: unknown }>(
  entity: Entity,
  transform: T,
): T {
  if (transform.parent || !isStaged(entity)) return transform;
  const { x, y, z } = transform.position ?? { x: 0, y: 0, z: 0 };
  return { ...transform, position: { x, y: y - STAGE_DEPTH, z } };
}
