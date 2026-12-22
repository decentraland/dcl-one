import type { Entity, TransformType } from '@dcl/ecs';

import type { ToolKeyEvent, ToolPointerEvent } from '../../renderer/types';
import { ToolPermissionError } from '../manifest';
import { IMAGE_FILE } from '../terrain/session/state';
import type { EcsEdit, ToolContext, ToolSession } from '../types';
import type { Block } from './block';
import {
  LEVEL_DIR,
  bakeBlock,
  blockMesh,
  blockPath,
  blockPreview,
  blockTextures,
  canonicalBlock,
  colliderMesh,
  isBlockPath,
  isLevelFile,
  outlineMesh,
  readBlock,
} from './block';
import { PROBLEMS, changeFaces, mergeBlocks, paint } from './edits';
import type { Budget, SceneLayout } from './limits';
import { outsideScene, sceneBudget } from './limits';
import type { Placement } from './place';
import { closestOnAxis, toLocal, toScene } from './place';
import type { Rise, ShapeKind } from './shapes';
import { makeSolid, steepness } from './shapes';
import type { FaceUv, Solid, Vec3 } from './solid';
import {
  bounds,
  dot,
  faceNormal,
  findFace,
  length,
  normalize,
  pushPull,
  raycastSolid,
  solidEdges,
} from './solid';
import { baseName, staleLevelFiles } from './stale';
import type { BlockMaterial } from './surface';
import { DEFAULT_COLOR, DEFAULT_UV, fitUv, materialName, plainMaterial } from './surface';
import type { TextureChoice } from './textures';
import { createTextures } from './textures';

export const TRANSFORM = 'core::Transform';
export const GLTF = 'core::GltfContainer';

/** Metres between grid lines: footprints, heights and faces land on them. */
export const GRID_SIZES = [0.1, 0.25, 0.5, 1, 2];
/** With snapping off, positions still land on whole centimetres. */
const FINE = 0.01;
/** How far away the pointer may start a shape, so a ray near the horizon makes none. */
const REACH = 200;
/** A viewport that can't say when it shows a model gets this long, unless it names its own. */
const SWAP_MS = 700;
/** Steeper than this, players slide down instead of walking up. */
export const WALKABLE_DEGREES = 45;
const COLLIDES = 3; // CL_POINTER | CL_PHYSICS

const WHITE: [number, number, number] = [1, 1, 1];
const AMBER: [number, number, number] = [1, 0.75, 0.1];
const CYAN: [number, number, number] = [0.2, 0.8, 1];

export type LevelMode = ShapeKind | 'push' | 'extrude';

export type LevelState = {
  mode: LevelMode;
  /** The viewport draws live meshes; without them there is nothing to edit with. */
  supported: boolean;
  grid: number;
  snapping: boolean;
  drawing: 'footprint' | 'height' | null;
  /** The size of the shape being drawn, or how far a face is pulled, in metres. */
  readout: string | null;
  /** Why the last move stopped short, or what the tool changed on its own. */
  notice: string | null;
  blocks: number;
  /** The selected face and its block; `others` are further blocks picked to merge with it. */
  selected: {
    material: BlockMaterial;
    uv: FaceUv;
    collides: boolean;
    faces: number;
    edges: number;
    others: number;
  } | null;
  usage: Budget;
  budget: Budget;
  sceneImages: string[];
  busy: boolean;
  error: string | null;
};

export type LevelAction =
  | { type: 'mode'; mode: LevelMode }
  | { type: 'grid'; grid: number }
  | { type: 'snapping'; on: boolean }
  /** `whole` changes every face of the block. */
  | { type: 'color'; color: string; whole: boolean }
  | { type: 'texture'; texture: TextureChoice | null; whole: boolean }
  | { type: 'uv'; uv: Partial<Pick<FaceUv, 'scale' | 'offset' | 'rotation'>>; whole: boolean }
  | { type: 'fit'; whole: boolean }
  | { type: 'collision'; on: boolean }
  | { type: 'duplicate' }
  | { type: 'delete' }
  | { type: 'merge' }
  | { type: 'select'; entity: Entity }
  | { type: 'listImages' };

/** A block of the scene. `entity` is null until a new block's first save lands. */
type SceneBlock = {
  key: string;
  entity: Entity | null;
  src: string;
  block: Block;
  placement: Placement;
  collides: boolean;
};

type GltfValue = {
  src: string;
  visibleMeshesCollisionMask?: number;
  invisibleMeshesCollisionMask?: number;
};

type Ray = { origin: Vec3; dir: Vec3 };

const vec = (v: { x: number; y: number; z: number }): Vec3 => [v.x, v.y, v.z];
const point = ([x, y, z]: Vec3) => ({ x, y, z });
const metres = (n: number) => `${Number(n.toFixed(2))}`;
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
const isShape = (mode: LevelMode): mode is ShapeKind => mode !== 'push' && mode !== 'extrude';
const NAMES: Record<ShapeKind, string> = { box: 'Block', ramp: 'Ramp', stairs: 'Stairs' };
const NOTHING = sceneBudget(0);

const at = (x: number, y: number, z: number): TransformType => ({
  position: { x, y, z } as TransformType['position'],
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 } as TransformType['scale'],
  parent: 0 as Entity,
});

/** Block files are swept once per editor load: later, an undo may still want them. */
let swept = false;

export async function startLevelSession(
  ctx: ToolContext,
): Promise<ToolSession<LevelState, LevelAction>> {
  const { surface } = ctx;
  const listeners = new Set<(state: LevelState) => void>();
  const canPreview = () => !!surface && (surface.preview ?? 'mesh') === 'mesh';
  const textures = createTextures(ctx.files);
  let state: LevelState = {
    mode: 'box',
    supported: canPreview(),
    grid: 0.25,
    snapping: true,
    drawing: null,
    readout: null,
    notice: null,
    blocks: 0,
    selected: null,
    usage: NOTHING,
    budget: NOTHING,
    sceneImages: [],
    busy: false,
    error: null,
  };
  let disposed = false;
  let nextKey = 1;
  let layout: SceneLayout | null = null;
  /** Files a publish uploads that are not blocks, and entities of the scene. */
  let otherFiles = 0;
  let entities = 0;
  const blocks = new Map<string, SceneBlock>();
  /** Entities something else hangs from. */
  let parents = new Set<Entity>();
  /** Model files never change, so one read is enough; null for a model with no source. */
  const read = new Map<string, Block | null>();

  let selection: { key: string; shape: number; faceId: number } | null = null;
  const others = new Set<string>();
  let drawn: { from: Vec3; to: Vec3; height: number; phase: 'footprint' | 'height' } | null = null;
  let pull: {
    key: string;
    shape: number;
    faceId: number;
    from: Block;
    grabbed: Vec3;
    axis: Vec3;
    /** Scene metres per metre along `axis`. */
    stretch: number;
    /** Where the face stands along a scene axis, to land it on the grid; null when at an angle. */
    plane: number | null;
    /** The block was inside the scene, so it has to stay there. */
    bounded: boolean;
    distance: number;
    newSides: boolean;
  } | null = null;
  let eye: Vec3 = [0, 10, 0];

  const step = () => (state.snapping ? state.grid : FINE);
  const snap = (n: number) => Math.round(n / step()) * step();
  const picked = () => (selection && blocks.get(selection.key)) || null;
  const pickedFace = () => {
    const solid = picked()?.block.shapes[selection!.shape]?.solid;
    const face = solid && findFace(solid, selection!.faceId);
    return solid && face ? { solid, face } : null;
  };

  const setState = (patch: Partial<LevelState>) => {
    const b = picked();
    const at = pickedFace();
    state = {
      ...state,
      supported: canPreview(),
      blocks: blocks.size,
      selected:
        b && at
          ? {
              material: b.block.materials[at.face.material],
              uv: at.face.uv ?? DEFAULT_UV,
              collides: b.collides,
              faces: b.block.shapes.reduce((n, s) => n + s.solid.faces.length, 0),
              edges: b.block.shapes.reduce((n, s) => n + solidEdges(s.solid).length, 0),
              others: others.size,
            }
          : null,
      ...patch,
    };
    if (!disposed) for (const listener of listeners) listener(state);
  };
  const fail = (e: unknown) =>
    setState({
      error:
        e instanceof ToolPermissionError
          ? 'A block with a script or other components on it can’t be removed here. Delete it from the scene’s entity list.'
          : e instanceof Error
            ? e.message
            : String(e),
    });

  /** What the scene's blocks cost, of what the scene may hold. */
  const measure = () => {
    const usage = { ...NOTHING, entities, files: otherFiles };
    const looks = new Set<string>();
    const images = new Set<string>();
    const models = new Set<string>();
    for (const { block, src, collides } of blocks.values()) {
      const mesh = blockMesh(block);
      usage.triangles += (mesh.indices.length + colliderMesh(block).indices.length) / 3;
      usage.bodies += mesh.parts.length + (collides ? 1 : 0);
      for (const part of mesh.parts) looks.add(materialName(block.materials[part.material]));
      for (const name of blockTextures(block)) images.add(name);
      if (isLevelFile(src)) models.add(src);
    }
    usage.materials = looks.size;
    usage.textures = images.size;
    usage.files += models.size + images.size;
    setState({ usage, budget: sceneBudget(layout?.parcels.length ?? 0) });
  };

  // --- What the viewport draws -------------------------------------------------------------

  const placer = (b: SceneBlock) => (v: Vec3) => toScene(b.placement, v);

  const edgesOf = (b: SceneBlock, solid: Solid): Array<[Vec3, Vec3]> => {
    const placed = solid.vertices.map(placer(b));
    return solidEdges(solid).map(([p, q]) => [placed[p], placed[q]]);
  };

  const drawOutline = () => {
    if (!surface) return;
    const b = picked();
    const at = pickedFace();
    if (!b || !at) {
      for (const id of ['edges', 'face', 'others']) surface.setPreviewMesh(`level:${id}`, null);
      return;
    }
    const place = placer(b);
    const corners = at.face.loop.map(v => place(at.solid.vertices[v]));
    const distance = length(corners[0].map((n, i) => n - eye[i]) as Vec3);
    const width = Math.min(0.1, Math.max(0.005, distance * 0.0018));
    const chosen = new Set(at.face.loop.map((v, i, loop) => `${v},${loop[(i + 1) % loop.length]}`));
    const edges = b.block.shapes.flatMap(({ solid }, i) => {
      const keep = solidEdges(solid).map(
        ([p, q]) => i !== selection!.shape || !(chosen.has(`${p},${q}`) || chosen.has(`${q},${p}`)),
      );
      return edgesOf(b, solid).filter((_, k) => keep[k]);
    });
    const around = corners.map((c, i): [Vec3, Vec3] => [c, corners[(i + 1) % corners.length]]);
    const more = [...others].flatMap(key => {
      const other = blocks.get(key);
      return other ? other.block.shapes.flatMap(s => edgesOf(other, s.solid)) : [];
    });
    surface.setPreviewMesh('level:edges', edges.length ? outlineMesh(edges, WHITE, width) : null);
    surface.setPreviewMesh('level:face', outlineMesh(around, AMBER, width * 2));
    surface.setPreviewMesh('level:others', more.length ? outlineMesh(more, CYAN, width) : null);
  };

  /** Previews drawn, each with the save (if any) whose model takes its place. */
  const previews = new Map<string, symbol>();

  const showPreview = (b: SceneBlock, block: Block) => {
    previews.set(b.key, Symbol());
    surface?.setPreviewMesh(`level:${b.key}`, blockPreview(block, placer(b), textures.of));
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
    const block = read.get(src) ?? null;
    if (block) await textures.load(blockTextures(block), folderOf(src));
    return block;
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
    layout = await ctx.scene.layout().catch(() => null);
    const transforms = new Map(places.map(p => [p.entity, p.value]));
    const found = await Promise.all(
      models
        .filter(m => isBlockPath(m.value.src))
        // One model that can't be read must not close the tool to the others.
        .map(async m => ({ ...m, block: await load(m.value.src).catch(() => null) })),
    );
    if (disposed) return;
    entities = places.length;
    parents = new Set(places.map(p => p.value.parent as Entity));
    const byEntity = new Map([...blocks.values()].map(b => [b.entity, b]));
    const seen = new Set<string>();
    for (const { entity, value, block } of found) {
      if (!block) continue;
      const placement = placementOf(entity, transforms);
      const collides = (value.invisibleMeshesCollisionMask ?? COLLIDES) !== 0;
      const known = byEntity.get(entity);
      if (known) {
        Object.assign(known, { placement, collides });
        if (known.src !== value.src) {
          // Undone or replaced from outside: what is drawn or pulled is out of date.
          if (pull?.key === known.key) pull = null;
          dropPreview(known.key);
          Object.assign(known, { src: value.src, block });
        }
        seen.add(known.key);
      } else {
        const key = `block-${nextKey++}`;
        blocks.set(key, { key, entity, src: value.src, block, placement, collides });
        seen.add(key);
      }
    }
    for (const key of [...blocks.keys()]) {
      // A new block with its first save still queued has no entity yet.
      if (seen.has(key) || blocks.get(key)?.entity === null) continue;
      surface?.setPreviewMesh(`level:${key}`, null);
      previews.delete(key);
      blocks.delete(key);
      others.delete(key);
    }
    if (!pickedFace()) {
      selection = null;
      others.clear();
    }
    if (pull && !blocks.has(pull.key)) pull = null;
    if (!pull) drawOutline();
    measure();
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
        // The scene decides what the blocks are again.
        for (const b of blocks.values()) b.src = '';
        return sync();
      })
      .finally(() => {
        saving--;
        if (stale) syncSoon();
      });
    return queue;
  };

  /** Add an entity to the scene and give it to `b`. */
  const create = async (
    b: SceneBlock,
    name: string,
    value: GltfValue,
    files: Record<string, Uint8Array> = {},
  ) => {
    const before = new Set((await ctx.scene.query(GLTF)).map(m => m.entity));
    const { parent, ...transform } = b.placement[0];
    await ctx.commit({
      files,
      ecs: [
        {
          op: 'createEntity',
          ref: 'block',
          name,
          ...(parent ? { parent } : {}),
          components: { [TRANSFORM]: transform, [GLTF]: value },
        },
      ],
    });
    const made = (await ctx.scene.query<GltfValue>(GLTF)).find(
      m => m.value.src === value.src && !before.has(m.entity),
    );
    if (!made) throw new Error('The new block did not reach the scene');
    b.entity = made.entity;
  };

  /** Save a block's new shape or look as one undo step, with `also` in the same one. */
  const save = (b: SceneBlock, edited: Block, name = NAMES.box, also: EcsEdit[] = []) => {
    const block = canonicalBlock(edited);
    if (selection?.key === b.key) {
      const { shape, faceId } = selection;
      const place = edited.shapes[shape].solid.faces.findIndex(f => f.id === faceId);
      selection = { ...selection, faceId: place + 1 };
    }
    b.block = block;
    return enqueue(async () => {
      const bytes = bakeBlock(block);
      const src = await blockPath(bytes);
      read.set(src, block);
      const files = { ...(await textures.missing(blockTextures(block))), [src]: bytes };
      if (b.entity !== null) {
        const value = await ctx.scene.get<GltfValue>(b.entity, GLTF);
        if (!value) return;
        b.src = src;
        await ctx.commit({
          files,
          ecs: [
            { op: 'put', entity: b.entity, component: GLTF, value: { ...value, src } },
            ...also,
          ],
        });
      } else {
        b.src = src;
        await create(
          b,
          name,
          { src, visibleMeshesCollisionMask: 0, invisibleMeshesCollisionMask: COLLIDES },
          files,
        );
      }
      void handOver(b, src);
      setState({ error: null });
      measure();
    });
  };

  // --- Picking -----------------------------------------------------------------------------

  const pick = (ray: Ray) => {
    type Hit = { b: SceneBlock; shape: number; faceId: number; distance: number; point: Vec3 };
    let best: Hit | null = null;
    for (const b of blocks.values()) {
      // The direction keeps its scene length, so distances of different blocks compare.
      const [origin, dir] = [toLocal(b.placement, ray.origin), toLocal(b.placement, ray.dir, true)];
      b.block.shapes.forEach(({ solid }, shape) => {
        const hit = raycastSolid(solid, origin, dir);
        if (hit && (!best || hit.distance < best.distance)) best = { b, shape, ...hit };
      });
    }
    return best as Hit | null;
  };

  /** A direction of a block's face in the scene, as long as a metre of the block is there. */
  const sceneNormal = (b: SceneBlock, solid: Solid, faceId: number) =>
    toScene(b.placement, faceNormal(solid, findFace(solid, faceId)!), true);

  // --- Drawing a shape ---------------------------------------------------------------------

  /** Where a ray meets the ground, or the level top of a block in front of it. */
  const floorAt = (ray: Ray): Vec3 | null => {
    const hit = pick(ray);
    const top =
      hit && normalize(sceneNormal(hit.b, hit.b.block.shapes[hit.shape].solid, hit.faceId));
    if (hit && top![1] < 0.999) return null;
    const height = hit ? toScene(hit.b.placement, hit.point)[1] : 0;
    return onLevel(ray, height);
  };

  const onLevel = (ray: Ray, height: number): Vec3 | null => {
    const t = (height - ray.origin[1]) / ray.dir[1];
    if (ray.dir[1] >= -1e-4 || t <= 0) return null;
    const [dx, dz] = [ray.dir[0] * t, ray.dir[2] * t];
    if (Math.hypot(dx, dz) > REACH) return null;
    return [snap(ray.origin[0] + dx), height, snap(ray.origin[2] + dz)];
  };

  /** The shape being drawn as a block that isn't in the scene yet, or null while it is flat. */
  const drawnBlock = (): {
    b: SceneBlock;
    size: { x: number; y: number; z: number };
    rise: Rise;
  } | null => {
    if (!drawn || !isShape(state.mode)) return null;
    const { from, to, height } = drawn;
    const [dx, dz] = [to[0] - from[0], to[2] - from[2]];
    const size = { x: Math.abs(dx), y: height, z: Math.abs(dz) };
    if (size.x < FINE / 2 || size.z < FINE / 2) return null;
    // Ramps and stairs rise the way the longer side was drawn.
    const rise: Rise = size.x >= size.z ? (dx > 0 ? 'x+' : 'x-') : dz > 0 ? 'z+' : 'z-';
    const material = plainMaterial(DEFAULT_COLOR);
    const name = materialName(material);
    const solid = makeSolid(state.mode, size, rise, name);
    const b: SceneBlock = {
      key: 'new',
      entity: null,
      src: '',
      collides: true,
      block: {
        shapes: [state.mode === 'stairs' ? { solid, stairs: rise } : { solid }],
        materials: { [name]: material },
      },
      placement: [at((from[0] + to[0]) / 2, from[1], (from[2] + to[2]) / 2)],
    };
    return { b, size, rise };
  };

  const outside = (b: SceneBlock, block: Block) =>
    layout &&
    outsideScene(
      layout,
      block.shapes.map(s => s.solid),
      placer(b),
    );

  const drawShape = (notice: string | null = null) => {
    const now = drawnBlock();
    if (!drawn || !now) {
      surface?.setPreviewMesh('level:new', null);
      setState({ readout: null, drawing: drawn?.phase ?? null, notice });
      return;
    }
    const { b, size, rise } = now;
    surface?.setPreviewMesh('level:new', blockPreview(b.block, placer(b)));
    const tall = drawn.phase === 'height' ? ` × ${metres(size.y)}` : '';
    const slope = state.mode === 'box' ? 0 : steepness(size, rise);
    const steep = slope > WALKABLE_DEGREES + 0.5;
    setState({
      readout: `${metres(size.x)} × ${metres(size.z)}${tall} m${slope ? `, ${Math.round(slope)}°` : ''}`,
      drawing: drawn.phase,
      notice:
        notice ??
        (steep ? `Too steep to walk up: ${WALKABLE_DEGREES}° is the most a player climbs.` : null),
    });
  };

  const cancelShape = () => {
    if (!drawn) return;
    drawn = null;
    drawShape();
  };

  const finishShape = () => {
    const now = drawnBlock();
    drawn = null;
    if (now && isShape(state.mode)) {
      const b = { ...now.b, key: `block-${nextKey++}` };
      blocks.set(b.key, b);
      showPreview(b, b.block);
      selection = { key: b.key, shape: 0, faceId: 1 };
      others.clear();
      void save(b, b.block, NAMES[state.mode]);
    }
    const { notice } = state;
    drawShape(notice);
    drawOutline();
  };

  /** Change the shape being drawn, unless that takes it out of the scene. */
  const tryDrawn = (change: Partial<NonNullable<typeof drawn>>) => {
    const before = drawn!;
    drawn = { ...before, ...change };
    const now = drawnBlock();
    const problem = now && outside(now.b, now.b.block);
    if (problem) drawn = before;
    drawShape(problem);
  };

  const onShapePointer = (event: ToolPointerEvent, ray: Ray) => {
    const press = event.phase === 'down' && event.button === 0;
    if (!drawn) {
      const from = press ? floorAt(ray) : null;
      if (from) {
        selection = null;
        others.clear();
        drawOutline();
        drawn = { from, to: from, height: Math.max(step(), 0.1), phase: 'footprint' };
        drawShape();
      }
      return;
    }
    if (drawn.phase === 'footprint') {
      const to = onLevel(ray, drawn.from[1]);
      if (to && (to[0] !== drawn.to[0] || to[2] !== drawn.to[2])) tryDrawn({ to });
      if (event.phase !== 'up' || event.button !== 0) return;
      if (!drawnBlock()) {
        const { notice } = state;
        drawn = null;
        drawShape(notice);
      } else tryDrawn({ phase: 'height' });
      return;
    }
    if (press) return finishShape();
    const up = closestOnAxis(ray, drawn.to, [0, 1, 0]);
    if (up === null) return;
    const height = Math.max(step(), snap(drawn.from[1] + up) - drawn.from[1]);
    if (Math.abs(height - drawn.height) > 1e-6) tryDrawn({ height });
  };

  // --- Pulling a face ----------------------------------------------------------------------

  const pulled = (b: SceneBlock, distance: number): { block: Block } | { problem: string } => {
    const { from, shape, faceId, newSides, bounded } = pull!;
    const result = pushPull(from.shapes[shape].solid, faceId, distance, newSides);
    if ('problem' in result) return { problem: PROBLEMS[result.problem] };
    const block = {
      ...from,
      shapes: from.shapes.map((s, i) => (i === shape ? { ...s, solid: result.solid } : s)),
    };
    const problem = bounded && outside(b, block);
    return problem ? { problem } : { block };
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

  const startPull = (hit: NonNullable<ReturnType<typeof pick>>) => {
    const { b, shape, faceId } = hit;
    const { solid } = b.block.shapes[shape];
    const normal = sceneNormal(b, solid, faceId);
    const stretch = length(normal);
    const unit = normalize(normal);
    const level = unit.some(n => Math.abs(n) > 0.9999);
    const corner = toScene(b.placement, solid.vertices[findFace(solid, faceId)!.loop[0]]);
    pull = {
      key: b.key,
      shape,
      faceId,
      from: b.block,
      grabbed: hit.point,
      axis: faceNormal(solid, findFace(solid, faceId)!),
      stretch,
      plane: level ? dot(corner, unit) : null,
      bounded: !outside(b, b.block),
      distance: 0,
      newSides: state.mode === 'extrude',
    };
  };

  const onFacePointer = (event: ToolPointerEvent, ray: Ray) => {
    if (event.phase === 'down' && event.button === 0) {
      endPull(false);
      const hit = pick(ray);
      const b = picked();
      if (event.modifiers.shift && hit && b) {
        // Shift adds blocks to merge, or takes them out again.
        if (hit.b !== b && !others.delete(hit.b.key)) others.add(hit.b.key);
      } else {
        selection = hit && { key: hit.b.key, shape: hit.shape, faceId: hit.faceId };
        others.clear();
        if (hit) startPull(hit);
      }
      drawOutline();
      setState({ notice: null });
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
    const { stretch, plane } = pull;
    const wanted = Math.min(REACH, Math.max(-REACH, reach * stretch));
    const scene = plane === null ? snap(wanted) : snap(plane + wanted) - plane;
    let distance = Math.abs(wanted) < step() / 2 ? 0 : scene / stretch;
    let result = pulled(b, distance);
    let notice: string | null = null;
    // A move past what the block allows stops at the last grid line that works.
    const back = Math.max(step() / stretch, Math.abs(distance - pull.distance) / 40);
    while ('problem' in result) {
      notice = result.problem;
      if (Math.abs(distance - pull.distance) <= back + 1e-9) {
        if (state.notice !== notice) setState({ notice });
        return;
      }
      distance -= Math.sign(distance - pull.distance) * back;
      result = pulled(b, distance);
    }
    if (Math.abs(distance - pull.distance) < 1e-9) {
      if (state.notice !== notice) setState({ notice });
      return;
    }
    pull.distance = distance;
    b.block = result.block;
    if (distance === 0) dropPreview(b.key);
    else showPreview(b, result.block);
    drawOutline();
    const moved = distance * stretch;
    setState({ notice, readout: `${moved > 0 ? '+' : ''}${metres(moved)} m` });
  };

  // --- What the panel asks for -------------------------------------------------------------

  /** Save a new look of the selected face, or of its whole block. */
  const restyle = async (
    whole: boolean,
    change: (block: Block, target: { shape: number; faceId: number } | null) => Block,
  ) => {
    const b = picked();
    if (!b || !pickedFace() || pull) return;
    const block = change(b.block, whole ? null : selection);
    if (JSON.stringify(canonicalBlock(block)) === JSON.stringify(b.block)) return;
    showPreview(b, block);
    const saved = save(b, block);
    setState({});
    await saved;
  };

  const setTexture = async (choice: TextureChoice | null, whole: boolean) => {
    setState({ busy: true, notice: null, error: null });
    try {
      const texture = choice && (await textures.take(choice));
      await restyle(whole, (block, target) =>
        paint(block, target, now => {
          if (!texture) return plainMaterial(now.texture ? DEFAULT_COLOR : now.color);
          // The default grey would only darken a face's first texture.
          return plainMaterial(now.texture ? now.color : '#ffffff', texture.name);
        }),
      );
      if (texture?.note) setState({ notice: texture.note });
    } catch (e) {
      fail(e);
    } finally {
      setState({ busy: false });
    }
  };

  const setCollision = (on: boolean) => {
    const b = picked();
    if (!b) return;
    return enqueue(async () => {
      const value = b.entity !== null && (await ctx.scene.get<GltfValue>(b.entity, GLTF));
      if (!value) return;
      b.collides = on;
      await ctx.commit({
        ecs: [
          {
            op: 'put',
            entity: b.entity!,
            component: GLTF,
            value: { ...value, invisibleMeshesCollisionMask: on ? COLLIDES : 0 },
          },
        ],
      });
      measure();
    });
  };

  const duplicate = () =>
    enqueue(async () => {
      const b = picked();
      const value = b && b.entity !== null && (await ctx.scene.get<GltfValue>(b.entity, GLTF));
      if (!b || !value) return;
      const { min, max } = bounds(b.block.shapes.flatMap(s => s.solid.vertices.map(placer(b))));
      const [w, d] = [max[0] - min[0], max[2] - min[2]];
      const beside: Vec3[] = [
        [w, 0, 0],
        [-w, 0, 0],
        [0, 0, d],
        [0, 0, -d],
      ];
      const moved = (by: Vec3): SceneBlock => {
        const [own, ...above] = b.placement;
        const local = toLocal(above, by, true).map((n, i) => n + vec(own.position)[i]) as Vec3;
        const position = point(local) as TransformType['position'];
        return { ...b, entity: null, placement: [{ ...own, position }, ...above] };
      };
      const copies = beside.map(moved);
      const copy = copies.find(c => !outside(c, c.block)) ?? copies[0];
      copy.key = `block-${nextKey++}`;
      await create(copy, NAMES.box, value);
      blocks.set(copy.key, copy);
      selection = { ...selection!, key: copy.key };
      others.clear();
      drawOutline();
      entities++;
      measure();
    });

  const remove = () =>
    enqueue(async () => {
      const gone = [picked(), ...[...others].map(key => blocks.get(key))];
      const ecs = gone.flatMap((b): EcsEdit[] =>
        b && b.entity !== null ? [{ op: 'removeEntity', entity: b.entity }] : [],
      );
      if (ecs.length > 0) await ctx.commit({ ecs });
      await sync();
    });

  const merge = async () => {
    // Saves under way first: a block still being added has no entity to remove.
    await queue;
    const b = picked();
    const more = [...others].flatMap(key => blocks.get(key) ?? []);
    if (!b || more.length === 0) return;
    if (more.some(o => o.entity === null || parents.has(o.entity))) {
      return setState({
        notice: 'One of these blocks has items attached to it, so it can’t merge.',
      });
    }
    const block = mergeBlocks([b, ...more]);
    others.clear();
    showPreview(b, block);
    const saved = save(
      b,
      block,
      NAMES.box,
      more.map(o => ({ op: 'removeEntity', entity: o.entity! })),
    );
    drawOutline();
    setState({ notice: null });
    await saved;
    await enqueue(sync);
  };

  // --- Input -------------------------------------------------------------------------------

  const onPointer = (event: ToolPointerEvent) => {
    if (!canPreview()) return;
    if (!state.supported) setState({});
    if (event.phase === 'leave') return;
    const ray = { origin: vec(event.ray.origin), dir: vec(event.ray.direction) };
    if (length(ray.origin.map((n, i) => n - eye[i]) as Vec3) > 0.5) {
      eye = ray.origin;
      if (!pull) drawOutline();
    }
    if (isShape(state.mode)) onShapePointer(event, ray);
    else onFacePointer(event, ray);
  };

  const onKey = (event: ToolKeyEvent) => {
    if (event.phase === 'up') return false;
    if (event.key === 'Escape' && (drawn || pull)) {
      cancelShape();
      endPull(false);
      return true;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && selection && !pull) {
      void remove();
      return true;
    }
    return false;
  };

  function syncSoon() {
    stale = true;
    if (saving > 0 || disposed) return;
    stale = false;
    void enqueue(sync);
  }

  /** Count the scene's other files, and delete block files that nothing shows any more. */
  const tidyFiles = async () => {
    const listed = await Promise.all(['assets', 'custom'].map(ctx.files.list));
    const published = (path: string) =>
      !/\.(ts|tsx|md)$/.test(path) && !path.startsWith('assets/terrain/src/');
    otherFiles = listed.flat().filter(path => published(path) && !isLevelFile(path)).length;
    measure();
    if (swept) return;
    swept = true;
    const shown = (await ctx.scene.query<GltfValue>(GLTF)).map(m => m.value.src);
    const gone = await staleLevelFiles(ctx.files, shown);
    if (gone.length > 0) await ctx.files.removeUntracked(gone);
  };

  const stops = [
    surface?.onPointer(onPointer),
    surface?.onKey?.(onKey),
    ctx.scene.onChange([GLTF, TRANSFORM], syncSoon),
  ];
  surface?.capturePointer(true);
  await enqueue(sync);
  void enqueue(() => tidyFiles().catch(e => console.warn('Could not tidy the block files', e)));

  return {
    getState: () => state,
    onStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async perform(action) {
      switch (action.type) {
        case 'mode':
          cancelShape();
          endPull(false);
          return setState({ mode: action.mode, notice: null });
        case 'grid':
          return setState({ grid: action.grid, snapping: true });
        case 'snapping':
          return setState({ snapping: action.on });
        case 'color':
          return restyle(action.whole, (block, target) =>
            paint(block, target, now => plainMaterial(action.color, now.texture)),
          );
        case 'texture':
          return setTexture(action.texture, action.whole);
        case 'uv':
          return restyle(action.whole, (block, target) =>
            changeFaces(block, target, f => ({
              ...f,
              uv: { ...(f.uv ?? DEFAULT_UV), ...action.uv },
            })),
          );
        case 'fit':
          return restyle(action.whole, (block, target) =>
            changeFaces(block, target, (f, { solid }) => ({ ...f, uv: fitUv(solid, f) })),
          );
        case 'collision':
          return setCollision(action.on);
        case 'duplicate':
          return duplicate();
        case 'delete':
          return remove();
        case 'merge':
          return merge();
        case 'select': {
          const b = [...blocks.values()].find(o => o.entity === action.entity);
          if (!b) return setState({ notice: 'This block can’t be edited here.' });
          selection = { key: b.key, shape: 0, faceId: b.block.shapes[0].solid.faces[0].id };
          others.clear();
          drawOutline();
          return setState({ mode: 'push' });
        }
        case 'listImages': {
          const paths = await ctx.files.list('assets');
          const images = paths.filter(p => IMAGE_FILE.test(p) && !p.startsWith(`${LEVEL_DIR}/`));
          const own = [...new Set([...blocks.values()].flatMap(b => blockTextures(b.block)))];
          return setState({
            sceneImages: [...own.map(name => `${LEVEL_DIR}/${baseName(name)}`), ...images.sort()],
          });
        }
      }
    },
    async settled() {
      // A save can be followed by a look at what the scene became.
      while (saving > 0) await queue;
    },
    dispose() {
      cancelShape();
      endPull(false);
      disposed = true;
      for (const stop of stops) stop?.();
      surface?.capturePointer(false);
      selection = null;
      drawOutline();
      // Previews of saves under way stay until their model shows.
      return queue.finally(() => textures.dispose());
    },
  };
}
