import { engine, Transform, GltfContainer, ColliderLayer } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { Vector3 } from '@dcl/sdk/math';
import type { AvatarHitbox } from '@dcl/inspector-bevy-protocol';

import { getSceneOffset } from './gizmo';
import { clearAvatarHitboxOwners, registerAvatarHitbox } from './avatar-hitbox-owners';

/**
 * The engine collides scene raycasts with colliders only and gives NPCs none, so clicks pass through them. Each NPC gets an invisible glTF collider box (glTF hits carry the mesh name AVATAR_HITBOX_MESH; MeshCollider hits do not); the pick handler maps a hit on it back to the NPC.
 */

const HITBOX_GLB = 'assets/avatar_hitbox.glb';
const HITBOX_WIDTH = 0.8;
const HITBOX_HEIGHT = 1.9;

let roots: Entity[] = [];

function clear(): void {
  for (const root of roots) engine.removeEntityWithChildren(root);
  roots = [];
  clearAvatarHitboxOwners();
}

let lastHitboxes: AvatarHitbox[] = [];

export function redrawAvatarHitboxes(): void {
  setAvatarHitboxes(lastHitboxes);
}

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
      position: Vector3.create(0, HITBOX_HEIGHT / 2, 0),
      scale: Vector3.create(HITBOX_WIDTH, HITBOX_HEIGHT, HITBOX_WIDTH),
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
