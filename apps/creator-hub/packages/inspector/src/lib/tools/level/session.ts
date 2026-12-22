import type { Entity, TransformType } from '@dcl/ecs';

import type { ToolKeyEvent, ToolOverlayShape, ToolPointerEvent } from '../../renderer/types';
import type { ToolContext, ToolSession } from '../types';
import type { Block } from './block';
import {
  DEFAULT_MATERIAL,
  PALETTE,
  bakeBlock,
  blockPath,
  blockPreview,
  isBlockPath,
  outlineMesh,
  readBlock,
} from './block';
import type { Placement } from './place';
import { closestOnAxis, toLocal, toScene } from './place';
import type { Vec3 } from './solid';
import { boxSolid, faceNormal, findFace, pushPull, raycastSolid, solidEdges } from './solid';

export const TRANSFORM = 'core::Transform';
export const GLTF = 'core::GltfContainer';

/** Metres between grid lines: footprints, heights and pulls land on them. */
export const GRID = 0.25;
/** How far away the pointer may start a box, so a ray near the horizon makes none. */
const REACH = 200;
/** A viewport that can't say when it shows a model gets this long, unless it names its own. */
const SWAP_MS = 700;

export type LevelMode = 'box' | 'push' | 'extrude';

export type LevelState = {
  mode: LevelMode;
  /** The viewport draws live meshes; without them there is nothing to edit with. */
  supported: boolean;
  /** Draw edges as the viewport's lines or as a thin mesh: a comparison for this test build. */
  outline: 'lines' | 'mesh';
  drawing: 'footprint' | 'height' | null;
  /** The size of the box being drawn, or how far a face is pulled, in metres. */
  readout: string | null;
  blocks: number;
  selected: { material: string; faces: number; edges: number } | null;
  error: string | null;
};

export type LevelAction =
  | { type: 'mode'; mode: LevelMode }
  | { type: 'outline'; outline: LevelState['outline'] }
  | { type: 'material'; material: string };

/** A block of the scene. `entity` is null until a new block's first save lands. */
type SceneBlock = {
  key: string;
  entity: Entity | null;
  src: string;
  block: Block;
  placement: Placement;
};

type GltfValue = {
  src: string;
  visibleMeshesCollisionMask?: number;
  invisibleMeshesCollisionMask?: number;
};

const vec = (v: { x: number; y: number; z: number }): Vec3 => [v.x, v.y, v.z];
const point = ([x, y, z]: Vec3) => ({ x, y, z });
const snap = (n: number) => Math.round(n / GRID) * GRID;
const metres = (n: number) => `${Number(n.toFixed(2))}`;

const at = (x: number, y: number, z: number): TransformType => ({
  position: { x, y, z } as TransformType['position'],
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 } as TransformType['scale'],
  parent: 0 as Entity,
});

export async function startLevelSession(
  ctx: ToolContext,
): Promise<ToolSession<LevelState, LevelAction>> {
  const { surface } = ctx;
  const listeners = new Set<(state: LevelState) => void>();
  const canPreview = () => !!surface && (surface.preview ?? 'mesh') === 'mesh';
  let state: LevelState = {
    mode: 'box',
    supported: canPreview(),
    outline: 'lines',
    drawing: null,
    readout: null,
    blocks: 0,
    selected: null,
    error: null,
  };
  let disposed = false;
  let nextKey = 1;
  const blocks = new Map<string, SceneBlock>();
  /** Model files never change, so one read is enough; null for a model with no source. */
  const read = new Map<string, Block | null>();

  let selection: { key: string; faceId: number } | null = null;
  let box: { from: Vec3; to: Vec3; height: number; phase: 'footprint' | 'height' } | null = null;
  let pull: {
    key: string;
    faceId: number;
    from: Block;
    grabbed: Vec3;
    axis: Vec3;
    distance: number;
    newSides: boolean;
  } | null = null;
  let eye: Vec3 = [0, 10, 0];

  const setState = (patch: Partial<LevelState>) => {
    const picked = selection && blocks.get(selection.key);
    const face = picked && findFace(picked.block.solid, selection!.faceId);
    state = {
      ...state,
      supported: canPreview(),
      blocks: blocks.size,
      selected:
        picked && face
          ? {
              material: face.material,
              faces: picked.block.solid.faces.length,
              edges: solidEdges(picked.block.solid).length,
            }
          : null,
      ...patch,
    };
    if (!disposed) for (const listener of listeners) listener(state);
  };
  const fail = (e: unknown) => setState({ error: e instanceof Error ? e.message : String(e) });

  // --- What the viewport draws -------------------------------------------------------------

  const placer = (b: SceneBlock) => (v: Vec3) => toScene(b.placement, v);

  const drawOutline = () => {
    const picked = selection && blocks.get(selection.key);
    const face = picked && findFace(picked.block.solid, selection!.faceId);
    if (!surface || !picked || !face) {
      surface?.setOverlay('level:outline', null);
      surface?.setPreviewMesh('level:outline', null);
      surface?.setPreviewMesh('level:face', null);
      return;
    }
    const place = placer(picked);
    const chosen = new Set(face.loop.map((v, i, loop) => `${v},${loop[(i + 1) % loop.length]}`));
    const edges = solidEdges(picked.block.solid)
      .filter(([a, b]) => !chosen.has(`${a},${b}`) && !chosen.has(`${b},${a}`))
      .map(([a, b]): [Vec3, Vec3] => [
        place(picked.block.solid.vertices[a]),
        place(picked.block.solid.vertices[b]),
      ]);
    const corners = face.loop.map(v => place(picked.block.solid.vertices[v]));
    const around = corners.map((c, i): [Vec3, Vec3] => [c, corners[(i + 1) % corners.length]]);
    const [plain, bright] = [
      [1, 1, 1],
      [1, 0.75, 0.1],
    ] as Array<[number, number, number]>;
    if (state.outline === 'mesh') {
      surface.setOverlay('level:outline', null);
      const distance = Math.hypot(...corners[0].map((n, i) => n - eye[i]));
      const width = Math.min(0.15, Math.max(0.008, distance * 0.003));
      surface.setPreviewMesh('level:outline', outlineMesh(edges, plain, width));
      surface.setPreviewMesh('level:face', outlineMesh(around, bright, width * 2));
      return;
    }
    surface.setPreviewMesh('level:outline', null);
    surface.setPreviewMesh('level:face', null);
    surface.setOverlay('level:outline', [
      ...edges.map(
        ([a, b]): ToolOverlayShape => ({
          kind: 'polyline',
          points: [point(a), point(b)],
          color: plain,
        }),
      ),
      { kind: 'polyline', points: [...corners, corners[0]].map(point), color: bright },
    ]);
  };

  /** Previews drawn, each with the save (if any) whose model takes its place. */
  const previews = new Map<string, symbol>();

  const showPreview = (b: SceneBlock, block: Block) => {
    previews.set(b.key, Symbol());
    surface?.setPreviewMesh(`level:${b.key}`, blockPreview(block, placer(b)));
    if (b.entity !== null) surface?.setEntitiesHidden([b.entity], true);
  };

  const dropPreview = (key: string) => {
    if (!previews.delete(key)) return;
    const entity = blocks.get(key)?.entity;
    // Shown first: for a moment both stand in the same place, rather than neither.
    if (entity !== null && entity !== undefined) surface?.setEntitiesHidden([entity], false);
    surface?.setPreviewMesh(`level:${key}`, null);
  };

  /** Take a preview away once the viewport shows the model saved from it. */
  const handOver = async (b: SceneBlock, src: string) => {
    const mine = previews.get(b.key);
    if (!mine || b.entity === null || !surface) return;
    const shown = await (surface.whenModelShown?.(b.entity, src) ?? 'unsupported');
    if (shown === 'unsupported') {
      await new Promise(resolve => setTimeout(resolve, surface.modelSwapMs ?? SWAP_MS));
    }
    // A newer edit may be drawing the block again.
    if (previews.get(b.key) === mine) dropPreview(b.key);
  };

  // --- Reading and saving ------------------------------------------------------------------

  const load = async (src: string): Promise<Block | null> => {
    if (!read.has(src)) {
      const bytes = await ctx.files.read(src);
      // A file the host has not written yet is read again next time.
      if (!bytes) return null;
      read.set(src, readBlock(bytes));
    }
    return read.get(src) ?? null;
  };

  const placementOf = (entity: Entity, transforms: Map<Entity, TransformType>): Placement => {
    const placement: Placement = [];
    for (let e = entity, t = transforms.get(e); t; e = t.parent as Entity, t = transforms.get(e)) {
      placement.push(t);
      if (!t.parent || placement.length > 64) break;
    }
    return placement;
  };

  /** Bring the blocks in line with the scene: opened, undone, moved, copied or deleted. */
  const sync = async () => {
    const [models, places] = await Promise.all([
      ctx.scene.query<GltfValue>(GLTF),
      ctx.scene.query<TransformType>(TRANSFORM),
    ]);
    const transforms = new Map(places.map(p => [p.entity, p.value]));
    const found = await Promise.all(
      models
        .filter(m => isBlockPath(m.value.src))
        // One model that can't be read must not close the tool to the others.
        .map(async m => ({ ...m, block: await load(m.value.src).catch(() => null) })),
    );
    if (disposed) return;
    const byEntity = new Map([...blocks.values()].map(b => [b.entity, b]));
    const seen = new Set<string>();
    for (const { entity, value, block } of found) {
      if (!block) continue;
      const placement = placementOf(entity, transforms);
      const known = byEntity.get(entity);
      if (known) {
        known.placement = placement;
        if (known.src !== value.src) {
          // Undone or replaced from outside: what is drawn or pulled is out of date.
          if (pull?.key === known.key) pull = null;
          dropPreview(known.key);
          Object.assign(known, { src: value.src, block });
        }
        seen.add(known.key);
      } else {
        const key = `block-${nextKey++}`;
        blocks.set(key, { key, entity, src: value.src, block, placement });
        seen.add(key);
      }
    }
    for (const key of [...blocks.keys()]) {
      // A new block with its first save still queued has no entity yet.
      if (seen.has(key) || blocks.get(key)?.entity === null) continue;
      surface?.setPreviewMesh(`level:${key}`, null);
      previews.delete(key);
      blocks.delete(key);
    }
    if (selection && !blocks.has(selection.key)) selection = null;
    if (pull && !blocks.has(pull.key)) pull = null;
    if (!pull) drawOutline();
    setState({});
  };

  /** The scene changed since the last sync. */
  let stale = false;
  /** One save at a time, each from the block as it was when the edit ended. */
  let queue: Promise<void> = Promise.resolve();
  let saving = 0;
  const enqueue = (work: () => Promise<void>) => {
    saving++;
    queue = queue
      .then(work)
      .catch(e => {
        for (const key of [...previews.keys()]) dropPreview(key);
        for (const b of [...blocks.values()]) if (b.entity === null) blocks.delete(b.key);
        fail(e);
        return sync();
      })
      .finally(() => {
        saving--;
        if (stale) syncSoon();
      });
    return queue;
  };

  const save = (b: SceneBlock, block: Block) => {
    b.block = block;
    return enqueue(async () => {
      const bytes = bakeBlock(block);
      const src = await blockPath(bytes);
      read.set(src, block);
      if (b.entity !== null) {
        const value = await ctx.scene.get<GltfValue>(b.entity, GLTF);
        if (!value) return;
        b.src = src;
        await ctx.commit({
          files: { [src]: bytes },
          ecs: [{ op: 'put', entity: b.entity, component: GLTF, value: { ...value, src } }],
        });
      } else {
        const before = new Set((await ctx.scene.query(GLTF)).map(m => m.entity));
        const { parent: _root, ...transform } = b.placement[0];
        b.src = src;
        await ctx.commit({
          files: { [src]: bytes },
          ecs: [
            {
              op: 'createEntity',
              ref: 'block',
              name: 'Block',
              components: {
                [TRANSFORM]: transform,
                [GLTF]: {
                  src,
                  visibleMeshesCollisionMask: 0,
                  invisibleMeshesCollisionMask: 3, // CL_POINTER | CL_PHYSICS
                } satisfies GltfValue,
              },
            },
          ],
        });
        const made = (await ctx.scene.query<GltfValue>(GLTF)).find(
          m => m.value.src === src && !before.has(m.entity),
        );
        if (!made) throw new Error('The new block did not reach the scene');
        b.entity = made.entity;
      }
      void handOver(b, src);
      setState({ error: null });
    });
  };

  // --- Drawing a box -----------------------------------------------------------------------

  const groundAt = (ray: { origin: Vec3; dir: Vec3 }): Vec3 | null => {
    if (ray.dir[1] >= -1e-4) return null;
    const t = -ray.origin[1] / ray.dir[1];
    const hit: Vec3 = [ray.origin[0] + ray.dir[0] * t, 0, ray.origin[2] + ray.dir[2] * t];
    if (t <= 0 || Math.hypot(hit[0] - ray.origin[0], hit[2] - ray.origin[2]) > REACH) return null;
    return [snap(hit[0]), 0, snap(hit[2])];
  };

  /** The box being drawn as a block that isn't in the scene yet, or null while it is flat. */
  const drawnBox = (): SceneBlock | null => {
    if (!box) return null;
    const { from, to, height } = box;
    const size = { x: Math.abs(to[0] - from[0]), y: height, z: Math.abs(to[2] - from[2]) };
    if (!size.x || !size.z) return null;
    return {
      key: 'new',
      entity: null,
      src: '',
      block: {
        solid: boxSolid(size, DEFAULT_MATERIAL),
        materials: { [DEFAULT_MATERIAL]: PALETTE[DEFAULT_MATERIAL] },
      },
      placement: [at((from[0] + to[0]) / 2, 0, (from[2] + to[2]) / 2)],
    };
  };

  const drawBox = () => {
    const drawn = drawnBox();
    if (box && drawn) {
      const { from, to, height } = box;
      surface?.setPreviewMesh('level:new', blockPreview(drawn.block, placer(drawn)));
      const size = [to[0] - from[0], to[2] - from[2]].map(n => metres(Math.abs(n)));
      const readout = `${size.join(' × ')}${box.phase === 'height' ? ` × ${metres(height)}` : ''} m`;
      if (readout !== state.readout) setState({ readout, drawing: box.phase });
    } else {
      surface?.setPreviewMesh('level:new', null);
      if (state.readout || state.drawing !== (box?.phase ?? null)) {
        setState({ readout: null, drawing: box?.phase ?? null });
      }
    }
  };

  const cancelBox = () => {
    box = null;
    drawBox();
  };

  const finishBox = () => {
    const drawn = drawnBox();
    box = null;
    if (drawn) {
      const b = { ...drawn, key: `block-${nextKey++}` };
      blocks.set(b.key, b);
      showPreview(b, b.block);
      selection = { key: b.key, faceId: 1 };
      void save(b, b.block);
    }
    drawBox();
    drawOutline();
  };

  const onBoxPointer = (event: ToolPointerEvent, ray: { origin: Vec3; dir: Vec3 }) => {
    const press = event.phase === 'down' && event.button === 0;
    if (!box) {
      const from = press ? groundAt(ray) : null;
      if (from) {
        selection = null;
        drawOutline();
        box = { from, to: from, height: GRID, phase: 'footprint' };
        drawBox();
      }
      return;
    }
    if (box.phase === 'footprint') {
      const to = groundAt(ray);
      const moved = to && (to[0] !== box.to[0] || to[2] !== box.to[2]);
      if (moved) box.to = to;
      if (event.phase === 'up' && event.button === 0) {
        if (drawnBox()) box.phase = 'height';
        else return cancelBox();
      } else if (!moved) return;
      drawBox();
      return;
    }
    if (press) return finishBox();
    const up = closestOnAxis(ray, box.to, [0, 1, 0]);
    const height = up === null ? box.height : Math.max(GRID, snap(up));
    if (height === box.height) return;
    box.height = height;
    drawBox();
  };

  // --- Picking and pulling a face ----------------------------------------------------------

  const pick = (ray: { origin: Vec3; dir: Vec3 }) => {
    let best: { b: SceneBlock; faceId: number; distance: number; point: Vec3 } | null = null;
    for (const b of blocks.values()) {
      // The direction keeps its scene length, so distances of different blocks compare.
      const hit = raycastSolid(
        b.block.solid,
        toLocal(b.placement, ray.origin),
        toLocal(b.placement, ray.dir, true),
      );
      if (hit && (!best || hit.distance < best.distance)) best = { b, ...hit };
    }
    return best;
  };

  const pulled = (distance: number): Block | null => {
    if (!pull) return null;
    const solid = pushPull(pull.from.solid, pull.faceId, distance, pull.newSides);
    return solid && { ...pull.from, solid };
  };

  const endPull = (keep: boolean) => {
    if (!pull) return;
    const { key, from, distance } = pull;
    const b = blocks.get(key);
    pull = null;
    if (b) {
      if (keep && distance !== 0) void save(b, b.block);
      else {
        b.block = from;
        if (distance !== 0) dropPreview(key);
      }
    }
    drawOutline();
    setState({ readout: null });
  };

  const onFacePointer = (event: ToolPointerEvent, ray: { origin: Vec3; dir: Vec3 }) => {
    if (event.phase === 'down' && event.button === 0) {
      endPull(false);
      const hit = pick(ray);
      selection = hit && { key: hit.b.key, faceId: hit.faceId };
      if (hit) {
        const { solid } = hit.b.block;
        pull = {
          key: hit.b.key,
          faceId: hit.faceId,
          from: hit.b.block,
          grabbed: hit.point,
          axis: faceNormal(solid, findFace(solid, hit.faceId)!),
          distance: 0,
          newSides: state.mode === 'extrude',
        };
      }
      drawOutline();
      setState({});
      return;
    }
    if (!pull) return;
    if (event.phase === 'up' && event.button === 0) return endPull(true);
    const b = blocks.get(pull.key);
    if (event.phase !== 'move' || !b) return;
    const local = {
      origin: toLocal(b.placement, ray.origin),
      dir: toLocal(b.placement, ray.dir, true),
    };
    const reach = closestOnAxis(local, pull.grabbed, pull.axis);
    if (reach === null) return;
    let distance = Math.min(REACH, Math.max(-REACH, snap(reach)));
    // A push past what the block allows stops at the last grid line that works.
    let block = pulled(distance);
    while (!block && distance !== pull.distance) {
      distance -= Math.sign(distance - pull.distance) * GRID;
      block = pulled(distance);
    }
    if (!block || distance === pull.distance) return;
    pull.distance = distance;
    b.block = block;
    if (distance === 0) dropPreview(b.key);
    else showPreview(b, block);
    drawOutline();
    setState({ readout: `${distance > 0 ? '+' : ''}${metres(distance)} m` });
  };

  // --- Input -------------------------------------------------------------------------------

  const onPointer = (event: ToolPointerEvent) => {
    if (!canPreview()) return;
    if (!state.supported) setState({});
    if (event.phase === 'leave') return;
    const ray = { origin: vec(event.ray.origin), dir: vec(event.ray.direction) };
    const travelled = Math.hypot(...ray.origin.map((n, i) => n - eye[i]));
    if (travelled > 0.5) {
      eye = ray.origin;
      if (state.outline === 'mesh' && !pull) drawOutline();
    }
    if (state.mode === 'box') onBoxPointer(event, ray);
    else onFacePointer(event, ray);
  };

  const onKey = (event: ToolKeyEvent) => {
    if (event.phase === 'up' || event.key !== 'Escape' || !(box || pull)) return false;
    cancelBox();
    endPull(false);
    return true;
  };

  function syncSoon() {
    stale = true;
    if (saving > 0 || disposed) return;
    stale = false;
    void enqueue(sync);
  }

  const stops = [
    surface?.onPointer(onPointer),
    surface?.onKey?.(onKey),
    ctx.scene.onChange([GLTF, TRANSFORM], syncSoon),
  ];
  surface?.capturePointer(true);
  await enqueue(sync);

  return {
    getState: () => state,
    onStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async perform(action) {
      if (action.type === 'mode') {
        cancelBox();
        endPull(false);
        setState({ mode: action.mode });
      } else if (action.type === 'outline') {
        setState({ outline: action.outline });
        drawOutline();
      } else {
        const b = selection && blocks.get(selection.key);
        const color = PALETTE[action.material];
        if (!b || !color || pull) return;
        const { solid, materials } = b.block;
        const faceId = selection!.faceId;
        if (findFace(solid, faceId)?.material === action.material) return;
        const block: Block = {
          solid: {
            ...solid,
            faces: solid.faces.map(f =>
              f.id === faceId ? { ...f, material: action.material } : f,
            ),
          },
          materials: { ...materials, [action.material]: color },
        };
        showPreview(b, block);
        await save(b, block);
        setState({});
      }
    },
    async settled() {
      // A save can be followed by a look at what the scene became.
      while (saving > 0) await queue;
    },
    dispose() {
      cancelBox();
      endPull(false);
      disposed = true;
      for (const stop of stops) stop?.();
      surface?.capturePointer(false);
      selection = null;
      drawOutline();
      // Previews of saves under way stay until their model shows.
      return queue;
    },
  };
}
