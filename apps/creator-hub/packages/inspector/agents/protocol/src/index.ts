/**
 * The `dcl-editor-bus` message protocol: the single source of truth for the same-origin
 * BroadcastChannel between the inspector and the Bevy editor-agent scene. It stays pure
 * types and constants with zero imports, so both sides bundle it with their own
 * toolchains. Vectors are `{x,y,z}` and entity ids are numbers.
 */

export const EDITOR_BUS_CHANNEL = 'dcl-editor-bus';

export interface BusVec3 {
  x: number;
  y: number;
  z: number;
}

export interface BusQuat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export type GizmoMode = 'translate' | 'rotate' | 'scale' | 'free';

export type CameraMode = 'avatar' | 'free';

export interface FlyInput {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
}

export interface SpawnArea {
  center: BusVec3;
  halfExtents: { x: number; z: number };
  isDefault: boolean;
  facingY?: number;
  cameraTarget?: BusVec3;
  index: number;
}

export interface BrokenAsset {
  entity: number;
  position: BusVec3;
}

export type BusActivity =
  | { kind: 'pointerTarget'; entity: number; point?: BusVec3; meshName?: string }
  | { kind: 'sceneClick'; entity: number; point?: BusVec3; meshName?: string }
  | { kind: 'playerMove'; position: BusVec3 };

export interface AvatarHitbox {
  entity: number;
  position: BusVec3;
  rotation: BusQuat;
  scale: BusVec3;
}

export type AgentToPage =
  | { kind: 'pick'; entity: number; shift: boolean; ctrl: boolean }
  // A committed gizmo drag. Only the changed fields are sent and the inspector merges them
  // into the entity's Transform. Position is absolute. Rotation is a world-frame delta about
  // the ring's normal (new = delta ⊗ current); scale is a per-axis multiplier (new = current * factor).
  | {
      kind: 'gizmoCommit';
      transforms: {
        entity: number;
        position?: BusVec3;
        rotation?: BusQuat;
        scale?: BusVec3;
      }[];
    }
  | { kind: 'gizmoCommitEnd' }
  // A live (mid-drag) update: the same deltas as `gizmoCommit`, previewed without touching
  // the CRDT or undo history. The commit at release makes the whole drag one undo step.
  | {
      kind: 'gizmoPreview';
      transforms: {
        entity: number;
        position?: BusVec3;
        rotation?: BusQuat;
        scale?: BusVec3;
      }[];
    }
  | { kind: 'drop-point'; id: number; position: BusVec3 | null }
  | { kind: 'spawn-gizmo-commit'; position: BusVec3 }
  | { kind: 'spawn-pick'; index: number; target: 'position' | 'cameraTarget' }
  | { kind: 'camera-pose'; position: BusVec3; target: BusVec3 }
  // Sent once the agent is listening, so the host can re-send one-shot state such as spawn
  // areas (#1374). Also fires after an engine reboot (#1369, #1376).
  | { kind: 'editor-ready' }
  // A Stop/reset finished: the reloaded scene is re-pinned and re-frozen, or the agent gave
  // up (`ok:false`). The host waits for this before re-enabling Play and replaying overrides (#1420, #1421).
  | { kind: 'reset-complete'; ok: boolean }
  | { kind: 'scene-error'; message: string }
  | { kind: 'hover'; entity: number }
  | { kind: 'activity'; activity: BusActivity };

export interface SelectionEntity {
  entity: number;
  position: BusVec3;
  rotation: BusQuat;
}

export type PageToScene =
  | {
      kind: 'set-selection';
      entities: SelectionEntity[];
      // Entity ids to outline (render-only). Broader than `entities`: includes locked entities
      // (#1444). Omitted by old callers, which fall back to `entities`.
      highlight?: number[];
      alignToWorld: boolean;
      snap: { position: number; rotation: number; scale: number } | null;
      mode: GizmoMode;
    }
  | { kind: 'query-drop-point'; id: number; ndc?: { x: number; y: number } }
  | { kind: 'set-camera'; mode: CameraMode }
  | { kind: 'focus-camera'; position: BusVec3 }
  | { kind: 'reset-camera'; position: BusVec3 }
  | { kind: 'zoom-camera'; delta: number }
  | { kind: 'set-spawn-gizmo'; position: BusVec3 | null }
  // The inspected scene's base parcel (`scene.json` `scene.base`). Scene-local bus positions
  // are relative to its south-west corner; the live scene info lists parcels but not the base.
  // Sent on `editor-ready` and whenever the base changes.
  | { kind: 'set-scene-base'; base: { x: number; y: number } }
  | { kind: 'set-spawn-areas'; areas: SpawnArea[]; shown: boolean }
  | { kind: 'set-broken-assets'; assets: BrokenAsset[] }
  | { kind: 'set-avatar-hitboxes'; hitboxes: AvatarHitbox[] }
  | { kind: 'set-scene-frozen'; frozen: boolean }
  | { kind: 'reset-scene' }
  // Fly-camera keys held on the host. The inspector swallows WASD/Space/E/Q on the engine
  // window while the free camera is active and forwards their held state here (Q has no
  // InputAction). Each flag is keydown → true, keyup → false. Ignored outside free-camera mode.
  | ({ kind: 'set-fly-input' } & FlyInput)
  | { kind: 'set-avatar-visible'; visible: boolean }
  // Enable (default) or disable viewport editing: click-to-pick and gizmo grab (#1458).
  // Disabled lets clicks reach the running scene. The gizmo and spawn handle are not drawn
  // while disabled; state updates still land and re-enabling draws the latest.
  | { kind: 'set-editing-enabled'; enabled: boolean }
  | { kind: 'set-activity-reporting'; enabled: boolean };

export interface BusEnvelope {
  to: 'page' | 'scene';
  msg: AgentToPage | PageToScene;
}
