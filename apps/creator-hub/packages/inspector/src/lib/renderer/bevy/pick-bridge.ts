import type { Emitter } from '../../utils/emitter';
import type { Entity } from '@dcl/ecs';

import { EDITOR_BUS_CHANNEL } from '@dcl/inspector-bevy-protocol';
import type { AgentToPage, BusEnvelope, PageToScene } from '@dcl/inspector-bevy-protocol';
import { groundHeightAt } from '../../logic/ground';
import type { RendererEvents } from '../types';

/**
 * Reverse-channel bridge: the super-user editor-agent scene (a separate SDK7
 * project at `packages/inspector/agents/bevy`, loaded into the engine as a
 * portable experience) does viewport picking + gizmo dragging and posts the
 * results over a same-origin BroadcastChannel; this turns each message into the
 * matching event on the renderer's emitter (`pick`, `gizmoCommit`,
 * `gizmoCommitEnd`). The inspector's reverse-channel handler
 * (connectReverseChannel) then applies them to ECS selection / Transform writes.
 * The wire shapes are the shared `@dcl/inspector-bevy-protocol` package both
 * sides depend on.
 *
 * The stock engine has no console command for viewport interaction, so this
 * BroadcastChannel is the only path — it's allowlisted for super-user scenes on
 * stock bevy-explorer and spans the iframe/worker boundary same-origin.
 *
 * `to:'page'` is agent→inspector; we ignore anything else (incl. our own posts).
 */

/** Validate + narrow a raw bus message to a well-formed agent→inspector one. */
function toAgentMsg(data: unknown): AgentToPage | null {
  if (!data || typeof data !== 'object') return null;
  const env = data as Partial<BusEnvelope>;
  if (env.to !== 'page' || !env.msg || typeof env.msg !== 'object') return null;
  const msg = env.msg as { kind?: unknown };
  if (
    msg.kind === 'pick' &&
    typeof (msg as AgentToPage & { entity?: unknown }).entity === 'number'
  ) {
    return env.msg as AgentToPage;
  }
  if (
    msg.kind === 'gizmoCommit' &&
    Array.isArray((msg as Extract<AgentToPage, { kind: 'gizmoCommit' }>).transforms)
  ) {
    return env.msg as AgentToPage;
  }
  if (
    msg.kind === 'gizmoPreview' &&
    Array.isArray((msg as Extract<AgentToPage, { kind: 'gizmoPreview' }>).transforms)
  ) {
    return env.msg as AgentToPage;
  }
  if (msg.kind === 'gizmoCommitEnd') return env.msg as AgentToPage;
  return null;
}

export interface PickBridgeOptions {
  events: Emitter<RendererEvents>;
  /**
   * Whether the press was made with a multi-select modifier (Shift / Ctrl / Cmd). The
   * agent runs in the wasm sandbox and can't read raw DOM modifiers, so its pick always
   * reports single-select; the host tracks the real modifier state (see
   * modifier-tracker) and supplies it here. Absent → fall back to the agent's
   * own flags (tests / renderers that report their own modifiers).
   */
  isMultiSelect?: () => boolean;
  /** Whether the press was made with Alt, tracked by the host like the modifiers above. */
  isAlt?: () => boolean;
  /**
   * Whether the press being reported became a drag. The agent reports a press's pick on
   * its release, and a drag selects an area instead of what it started on.
   */
  isDrag?: () => boolean;
  /**
   * Convert a committed/previewed gizmo WORLD position into the entity's LOCAL
   * (parent-relative) frame. The agent reports world positions; Transform.position
   * is parent-relative, so a nested child would otherwise be written its world
   * position as if local and jump by the parent's offset. Absent → positions pass
   * through unchanged (root-only scenes / tests).
   */
  worldToLocalPosition?: (
    entity: Entity,
    world: { x: number; y: number; z: number },
  ) => { x: number; y: number; z: number };
  /**
   * Test seam: the BroadcastChannel-like object to listen on. Defaults to a real
   * `BroadcastChannel('dcl-editor-bus')`. Tests inject a fake.
   */
  channel?: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage?(data: unknown): void;
    close(): void;
  };
}

/**
 * Translate agent reverse-channel messages into renderer events. Returns a
 * disconnect fn that detaches the listener and closes the channel.
 */
function onGroundPosition(p: { x: number; y: number; z: number }, clearance = 0) {
  const height = groundHeightAt(p.x, p.z);
  return height === null ? p : { ...p, y: height + clearance };
}

export function createPickBridge(options: PickBridgeOptions): () => void {
  const { events } = options;
  const channel =
    options.channel ??
    (new BroadcastChannel(EDITOR_BUS_CHANNEL) as unknown as NonNullable<
      PickBridgeOptions['channel']
    >);

  // Map an agent transform → a renderer transform, converting its WORLD position
  // (if any) into the entity's LOCAL frame so a nested child doesn't jump by its
  // parent's offset when written to Transform.position.
  // A free move (`onGround`) first takes the height of the editor tools' ground (a terrain)
  // under its new world position, where there is one.
  // A free move drags on a level plane at the item's starting height. Its height above the
  // ground there, read at the drag's first step, is kept, so a raised or stacked item stays so.
  const clearance = new Map<Entity, number>();
  const clearanceOf = (entity: Entity, p: { x: number; y: number; z: number }) => {
    let value = clearance.get(entity);
    if (value === undefined) {
      const height = groundHeightAt(p.x, p.z);
      value = height === null ? 0 : Math.max(0, p.y - height);
      clearance.set(entity, value);
    }
    return value;
  };

  const toRendererTransform = (
    t: {
      entity: number;
      position?: { x: number; y: number; z: number };
      rotation?: { x: number; y: number; z: number; w: number };
      scale?: { x: number; y: number; z: number };
    },
    onGround = false,
  ) => {
    const entity = t.entity as Entity;
    const world =
      t.position && onGround
        ? onGroundPosition(t.position, clearanceOf(entity, t.position))
        : t.position;
    const position =
      world && options.worldToLocalPosition ? options.worldToLocalPosition(entity, world) : world;
    return { entity, position, rotation: t.rotation, scale: t.scale };
  };

  // The agent draws the free handle on its drag plane; tell it how far the item was
  // lifted onto the ground so the handle stays on the item.
  const postGroundLift = (
    first: { entity: number; position?: { x: number; y: number; z: number } } | undefined,
  ) => {
    const position = first?.position;
    if (!first || !position) return;
    const lift =
      onGroundPosition(position, clearanceOf(first.entity as Entity, position)).y - position.y;
    const msg: PageToScene = { kind: 'gizmo-ground', lift };
    const envelope: BusEnvelope = { to: 'scene', msg };
    channel.postMessage?.(envelope);
  };

  channel.onmessage = ({ data }: { data: unknown }) => {
    const msg = toAgentMsg(data);
    if (msg === null) return;

    switch (msg.kind) {
      case 'pick':
        if (options.isDrag?.()) break;
        events.emit('pick', {
          // entity 0 → clean miss: the reverse channel treats 'empty' as deselect.
          // Otherwise select the hit entity. The hit is a real tree entity; if the
          // scene splits a model's visible mesh and collider into separate
          // entities, the collider carries the physics hit — selecting it is
          // correct (a distinct, selectable node), not a bug.
          target:
            msg.entity === 0 ? { kind: 'empty' } : { kind: 'entity', entity: msg.entity as Entity },
          // The host's modifier state wins (the agent can't read DOM keys);
          // fall back to the agent's flags when no tracker is wired.
          modifiers: {
            multi: options.isMultiSelect?.() ?? (msg.shift || msg.ctrl),
            alt: options.isAlt?.(),
          },
        });
        break;
      case 'gizmoCommit':
        // The agent sends only the field(s) the active gizmo mode changed
        // (translate → position, rotate → rotation, scale → scale); the
        // reverse-channel handler merges them into the entity's existing
        // Transform, preserving the untouched fields + parent. Positions are
        // converted world → local (nested children).
        events.emit('gizmoCommit', {
          transforms: msg.transforms.map(t => toRendererTransform(t, msg.onGround)),
        });
        // The drag is over: the next one reads its items' heights afresh.
        clearance.clear();
        break;
      case 'gizmoPreview':
        // A live mid-drag update (same delta shape). The reverse-channel merges
        // it and re-emits `previewTransforms` for the renderer to show, without a
        // CRDT write / undo entry (the authoritative write is the drag-end commit).
        events.emit('gizmoDrag', {
          transforms: msg.transforms.map(t => toRendererTransform(t, msg.onGround)),
        });
        if (msg.onGround) postGroundLift(msg.transforms[0]);
        break;
      case 'gizmoCommitEnd':
        clearance.clear();
        events.emit('gizmoCommitEnd', undefined);
        break;
    }
  };

  return () => {
    channel.onmessage = null;
    channel.close();
  };
}
