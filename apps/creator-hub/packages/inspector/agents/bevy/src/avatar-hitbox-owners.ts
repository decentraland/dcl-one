/** Which NPC each hitbox from avatar-hitboxes.ts stands for, kept apart so the gizmo's pick handler does not import avatar-hitboxes.ts (which imports the gizmo). */

/** Mesh name of `assets/avatar_hitbox.glb`. Hits are told apart by mesh name, since the agent's and the inspected scene both number entities from 512. */
export const AVATAR_HITBOX_MESH = 'editor_avatar_hitbox_collider';

const ownerOf = new Map<number, number>();

export function registerAvatarHitbox(hitbox: number, entity: number): void {
  ownerOf.set(hitbox, entity);
}

export function clearAvatarHitboxOwners(): void {
  ownerOf.clear();
}

/** The scene entity a raycast hit on `id` stands for: the NPC for a hitbox, the entity itself otherwise, and null for a dropped hitbox. */
export function resolveAvatarHitbox(id: number, meshName: string | undefined): number | null {
  if (meshName !== AVATAR_HITBOX_MESH) return id;
  return ownerOf.get(id) ?? null;
}
