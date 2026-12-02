import type { Entity, TransformType } from '@dcl/ecs';
import { Quaternion, Vector3 } from '@dcl/ecs-math';

import { EDITOR_BUS_CHANNEL } from '@dcl/inspector-bevy-protocol';
import type {
  AgentToPage,
  AvatarHitbox,
  BusEnvelope,
  PageToScene,
} from '@dcl/inspector-bevy-protocol';
import type { BevySceneContext } from './BevySceneContext';

/**
 * Make the scene's NPCs clickable in the Bevy viewport. The engine gives a scene's avatars no
 * collider, so a click passes through them; this posts each NPC's pose to the editor agent,
 * which puts an invisible pointer box over it and reports a hit as a pick of the NPC.
 *
 * Only while editing: a running scene gets an empty set, so its NPCs behave as players will see
 * them. The boxes live in the agent's scene, so the published scene never has them.
 */

const AVATAR_SHAPE = 'core::AvatarShape';
// Below this are reserved entities: an AvatarShape on the Player changes the player's own avatar.
const FIRST_SCENE_ENTITY = 512;
const ROOT = 0 as Entity;

interface Channel {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface AvatarHitboxesBridgeOptions {
  context: Pick<
    BevySceneContext,
    'onChange' | 'editorComponents' | 'engine' | 'getForwardableComponent' | 'Transform'
  >;
  isRunning(): boolean;
  /** Test seam: the channel to post on. Defaults to a real BroadcastChannel. */
  channel?: Channel;
}

export interface AvatarHitboxesBridge {
  /** Re-post after the run state changes. */
  refresh(): void;
  disconnect(): void;
}

/**
 * An entity's world pose, composed down its Transform.parent chain (world = parent ⊗ local), so
 * a parent's rotation and scale reach the child's position, rotation and scale alike. Exact for
 * uniform scale; a non-uniform parent scale under a rotated child shears, which a box can't
 * follow. Null when the entity has no Transform.
 */
function getWorldPose(
  entity: Entity,
  getTransform: (entity: Entity) => TransformType | null,
): Pick<TransformType, 'position' | 'rotation' | 'scale'> | null {
  const chain: TransformType[] = [];
  let current: Entity | undefined = entity;
  // Bound the walk so a malformed cyclic parent chain can't spin forever.
  while (current !== undefined && current !== ROOT && chain.length < 1024) {
    const transform = getTransform(current);
    if (!transform) break;
    chain.push(transform);
    current = transform.parent;
  }
  if (chain.length === 0) return null;
  let position: Vector3.ReadonlyVector3 = Vector3.Zero();
  let rotation: Quaternion.ReadonlyQuaternion = Quaternion.Identity();
  let scale: Vector3.ReadonlyVector3 = Vector3.One();
  for (const local of chain.reverse()) {
    position = Vector3.add(
      position,
      Vector3.rotate(Vector3.multiply(scale, local.position), rotation),
    );
    rotation = Quaternion.multiply(rotation, local.rotation);
    scale = Vector3.multiply(scale, local.scale);
  }
  return { position, rotation, scale };
}

export function createAvatarHitboxesBridge(
  options: AvatarHitboxesBridgeOptions,
): AvatarHitboxesBridge {
  const { context, isRunning } = options;
  const channel = options.channel ?? (new BroadcastChannel(EDITOR_BUS_CHANNEL) as Channel);
  const Hide = context.editorComponents.Hide;
  const avatarShape = context.getForwardableComponent(AVATAR_SHAPE);

  let lastPosted: string | undefined;

  const collect = (): AvatarHitbox[] => {
    if (!avatarShape || isRunning()) return [];
    const npcs: Entity[] = [];
    for (const [entity] of context.engine.getEntitiesWith(avatarShape)) {
      if (entity < FIRST_SCENE_ENTITY || Hide.getOrNull(entity)?.value) continue;
      npcs.push(entity);
    }
    const hitboxes: AvatarHitbox[] = [];
    for (const entity of npcs) {
      const pose = getWorldPose(entity, e => context.Transform.getOrNull(e));
      if (!pose) continue;
      const { position, rotation, scale } = pose;
      hitboxes.push({
        entity,
        position: { x: position.x, y: position.y, z: position.z },
        rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
        scale: { x: scale.x, y: scale.y, z: scale.z },
      });
    }
    return hitboxes;
  };

  const post = (force = false) => {
    const msg: PageToScene = { kind: 'set-avatar-hitboxes', hitboxes: collect() };
    const serialized = JSON.stringify(msg);
    // A forced post answers an agent (re)boot, which lost the boxes.
    if (!force && serialized === lastPosted) return;
    lastPosted = serialized;
    const envelope: BusEnvelope = { to: 'scene', msg };
    channel.postMessage(envelope);
  };

  const watched = new Set([
    avatarShape?.componentId,
    context.Transform.componentId,
    Hide.componentId,
  ]);
  const off = context.onChange((_entity, _op, component) => {
    // An entity delete carries no component.
    if (!component || watched.has(component.componentId)) post();
  });

  channel.onmessage = ({ data }: { data: unknown }) => {
    if (!data || typeof data !== 'object') return;
    const env = data as Partial<BusEnvelope>;
    if (env.to !== 'page' || !env.msg || typeof env.msg !== 'object') return;
    if ((env.msg as AgentToPage).kind === 'editor-ready') post(true);
  };

  post();

  return {
    refresh: () => post(),
    disconnect: () => {
      channel.onmessage = null;
      off();
      channel.close();
    },
  };
}
