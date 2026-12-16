import { engine, Transform, GltfContainer, ColliderLayer } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Vector3 } from '@dcl/sdk/math';
import { AVATAR_HITBOX } from '@dcl/inspector-bevy-protocol';
import type { AvatarHitbox } from '@dcl/inspector-bevy-protocol';

import { getSceneOffset } from './gizmo';
import { clearAvatarHitboxOwners, registerAvatarHitbox } from './avatar-hitbox-owners';

/**
 * The engine collides scene raycasts with colliders only, and gives a scene's NPCs none, so a
 * viewport click passes through them. Put an invisible pointer box over each NPC the inspector
 * reports; the pick handler maps a hit on it back to the NPC's entity.
 *
 * The box is a glTF collider rather than a MeshCollider because the engine reports a glTF
 * collider's mesh name with each hit (AVATAR_HITBOX_MESH), and a MeshCollider's hit carries none.
 */

// A 1 m cube centred on its origin whose only mesh is the collider AVATAR_HITBOX_MESH.
const HITBOX_GLB = 'assets/avatar_hitbox.glb';

let roots: Entity[] = [];

function clear(): void {
  for (const root of roots) engine.removeEntityWithChildren(root);
  roots = [];
  clearAvatarHitboxOwners();
}

// The last set the inspector sent, redrawn when the scene offset changes.
let lastHitboxes: AvatarHitbox[] = [];

/** Redraw the current NPC hitboxes at the current scene offset. */
export function redrawAvatarHitboxes(): void {
  setAvatarHitboxes(lastHitboxes);
}

/** Replace the NPC hitboxes with `hitboxes` (empty clears them). */
export function setAvatarHitboxes(hitboxes: AvatarHitbox[]): void {
  clear();
  lastHitboxes = hitboxes;
  const offset = getSceneOffset();
  for (const { entity, position, rotation, scale } of hitboxes) {
    const root = engine.addEntity();
    Transform.create(root, {
      position: Vector3.add(Vector3.create(position.x, position.y, position.z), offset),
      rotation,
      scale,
    });
    const hitbox = engine.addEntity();
    Transform.create(hitbox, {
      position: Vector3.create(0, AVATAR_HITBOX.height / 2, 0),
      scale: Vector3.create(AVATAR_HITBOX.width, AVATAR_HITBOX.height, AVATAR_HITBOX.width),
      parent: root,
    });
    GltfContainer.create(hitbox, {
      src: HITBOX_GLB,
      invisibleMeshesCollisionMask: ColliderLayer.CL_POINTER,
    });
    registerAvatarHitbox(hitbox as number, entity);
    roots.push(root);
  }
}
