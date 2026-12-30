import type { Emitter } from '../utils/emitter';
import type { Entity, IEngine, TransformType } from '@dcl/ecs';
import { Quaternion, Vector3 } from '@dcl/ecs-math';

import type { createOperations } from '../sdk/operations';
import type { EditorComponents, SdkComponents } from '../sdk/components';
import { findCopy } from '../sdk/blueprints/copies';
import { areBlueprintsEnabled } from '../sdk/blueprints/switch';
import { isTop } from '../sdk/stage';
import { getAncestors, getNodes, isAncestor, mapNodes } from '../sdk/nodes';
import {
  snapPositionValue,
  snapRotationValue,
  snapScaleValue,
} from '../babylon/decentraland/snap-manager';
import type { PickModifiers, PickTarget, RendererEvents, Stage } from './types';

/**
 * The minimal surface the reverse-channel handler needs from a renderer's scene
 * engine: an `@dcl/ecs` engine plus engine-bound operations, editor components,
 * the Transform component, and an event bus. Babylon's SceneContext satisfies
 * this; any renderer provides the same shape. Keeping it an interface — not the
 * Babylon SceneContext — is what lets any renderer reuse the handler.
 */
export interface ReverseChannelTarget {
  engine: IEngine;
  operations: ReturnType<typeof createOperations>;
  editorComponents: EditorComponents;
  Transform: SdkComponents['Transform'];
  rendererEvents: Emitter<RendererEvents>;
}

/**
 * The inspector-side handler for the renderer's reverse channel.
 *
 * The renderer is a pure input/render device: it picks, classifies, and drags,
 * then *emits* what happened (`pick`, `gizmoCommit`). It never mutates ECS
 * itself. This module is the single place that turns those events into ECS
 * operations — the inspector owning every scene edit. Any renderer reuses this
 * exact handler by emitting the same events against its own scene engine.
 */
// A multiplicative scale gizmo can never recover a zero scale (0 × factor = 0),
// and a drag can otherwise produce one (a tiny factor, or the snap step rounding
// a small result to 0). Like Babylon's ScaleGizmo `minScaleValue`, keep both the
// base and the merged result at least MIN_SCALE in magnitude, preserving sign
// (0 counts as positive).
const MIN_SCALE = 0.01;

function clampScaleComponent(value: number): number {
  if (Math.abs(value) >= MIN_SCALE) return value;
  return value < 0 ? -MIN_SCALE : MIN_SCALE;
}

function clampScale(scale: { x: number; y: number; z: number }) {
  return {
    x: clampScaleComponent(scale.x),
    y: clampScaleComponent(scale.y),
    z: clampScaleComponent(scale.z),
  };
}

export interface ReverseChannelOptions {
  /**
   * How the renderer's `gizmoCommit` expresses rotation + scale:
   *  - `false` (default): ABSOLUTE — the committed value IS the entity's new
   *    rotation/scale (Babylon drags the local node and emits its final value).
   *    The merge SETS them.
   *  - `true`: DELTAS — a renderer that can't read the entity's base transform
   *    (the Bevy agent, in a separate engine) sends rotation as a WORLD-frame
   *    delta quaternion and scale as a per-axis multiplier. The merge COMPOSES
   *    (delta ⊗ current) / MULTIPLIES onto the current value.
   * Position is ABSOLUTE in both modes (the anchor is known up front).
   */
  gizmoDeltas?: boolean;
  /**
   * Called when a viewport pick lands on an entity that ISN'T in the authored tree
   * (`Nodes`) — i.e. an entity created by the running scene's code, which appears
   * only on Play and can't be edited in the editor (#1418). The handler skips
   * selecting it; the caller uses this to surface feedback (a toast). Absent → the
   * pick is silently ignored (the previous behaviour: selecting a non-node entity
   * did nothing useful).
   */
  onPickUnauthored?: (entity: number) => void;
}

/**
 * The handler of the scene, which gives way to one for the open blueprint while that is shown: its
 * edits and its selection are its own.
 */
export function connectStagedReverseChannel(
  scene: ReverseChannelTarget,
  options: ReverseChannelOptions = {},
): { disconnect: () => void; showStage: (stage: Stage | null) => void } {
  let disconnect = connectReverseChannel(scene, options);
  return {
    disconnect: () => disconnect(),
    showStage(stage) {
      disconnect();
      const target = stage && {
        engine: stage.sdk.engine,
        operations: stage.sdk.operations,
        editorComponents: stage.sdk.components,
        Transform: stage.sdk.components.Transform,
        rendererEvents: scene.rendererEvents,
      };
      disconnect = connectReverseChannel(target ?? scene, options);
    },
  };
}

/** How far apart a double click and what it hit can be told. */
const DOUBLE_CLICK_MS = 600;

export function connectReverseChannel(
  context: ReverseChannelTarget,
  options: ReverseChannelOptions = {},
): () => void {
  const { engine, operations, editorComponents } = context;
  const gizmoDeltas = options.gizmoDeltas ?? false;

  // Locked or hidden entities can't be selected from the viewport (a default ground is
  // locked so it isn't moved by accident; a hidden entity is invisible).
  function isSelectable(entity: Entity): boolean {
    return (
      !editorComponents.Lock.getOrNull(entity)?.value &&
      !editorComponents.Hide.getOrNull(entity)?.value
    );
  }

  function expandAncestors(entities: Entity[]) {
    const ancestors = new Set(entities.flatMap(entity => [...getAncestors(engine, entity)]));
    const nodes = mapNodes(engine, node =>
      isAncestor(ancestors, node.entity) ? { ...node, open: true } : node,
    );
    operations.updateValue(editorComponents.Nodes, engine.RootEntity, { value: nodes });
  }

  function clearSelection() {
    operations.updateSelectedEntity(engine.RootEntity);
    void operations.dispatch();
  }

  // A renderer can tell of the second click before what it hit, or after.
  let lastCopy: { entity: Entity; at: number } | null = null;
  let doubleClickedAt = -Infinity;

  function openDoubleClicked() {
    const now = performance.now();
    if (!lastCopy || Math.max(now - lastCopy.at, now - doubleClickedAt) > DOUBLE_CLICK_MS) return;
    const { entity } = lastCopy;
    lastCopy = null;
    doubleClickedAt = -Infinity;
    context.rendererEvents.emit('openCopy', { entity });
  }

  function applyPick(target: PickTarget, modifiers: PickModifiers) {
    lastCopy = null;
    switch (target.kind) {
      case 'entity': {
        // Entities the running scene created in CODE (they appear only on Play)
        // aren't in the authored tree (`Nodes`), so they have no inspector node to
        // select or edit — clicking one did nothing. Surface that via
        // onPickUnauthored (a toast) and don't touch selection (#1418).
        const isAuthored = getNodes(engine).some(node => node.entity === target.entity);
        if (!isAuthored) {
          options.onPickUnauthored?.(target.entity);
          break;
        }
        const copy = areBlueprintsEnabled() ? findCopy(engine, target.entity) : null;
        const entity = copy && !modifiers.alt ? copy.top : target.entity;
        if (!isSelectable(target.entity) || !isSelectable(entity)) {
          // It counts as empty space, except to a multi-select click: that one meant to
          // add an item, so it must not cost the items already selected.
          if (!modifiers.multi) clearSelection();
          break;
        }
        expandAncestors([entity]);
        operations.updateSelectedEntity(entity, modifiers.multi);
        // Selecting an entity clears any spawn-point selection (renderer-side
        // spawn state is already cleared by the renderer before emitting).
        void operations.dispatch();
        if (copy && !modifiers.alt && !modifiers.multi) {
          lastCopy = { entity, at: performance.now() };
          openDoubleClicked();
        }
        break;
      }
      case 'spawnPoint': {
        // The renderer already updated its own spawn-point selection; mirror it
        // into ECS selection (Player when a spawn point is selected, Root when
        // toggled off).
        operations.updateSelectedEntity(target.selected ? engine.PlayerEntity : engine.RootEntity);
        void operations.dispatch();
        break;
      }
      case 'empty': {
        clearSelection();
        break;
      }
    }
  }

  function applyAreaSelect({ entities, mode }: RendererEvents['areaSelect']) {
    const authored = new Set(getNodes(engine).map(node => node.entity));
    // One selected from the tree, or locked since, can still be taken out of the selection.
    const whole = areBlueprintsEnabled()
      ? new Set(entities.map(entity => findCopy(engine, entity)?.top ?? entity))
      : entities;
    const affected = [...whole].filter(
      entity => authored.has(entity) && (mode === 'remove' || isSelectable(entity)),
    );
    if (mode !== 'remove' && affected.length > 0) expandAncestors(affected);
    operations.updateSelectedEntities(affected, mode);
    void operations.dispatch();
  }

  // A gizmoCommit writes Transforms but defers dispatch: a drag emits one commit
  // per entity and the batch is flushed once on gizmoCommitEnd, keeping it a
  // single engine update / undo step. `pendingCommit` guards against a renderer
  // that emits commits but never the matching End (an exception mid-drag, a
  // dropped out-of-process message, a buggy third-party renderer) — which would
  // otherwise leave a written-but-unflushed Transform that the next unrelated
  // dispatch silently absorbs, corrupting undo history.
  let pendingCommit = false;

  function flushPending() {
    if (!pendingCommit) return;
    pendingCommit = false;
    void operations.dispatch();
  }

  /** The local rotation after a turn about axes of the world, whatever the parents' own turn. */
  function rotateInWorld({ parent, rotation }: TransformType, delta: Quaternion): Quaternion {
    let above = Quaternion.Identity();
    const seen = new Set<Entity>();
    for (let at = parent; at && !seen.has(at); ) {
      seen.add(at);
      const transform: TransformType | null = context.Transform.getOrNull(at);
      if (!transform) break;
      above = Quaternion.multiply(transform.rotation, above);
      at = transform.parent;
    }
    const { x, y, z, w } = above;
    const inverse = Quaternion.create(-x, -y, -z, w);
    const local = Quaternion.multiply(Quaternion.multiply(inverse, delta), above);
    return Quaternion.multiply(local, rotation);
  }

  // Merge a renderer's gizmo commit onto an entity's current Transform. Position
  // is always ABSOLUTE (the anchor is known up front). Rotation + scale depend on
  // `gizmoDeltas`:
  //  - absolute (Babylon): the committed value IS the new rotation/scale — SET it.
  //  - delta (Bevy agent, separate engine, can't read the base): rotation is a
  //    WORLD-frame delta quaternion (new = delta ⊗ current — for a locally-aligned
  //    ring the normal is the entity's rotated axis, so the same composition
  //    applies the delta about the local axis); scale is a per-axis multiplier.
  // Values are snapped AUTHORITATIVELY here when the editor's snap is enabled —
  // the renderer only quantizes its feedback; the merge quantizes where it lands.
  function mergeTransform(
    entity: Entity,
    current: TransformType,
    t: {
      position?: { x: number; y: number; z: number };
      rotation?: { x: number; y: number; z: number; w: number };
      scale?: { x: number; y: number; z: number };
    },
  ): TransformType {
    // Where the top of an open blueprint stands is each copy's own.
    const isPlaced = !isTop(engine, entity);
    const position = isPlaced && t.position ? snapPositionValue(t.position) : undefined;
    const rotation =
      isPlaced && t.rotation
        ? snapRotationValue(gizmoDeltas ? rotateInWorld(current, t.rotation) : t.rotation)
        : undefined;
    // Scale: clamp away from 0 first (so a zeroed entity is recoverable). In delta
    // mode multiply onto the current scale; in absolute mode use the value as-is.
    // Snap, then clamp again (snapping can round a small result back to 0).
    const scale = t.scale
      ? clampScale(
          snapScaleValue(
            gizmoDeltas ? Vector3.multiply(clampScale(current.scale), t.scale) : t.scale,
          ),
        )
      : undefined;
    return {
      ...current,
      ...(position ? { position } : {}),
      ...(rotation ? { rotation } : {}),
      ...(scale ? { scale } : {}),
    };
  }

  type PreviewTransform = RendererEvents['previewTransforms']['transforms'][number];

  function toPreview(entity: PreviewTransform['entity'], m: TransformType): PreviewTransform {
    return { entity, position: m.position, rotation: m.rotation, scale: m.scale, parent: m.parent };
  }

  function emitPreview(merged: PreviewTransform[]) {
    if (merged.length > 0) context.rendererEvents.emit('previewTransforms', { transforms: merged });
  }

  // The merged result is also emitted as `previewTransforms`: the commit lands in
  // the renderer's engine, which the inspector UI cannot read, and reaches the
  // inspector's own engine only after the dispatch. The Transform panel shows the
  // value from this event until then.
  function applyGizmoCommit(transforms: RendererEvents['gizmoCommit']['transforms']) {
    const merged: PreviewTransform[] = [];
    for (const t of transforms) {
      const current = context.Transform.getOrNull(t.entity);
      if (!current) continue;
      pendingCommit = true;
      const m = mergeTransform(t.entity, current, t);
      operations.updateValue(context.Transform, t.entity, m);
      merged.push(toPreview(t.entity, m));
    }
    emitPreview(merged);
  }

  // Live (mid-drag) preview: merge the delta onto the current Transform exactly
  // like a commit, but emit the absolute result as `previewTransforms` instead of
  // writing the CRDT. An out-of-process renderer (Bevy) previews these in its
  // engine directly, and the Transform panel shows them, so the entity tracks the
  // gizmo every frame WITHOUT a CRDT write / undo entry per frame — the
  // authoritative write is the drag-end commit.
  function applyGizmoPreview(transforms: RendererEvents['gizmoDrag']['transforms']) {
    const merged: PreviewTransform[] = [];
    for (const t of transforms) {
      const current = context.Transform.getOrNull(t.entity);
      if (!current) continue;
      merged.push(toPreview(t.entity, mergeTransform(t.entity, current, t)));
    }
    emitPreview(merged);
  }

  // Any pick mid-drag flushes the pending gizmo batch first, so its write can't
  // be silently folded into the selection dispatch.
  const onPick = ({ target, modifiers }: RendererEvents['pick']) => {
    flushPending();
    applyPick(target, modifiers);
  };
  const onDoubleClick = () => {
    doubleClickedAt = performance.now();
    openDoubleClicked();
  };
  const onAreaSelect = (event: RendererEvents['areaSelect']) => {
    flushPending();
    applyAreaSelect(event);
  };
  const onGizmoCommit = ({ transforms }: RendererEvents['gizmoCommit']) =>
    applyGizmoCommit(transforms);
  const onGizmoPreview = ({ transforms }: RendererEvents['gizmoDrag']) =>
    applyGizmoPreview(transforms);
  const onGizmoCommitEnd = () => flushPending();

  context.rendererEvents.on('pick', onPick);
  context.rendererEvents.on('doubleClick', onDoubleClick);
  context.rendererEvents.on('areaSelect', onAreaSelect);
  context.rendererEvents.on('gizmoCommit', onGizmoCommit);
  context.rendererEvents.on('gizmoDrag', onGizmoPreview);
  context.rendererEvents.on('gizmoCommitEnd', onGizmoCommitEnd);

  return () => {
    context.rendererEvents.off('doubleClick', onDoubleClick);
    // Flush any drag still in flight at teardown rather than stranding the write.
    flushPending();
    context.rendererEvents.off('pick', onPick);
    context.rendererEvents.off('areaSelect', onAreaSelect);
    context.rendererEvents.off('gizmoCommit', onGizmoCommit);
    context.rendererEvents.off('gizmoDrag', onGizmoPreview);
    context.rendererEvents.off('gizmoCommitEnd', onGizmoCommitEnd);
  };
}
