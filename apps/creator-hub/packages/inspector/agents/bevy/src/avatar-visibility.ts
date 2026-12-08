import { engine, AvatarModifierArea, AvatarModifierType, Transform } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Vector3 } from '@dcl/sdk/math';

/**
 * Hide/show the player's avatar in the editor viewport. The SDK's `AvatarModifierArea` with `AMT_HIDE_AVATARS` also hides the local player (a portable scene's area covers wherever the player stands) and needs no permission prompt. One world-sized area owned by the agent hides the avatar; removing it shows it again.
 *
 * It also hides other players inside the area, which only matters while the editor is frozen with the avatar hidden.
 */

// Half the world per axis: any reachable position is inside.
const WORLD_SPAN = 1_000_000;

let hideArea: Entity | null = null;

export function setAvatarVisible(visible: boolean): void {
  if (visible) {
    if (hideArea === null) return;
    engine.removeEntity(hideArea);
    hideArea = null;
    return;
  }
  if (hideArea !== null) return;
  hideArea = engine.addEntity();
  Transform.create(hideArea, { position: Vector3.Zero() });
  AvatarModifierArea.create(hideArea, {
    area: Vector3.create(WORLD_SPAN, WORLD_SPAN, WORLD_SPAN),
    modifiers: [AvatarModifierType.AMT_HIDE_AVATARS],
    excludeIds: [],
    useColliderRange: false,
  });
}
