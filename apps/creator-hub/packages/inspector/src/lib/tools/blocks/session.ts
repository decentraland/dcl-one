import type { Entity, TransformType } from '@dcl/ecs';

import type { ToolKeyEvent, ToolPointerEvent, ToolTransform } from '../../renderer/types';
import { t } from '../../i18n';
import { ToolPermissionError } from '../manifest';
import { IMAGE_FILE } from '../terrain/session/state';
import type { EcsEdit, ToolContext, ToolSession } from '../types';
import { bevelEdges, edgesOfFace } from './bevel';
import type { Block } from './block';
import {
  BLOCKS_DIR,
  bakeBlock,
  blockMesh,
  blockPath,
  blockPreview,
  blockTextures,
  canonicalBlock,
  colliderMesh,
  isBlockPath,
  isBlocksFile,
  outlineMesh,
  readBlock,
} from './block';
import type { CombineKind } from './combine';
import { createCombiner } from './combine-client';
import {
  COMBINE_PROBLEMS,
  PROBLEMS,
  allMaterials,
  changeFaces,
  mergeBlocks,
  mirrored,
  paint,
  shade,
  shapesIn,
} from './edits';
import type { Area } from './footing';
import { LEVEL, ceilTo, footingOn, holeFloors, meetGround } from './footing';
import { closestOnSegment, movedAlong, partAt, samePart } from './handles';
import type { Budget, SceneLayout } from './limits';
import { outsideParcels, outsideScene, sceneBudget } from './limits';
import type { BlocksMode } from './modes';
import { TASKS, taskOf } from './modes';
import type { Placement } from './place';
import { closestOnAxis, point, toLocal, toScene, vec } from './place';
import type { RowItem } from './repeat-item';
import { UNKNOWN_BOX, lengthAlong, modelBox, rowOf } from './repeat-item';
import type { Part } from './reshape';
import { cutAround, hasPart, insetFace, moveCorners, sectionLines } from './reshape';
import type { Rise, ShapeKind } from './shapes';
import { makeSolid, steepness } from './shapes';
import type { FaceUv, PushPull, Solid, Vec3 } from './solid';
import {
  along,
  bounds,
  boxSolid,
  cross,
  dot,
  faceEdges,
  faceNormal,
  findFace,
  length,
  normalize,
  pushPull,
  raycastSolid,
  round,
  sharpEdges,
  isSound,
  solidEdges,
  sub,
} from './solid';
import type { BlockMaterial } from './surface';
import {
  DEFAULT_COLOR,
  DEFAULT_UV,
  fitUv,
  materialName,
  plainMaterial,
  resizedUv,
} from './surface';
import { TEXTURE_GROUPS, textureOfFile } from './texture-catalog';
import type { TextureChoice } from './textures';
import { createTextures } from './textures';
import { pathLength, railingSolids, trimPath, trimSolid } from './trims';

export type { BlocksMode };

export const TRANSFORM = 'core::Transform';
export const GLTF = 'core::GltfContainer';
export const NAME = 'core-schema::Name';

/** Metres between grid lines: footprints, heights and faces land on them. */
export const GRID_SIZES = [0.1, 0.25, 0.5, 1, 2];
/** With snapping off, positions still land on whole centimetres. */
const FINE = 0.01;
/** Bevels and trims are smaller than the grid, so they land on steps of this at most. */
const SMALL = 0.05;
/** The most copies one drag makes. */
const MOST_COPIES = 50;
/** A railing steeper than this (metres up per metre along) stays level instead. */
const STEEP_RAIL = 1.2;
/** How far under the ground a block can still be picked, where the ground's mesh is a bit off. */
const COVER = 0.05;
/** How far away the pointer may start a shape, so a ray near the horizon makes none. */
const REACH = 200;
/** A viewport that can't say when it shows a model gets this long, unless it names its own. */
const SWAP_MS = 700;
/** Steeper than this, players slide down instead of walking up. */
const WALKABLE_DEGREES = 45;
/** How long a colour rests before it is saved: one undo step per colour, not per pixel. */
const COLOR_DELAY_MS = 400;
const COLLIDES = 3; // CL_POINTER | CL_PHYSICS

// Linear colours. Both show on white blocks and snow as well as on dark ground.
/** What is selected, and what a click cuts. */
const ORANGE: [number, number, number] = [1, 0.22, 0];
/** What a click can take, and the blocks picked to combine with the selected one. */
const BLUE: [number, number, number] = [0, 0.13, 1];

/** How the next bevel, trim, railing or row of copies comes out, in metres. */
export type BlocksOptions = {
  /** Bevels are round rather than flat. */
  round: boolean;
  /** How far a trim stands out. */
  trimDepth: number;
  /** A trim goes all the way round rather than along one edge. */
  trimAround: boolean;
  railingHeight: number;
  /** Between a railing's posts. */
  railingSpacing: number;
  /** A railing is posts and rails, or copies of an item of the scene. */
  railingOf: 'posts' | 'item';
  /** From one copy of the item to the next. */
  itemEvery: number;
  /** Degrees each copy is turned from lying along the railing. */
  itemTurn: number;
  /** Between copies. */
  gap: number;
};

export type BlocksState = {
  mode: BlocksMode;
  /**
   * The editor's own selection has the viewport: to move blocks with its gizmos, or to pick the
   * item a railing repeats.
   */
  aside: 'arrange' | 'item' | null;
  /** The name of the item a railing repeats. */
  item: string | null;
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
    /** Degrees the face's shading bends round corners up to; null when it is flat. */
    smooth: number | null;
  } | null;
  usage: Budget;
  /** What the scene may hold, or null in an open level, which has no parcels of its own. */
  budget: Budget | null;
  sceneImages: string[];
  /** The colours the scene's blocks have, the most used first. */
  colors: string[];
  options: BlocksOptions;
  /** Which of the {@link TEXTURE_GROUPS} shows. */
  textures: string;
  /** A new look goes on the whole block rather than on the selected face. */
  whole: boolean;
  busy: boolean;
  error: string | null;
};

export type BlocksAction =
  | { type: 'mode'; mode: BlocksMode }
  | { type: 'arrange' }
  /** Pick the item a railing repeats, or stop picking it. */
  | { type: 'pickItem'; on: boolean }
  | { type: 'grid'; grid: number }
  | { type: 'snapping'; on: boolean }
  | { type: 'whole'; on: boolean }
  | { type: 'textures'; group: string }
  | { type: 'options'; options: Partial<BlocksOptions> }
  /** `whole` changes every face of the block. */
  /** `resting` waits for the colour to stop changing. */
  | { type: 'color'; color: string; whole: boolean; resting?: boolean }
  | { type: 'texture'; texture: TextureChoice | null; whole: boolean }
  | { type: 'uv'; uv: Partial<Pick<FaceUv, 'scale' | 'offset' | 'rotation'>>; whole: boolean }
  | { type: 'fit'; whole: boolean }
  | { type: 'collision'; on: boolean }
  | { type: 'duplicate' }
  | { type: 'delete' }
  | { type: 'merge' }
  /** Of the selected block and the others picked with it. */
  | { type: 'combine'; kind: CombineKind }
  /** Show what combining would make, until null. */
  | { type: 'try'; kind: CombineKind | null }
  /** The other picked block becomes the one to keep. */
  | { type: 'swap' }
  | { type: 'smooth'; degrees: number | null; whole: boolean }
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
/** A face, by the block it is on. */
type Target = { key: string; shape: number; faceId: number };
/** `id` changes with what is made; `notice` says why it is less than was asked for. */
type Made = {
  id: string;
  blocks: SceneBlock[];
  readout: string;
  notice?: string;
  /** Copies of an item, which `blocks` are the boxes of. */
  row?: ToolTransform[];
};
/** What a shape stands on: the ground, the floor drawn in a hole, or a level at that height. */
type Base = 'ground' | 'hole' | number;

const metres = (n: number) => `${Number(n.toFixed(2))}`;
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
/** Names of new entities, in English in every scene. */
const NAMES: Record<ShapeKind, string> = {
  box: 'Block', // untranslated: saved in the scene
  ramp: 'Ramp',
  stairs: 'Stairs', // untranslated: saved in the scene
  cylinder: 'Cylinder',
  arch: 'Arch', // untranslated: saved in the scene
};
const isShape = (mode: BlocksMode): mode is ShapeKind => mode in NAMES;
const climbs = (mode: BlocksMode) => mode === 'ramp' || mode === 'stairs';
/** The modes where a press only picks. */
const picks = (mode: BlocksMode) => mode === 'paint' || mode === 'combine';
const partKind = (mode: BlocksMode) =>
  mode === 'corner' ? mode : mode === 'edge' || mode === 'bevel' ? 'edge' : null;
/** A corner's handle, as an edge too short to see the direction of. */
const dotAt = ([x, y, z]: Vec3): [Vec3, Vec3] => [
  [x, y - 1e-3, z],
  [x, y + 1e-3, z],
];
const NOTHING = sceneBudget(0);

const at = (x: number, y: number, z: number): TransformType => ({
  position: { x, y, z } as TransformType['position'],
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 } as TransformType['scale'],
  parent: 0 as Entity,
});

export async function startBlocksSession(
  ctx: ToolContext,
  combiner = createCombiner(),
): Promise<ToolSession<BlocksState, BlocksAction>> {
  const { surface } = ctx;
  const listeners = new Set<(state: BlocksState) => void>();
  const canPreview = () => !!surface && (surface.preview ?? 'mesh') === 'mesh';
  const textures = createTextures(ctx.files);
  let state: BlocksState = {
    mode: 'box',
    aside: null,
    item: null,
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
    colors: [],
    options: {
      round: false,
      trimDepth: 0.1,
      trimAround: true,
      railingHeight: 1,
      railingSpacing: 1,
      railingOf: 'posts',
      itemEvery: 1,
      itemTurn: 0,
      gap: 0,
    },
    textures: TEXTURE_GROUPS[0].id,
    whole: false,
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

  let selection: Target | null = null;
  /** The face a texture was chosen for, while it loads. */
  let painting: Target | null = null;
  /** A colour that may still change, and what it is for. */
  let resting: {
    target: Target;
    color: string;
    whole: boolean;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  const others = new Set<string>();
  /** Picked edges or corners of the selected shape. */
  let parts: Part[] = [];
  let drawn: {
    from: Vec3;
    to: Vec3;
    /** How far the pointer has raised its top. */
    raised: number;
    on: Base;
    phase: 'footprint' | 'height';
  } | null = null;
  /** A drag that reshapes the selected shape, from what it was when the drag began. */
  let drag: {
    key: string;
    shape: number;
    from: Block;
    /** The block was inside the scene, so it has to stay there. */
    bounded: boolean;
    /** How far it has gone, in scene metres. */
    distance: number;
    /** How far the pointer asks to go, landed on the grid; null when it can't tell. */
    measure(ray: Ray): number | null;
    apply(solid: Solid, distance: number): PushPull;
    readout(distance: number): string;
    /** The parts picked, once they have moved. */
    parts?(distance: number): Part[];
    /** The steps it lands on, where those aren't the grid's. */
    step?: number;
  } | null = null;
  /** New blocks that follow the pointer until it lets go: a trim, a railing or copies. */
  let making: {
    cursor: string;
    /** What to make for a ray: null for nothing yet, a string when it can't be. */
    update(ray: Ray): Made | string | null;
    finish(blocks: SceneBlock[], row?: ToolTransform[]): void;
    made: Made | null;
  } | null = null;
  /** The item a railing repeats, as it was when it was picked or last seen. */
  let item: (RowItem & { entity: Entity; value: GltfValue }) | null = null;
  let eye: Vec3 = [0, 10, 0];
  /** Where the pointer is over the viewport, or null while it is off it. */
  let aim: { ray: Ray; shift: boolean } | null = null;
  /** The pointer asks for more than the shape being drawn or dragged can do. */
  let refused = false;

  const step = () => (state.snapping ? state.grid : FINE);
  const small = () => Math.min(step(), SMALL);
  const snap = (n: number, by = step()) => Math.round(n / by) * by;
  const picked = () => (selection && blocks.get(selection.key)) || null;
  const pickedFace = () => {
    const solid = picked()?.block.shapes[selection!.shape]?.solid;
    // An edge or corner can close the face it was picked with.
    const spare = partKind(state.mode) ? solid?.faces[0] : undefined;
    const face = solid && (findFace(solid, selection!.faceId) ?? spare);
    return solid && face ? { solid, face } : null;
  };

  const isSame = (a: Target | null, b: Target | null) =>
    !!a && !!b && a.key === b.key && a.shape === b.shape && a.faceId === b.faceId;

  const deselect = () => {
    selection = null;
    others.clear();
    parts = [];
  };

  const setState = (patch: Partial<BlocksState>) => {
    const b = picked();
    const at = pickedFace();
    state = {
      ...state,
      supported: canPreview(),
      blocks: blocks.size,
      selected:
        b && at
          ? {
              material: {
                ...b.block.materials[at.face.material],
                ...(resting && isSame(resting.target, selection) ? { color: resting.color } : {}),
              },
              uv: at.face.uv ?? DEFAULT_UV,
              collides: b.collides,
              faces: b.block.shapes.reduce((n, s) => n + s.solid.faces.length, 0),
              edges: b.block.shapes.reduce((n, s) => n + solidEdges(s.solid).length, 0),
              others: others.size,
              smooth: at.face.smooth ?? null,
            }
          : null,
      ...patch,
    };
    if (!disposed) for (const listener of listeners) listener(state);
    if (patch.busy !== undefined) look();
  };
  const fail = (e: unknown) =>
    setState({
      error:
        e instanceof ToolPermissionError
          ? t(
              'A block with a script or other components on it can’t be removed here. Delete it from the scene’s entity list.',
            )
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
    const colors = new Map<string, number>();
    for (const { block, src, collides } of blocks.values()) {
      const mesh = blockMesh(block);
      usage.triangles += (mesh.indices.length + colliderMesh(block).indices.length) / 3;
      usage.bodies += mesh.parts.length + (collides ? 1 : 0);
      for (const { material } of mesh.parts) {
        const { color } = block.materials[material];
        looks.add(materialName(block.materials[material]));
        colors.set(color, (colors.get(color) ?? 0) + 1);
      }
      for (const name of blockTextures(block)) images.add(name);
      if (isBlocksFile(src)) models.add(src);
    }
    usage.materials = looks.size;
    usage.textures = images.size;
    usage.files += models.size + images.size;
    setState({
      usage,
      budget: layout && sceneBudget(layout.parcels.length),
      colors: [...colors].sort((a, b) => b[1] - a[1]).map(([color]) => color),
    });
  };

  // --- What the viewport draws -------------------------------------------------------------

  const placer = (b: SceneBlock) => (v: Vec3) => toScene(b.placement, v);

  /** Edges to outline a shape by; `all` has those inside a curve too. */
  const edgesOf = (b: SceneBlock, solid: Solid, all = false): Array<[Vec3, Vec3]> => {
    const placed = solid.vertices.map(placer(b));
    return (all ? solidEdges(solid) : sharpEdges(solid)).map(([p, q]) => [placed[p], placed[q]]);
  };

  /** How thick a line at a point has to be to look as thin from near as from far. */
  const lineWidth = (at: Vec3) => Math.min(0.1, Math.max(0.005, length(sub(at, eye)) * 0.0018));

  const drawOutline = () => {
    if (!surface) return;
    const b = picked();
    const at = pickedFace();
    if (!b || !at) {
      for (const id of ['edges', 'dots', 'face', 'others'])
        surface.setPreviewMesh(`blocks:${id}`, null);
      return;
    }
    const place = placer(b);
    const corners = at.face.loop.map(v => place(at.solid.vertices[v]));
    const width = lineWidth(corners[0]);
    const kind = partKind(state.mode);
    // The bars of what is picked stand in for the thin ones under them.
    const chosen = new Set(kind ? [] : faceEdges(at.face).map(String));
    const edges = b.block.shapes.flatMap(({ solid }, i) => {
      const keep = (kind ? solidEdges(solid) : sharpEdges(solid)).map(
        ([p, q]) => i !== selection!.shape || !(chosen.has(`${p},${q}`) || chosen.has(`${q},${p}`)),
      );
      return edgesOf(b, solid, !!kind).filter((_, k) => keep[k]);
    });
    const around = kind
      ? parts.map(([p, q]): [Vec3, Vec3] => (q ? [place(p), place(q)] : dotAt(place(p))))
      : faceEdges(at.face).map(([p, q]): [Vec3, Vec3] => [
          place(at.solid.vertices[p]),
          place(at.solid.vertices[q]),
        ]);
    const dots = kind === 'corner' ? at.solid.vertices.map(v => dotAt(place(v))) : [];
    const more = [...others].flatMap(key => {
      const other = blocks.get(key);
      return other ? other.block.shapes.flatMap(s => edgesOf(other, s.solid)) : [];
    });
    surface.setPreviewMesh('blocks:edges', edges.length ? outlineMesh(edges, ORANGE, width) : null);
    surface.setPreviewMesh('blocks:dots', dots.length ? outlineMesh(dots, BLUE, width * 5) : null);
    surface.setPreviewMesh(
      'blocks:face',
      around.length ? outlineMesh(around, ORANGE, width * (kind === 'corner' ? 6 : 3)) : null,
    );
    surface.setPreviewMesh(
      'blocks:others',
      more.length ? outlineMesh(more, BLUE, width * 3) : null,
    );
  };

  /** Previews drawn, each with the save (if any) whose model takes its place. */
  const previews = new Map<string, symbol>();

  const showPreview = (b: SceneBlock, block: Block) => {
    previews.set(b.key, Symbol());
    surface?.setPreviewMesh(`blocks:${b.key}`, blockPreview(block, placer(b), textures.of));
    if (b.entity !== null) surface?.setEntitiesHidden([b.entity], true);
  };

  const dropPreview = (key: string) => {
    if (!previews.delete(key)) return;
    const entity = blocks.get(key)?.entity;
    // Shown first: for a moment both stand in the same place, rather than neither.
    if (entity !== null && entity !== undefined) surface?.setEntitiesHidden([entity], false);
    surface?.setPreviewMesh(`blocks:${key}`, null);
  };

  /** Resolves once the viewport shows an entity's model, or has had the time to. */
  const modelShown = async (entity: Entity, src: string) => {
    const shown = await (surface?.whenModelShown?.(entity, src) ?? 'unsupported');
    if (shown === 'unsupported') {
      await new Promise(resolve => setTimeout(resolve, surface?.modelSwapMs ?? SWAP_MS));
    }
  };

  /** Take a preview away once the viewport shows the model saved from it. */
  const handOver = async (b: SceneBlock, src: string) => {
    const mine = previews.get(b.key);
    if (!mine || b.entity === null || !surface) return;
    await modelShown(b.entity, src);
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
    if (trying) stopTrying();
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
    if (item) {
      const { entity, value } = item;
      const now = models.find(m => m.entity === entity);
      if (now) item.placement = placementOf(entity, transforms);
      if (now && now.value.src !== value.src) void useItem(entity);
    }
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
          if (drag?.key === known.key) drag = null;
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
      surface?.setPreviewMesh(`blocks:${key}`, null);
      previews.delete(key);
      blocks.delete(key);
      others.delete(key);
    }
    const solid = pickedFace()?.solid;
    if (!solid) deselect();
    else if (!drag) parts = parts.filter(part => hasPart(solid, part));
    if (drag && !blocks.has(drag.key)) drag = null;
    if (!drag) drawOutline();
    measure();
    look();
  };

  /** The scene changed since the last sync. */
  let stale = false;
  /** One save at a time, each from the block as it was when the edit ended. */
  let queue: Promise<void> = Promise.resolve();
  let saving = 0;
  /** The newest shape each block was given, saved or still to be. */
  const newest = new Map<string, Block>();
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
    if (!made) throw new Error(t('The new block did not reach the scene'));
    b.entity = made.entity;
  };

  /** Save a block's new shape or look as one undo step, with `also` in the same one. */
  const save = (b: SceneBlock, edited: Block, name = NAMES.box, also: EcsEdit[] = []) => {
    const block = canonicalBlock(edited);
    const renumbered = (target: Target): Target => {
      if (target.key !== b.key) return target;
      const faces = edited.shapes[target.shape]?.solid.faces ?? [];
      const place = faces.findIndex(f => f.id === target.faceId);
      return { ...target, faceId: Math.max(0, place) + 1 };
    };
    selection = selection && renumbered(selection);
    painting = painting && renumbered(painting);
    if (resting) resting.target = renumbered(resting.target);
    b.block = block;
    newest.set(b.key, block);
    return enqueue(async () => {
      // An earlier save that failed brought back the shape before both.
      if (newest.get(b.key) === block && drag?.key !== b.key) b.block = block;
      const bytes = bakeBlock(block);
      // A file that can't be read back would leave a block nobody can edit.
      if (!readBlock(bytes)) throw new Error(t('That can’t be saved, so it was undone.'));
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
          {
            src,
            visibleMeshesCollisionMask: 0,
            invisibleMeshesCollisionMask: b.collides ? COLLIDES : 0,
          },
          files,
        );
      }
      void handOver(b, src);
      setState({ error: null });
      measure();
    });
  };

  // --- Picking -----------------------------------------------------------------------------

  /** The nearest face a ray meets that the ground doesn't hide. */
  const pick = (ray: Ray) => {
    const cover = (meetGround(ctx.ground, ray)?.distance ?? Infinity) + COVER / length(ray.dir);
    type Hit = { b: SceneBlock; shape: number; faceId: number; distance: number; point: Vec3 };
    let best: Hit | null = null;
    for (const b of blocks.values()) {
      // The direction keeps its scene length, so distances of different blocks compare.
      const [origin, dir] = [toLocal(b.placement, ray.origin), toLocal(b.placement, ray.dir, true)];
      b.block.shapes.forEach(({ solid }, shape) => {
        const hit = raycastSolid(solid, origin, dir);
        if (hit && hit.distance <= cover && (!best || hit.distance < best.distance))
          best = { b, shape, ...hit };
      });
    }
    return best as Hit | null;
  };

  /** A direction of a block's face in the scene, as long as a metre of the block is there. */
  const sceneNormal = (b: SceneBlock, solid: Solid, faceId: number) =>
    toScene(b.placement, faceNormal(solid, findFace(solid, faceId)!), true);

  // --- Drawing a shape ---------------------------------------------------------------------

  /**
   * Where a shape starts, and what it stands on there. A string says why it can't.
   */
  const floorAt = (ray: Ray) => {
    const floor = levelAt(ray);
    const problem =
      floor && typeof floor !== 'string' && layout ? outsideParcels(layout, floor.at) : null;
    return problem ?? floor;
  };

  const levelAt = (ray: Ray): { at: Vec3; on: Base } | string | null => {
    const hit = pick(ray);
    if (hit) {
      const { solid } = hit.b.block.shapes[hit.shape];
      if (normalize(sceneNormal(hit.b, solid, hit.faceId))[1] < 0.999) {
        return t('Start on the ground or on a flat top, not on a side.');
      }
      const level = toScene(hit.b.placement, hit.point)[1];
      const at = onLevel(ray, level);
      return at && { at, on: level };
    }
    for (const on of ['ground', 'hole'] as const) {
      const at = onGround(ray, on);
      if (at) return { at, on };
    }
    const at = onLevel(ray, 0);
    if (!at) return null;
    // Through a hole the ray goes on under the ground beside it.
    if ((ctx.ground?.heightAt(at[0], at[2]) ?? 0) > COVER) {
      return t('That is under the ground. Start inside the hole.');
    }
    return { at, on: ctx.ground?.hasHole(at[0], at[2]) ? 0 : 'ground' };
  };

  const within = (ray: Ray, [x, y, z]: Vec3): Vec3 | null =>
    Math.hypot(x - ray.origin[0], z - ray.origin[2]) > REACH ? null : [snap(x), y, snap(z)];

  const groundOf = (on: Base) => (on === 'hole' ? holeFloors(ctx.ground) : ctx.ground);

  const onGround = (ray: Ray, on: Base) => {
    const met = typeof on === 'number' ? null : meetGround(groundOf(on), ray);
    return met && within(ray, met.at);
  };

  /** Where a drag from the ground goes on over a parcel that has none: the scene's floor. */
  const onBare = (ray: Ray, on: Base) => {
    const at = on === 'ground' && ctx.ground ? onLevel(ray, 0) : null;
    const covered = at && (ctx.ground!.heightAt(at[0], at[2]) ?? ctx.ground!.hasHole(at[0], at[2]));
    return covered === false ? at : null;
  };

  const onLevel = (ray: Ray, height: number): Vec3 | null => {
    const t = (height - ray.origin[1]) / ray.dir[1];
    if (ray.dir[1] >= -1e-4 || t <= 0) return null;
    return within(ray, [ray.origin[0] + ray.dir[0] * t, height, ray.origin[2] + ray.dir[2] * t]);
  };

  /** The shape being drawn as a block that isn't in the scene yet, or null while it is flat. */
  const drawnBlock = (): {
    b: SceneBlock;
    size: { x: number; y: number; z: number };
    rise: Rise;
    below: number;
  } | null => {
    if (!drawn || !isShape(state.mode)) return null;
    const { from, to, raised } = drawn;
    const [dx, dz] = [to[0] - from[0], to[2] - from[2]];
    const [x, z] = [Math.abs(dx), Math.abs(dz)];
    if (x < FINE / 2 || z < FINE / 2) return null;
    // Ramps and stairs rise the way the longer side was drawn; an arch spans it.
    const rise: Rise = x >= z ? (dx > 0 ? 'x+' : 'x-') : dz > 0 ? 'z+' : 'z-';
    const area: Area = {
      min: [Math.min(from[0], to[0]), Math.min(from[2], to[2])],
      max: [Math.max(from[0], to[0]), Math.max(from[2], to[2])],
    };
    const footing =
      typeof drawn.on === 'string'
        ? footingOn(groundOf(drawn.on), area, step(), climbs(state.mode) ? rise : null)
        : {
            level: drawn.on,
            below: 0,
            from: drawn.on,
            low: drawn.on,
            top: drawn.on + Math.max(step(), 0.1),
          };
    const { level, below } = footing;
    const size = { x, y: Math.max(snap(footing.from + raised), footing.top) - level, z };
    const material = plainMaterial(DEFAULT_COLOR);
    const name = materialName(material);
    const solid = makeSolid(state.mode, size, rise, name, below);
    const b: SceneBlock = {
      key: 'new',
      entity: null,
      src: '',
      collides: true,
      block: {
        shapes: [state.mode === 'stairs' ? { solid, stairs: rise } : { solid }],
        materials: { [name]: material },
      },
      // Its level is its own height 0, so it stands right where it is moved or dropped.
      placement: [at((from[0] + to[0]) / 2, level, (from[2] + to[2]) / 2)],
    };
    return { b, size, rise, below };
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
      surface?.setPreviewMesh('blocks:new', null);
      setState({ readout: null, drawing: drawn?.phase ?? null, notice });
      return;
    }
    const { b, size, rise, below } = now;
    surface?.setPreviewMesh('blocks:new', blockPreview(b.block, placer(b)));
    const tall = drawn.phase === 'height' ? `, ${metres(size.y)} m high` : '';
    const slope = climbs(state.mode) ? steepness(size, rise) : 0;
    const steep = slope > WALKABLE_DEGREES + 0.5;
    setState({
      readout: [
        `${metres(size.x)} × ${metres(size.z)} m${tall}`,
        ...(slope ? [`${Math.round(slope)}°`] : []),
        ...(below ? [t('{depth} m into the ground', { depth: metres(below) })] : []),
      ].join(', '),
      drawing: drawn.phase,
      notice:
        notice ??
        (steep
          ? t('Too steep to walk up: {WALKABLE_DEGREES}° is the most a player climbs.', {
              WALKABLE_DEGREES,
            })
          : null),
    });
  };

  const cancelShape = () => {
    if (!drawn) return;
    drawn = null;
    refused = false;
    drawShape();
  };

  /** Add a new block to the scene and select it. */
  const add = (made: SceneBlock, name: string) => {
    const b = { ...made, key: `block-${nextKey++}` };
    blocks.set(b.key, b);
    showPreview(b, b.block);
    deselect();
    selection = { key: b.key, shape: 0, faceId: b.block.shapes[0].solid.faces[0].id };
    void save(b, b.block, name);
  };

  const finishShape = () => {
    const now = drawnBlock();
    drawn = null;
    refused = false;
    if (now && isShape(state.mode)) add(now.b, NAMES[state.mode]);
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
    refused = !!problem;
    drawShape(problem);
  };

  const onShapePointer = (event: ToolPointerEvent, ray: Ray) => {
    const press = event.phase === 'down' && event.button === 0;
    if (!drawn) {
      const floor = press ? floorAt(ray) : null;
      if (typeof floor === 'string') setState({ notice: floor });
      else if (floor) {
        const { at: from, on } = floor;
        deselect();
        drawOutline();
        drawn = { from, to: from, raised: 0, on, phase: 'footprint' };
        drawShape();
      }
      return;
    }
    if (drawn.phase === 'footprint') {
      const to = onGround(ray, drawn.on) ?? onBare(ray, drawn.on) ?? onLevel(ray, drawn.from[1]);
      const moved = to && (to[0] !== drawn.to[0] || to[2] !== drawn.to[2]);
      if (to && (moved || refused)) tryDrawn({ to });
      if (event.phase !== 'up' || event.button !== 0) return;
      if (!drawnBlock()) {
        const { notice } = state;
        drawn = null;
        refused = false;
        drawShape(notice);
      } else tryDrawn({ phase: 'height' });
      return;
    }
    if (press) return finishShape();
    const up = closestOnAxis(ray, drawn.to, [0, 1, 0]);
    if (up === null) return;
    // By fine steps: the grid lines its top lands on are those over where it stands.
    const raised = Math.round(up / FINE) * FINE;
    if (raised !== drawn.raised || refused) tryDrawn({ raised });
  };

  // --- Reshaping by a drag -----------------------------------------------------------------

  const dragged = (b: SceneBlock, distance: number): { block: Block } | { problem: string } => {
    const { from, shape, bounded, apply } = drag!;
    const result = apply(from.shapes[shape].solid, distance);
    if ('problem' in result) return { problem: PROBLEMS[result.problem] };
    const block = {
      ...from,
      shapes: from.shapes.map((s, i) => (i === shape ? { ...s, solid: result.solid } : s)),
    };
    const problem = bounded && outside(b, block);
    return problem ? { problem } : { block };
  };

  /** Show the drag's shape at a distance that works. */
  const showDrag = (b: SceneBlock, block: Block, distance: number) => {
    drag!.distance = distance;
    b.block = block;
    if (drag!.parts) parts = drag!.parts(distance);
    if (distance === 0) dropPreview(b.key);
    else showPreview(b, block);
    drawOutline();
  };

  const endDrag = (keep: boolean) => {
    refused = false;
    if (!drag) return;
    const { key, from, distance } = drag;
    const b = blocks.get(key);
    if (b && distance !== 0 && !keep) showDrag(b, from, 0);
    drag = null;
    if (b && distance !== 0 && keep) {
      const { solid } = b.block.shapes[selection!.shape];
      parts = parts.filter(part => hasPart(solid, part));
      void save(b, b.block);
    }
    drawOutline();
    setState({ readout: null });
  };

  const startDrag = (
    b: SceneBlock,
    how: Pick<NonNullable<typeof drag>, 'measure' | 'apply' | 'readout' | 'parts' | 'step'>,
  ) => {
    const { shape } = selection!;
    const bounded = !outside(b, b.block);
    drag = { key: b.key, shape, from: b.block, bounded, distance: 0, ...how };
  };

  const onDrag = (ray: Ray) => {
    const b = blocks.get(drag!.key);
    let distance = b && drag!.measure(ray);
    if (!b || distance === null || distance === undefined) return;
    let result = dragged(b, distance);
    let notice: string | null = null;
    // A move past what the block allows stops at the last grid line that works.
    const back = Math.max(drag!.step ?? step(), Math.abs(distance - drag!.distance) / 40);
    while ('problem' in result) {
      notice = result.problem;
      refused = true;
      if (Math.abs(distance - drag!.distance) <= back + 1e-9) {
        if (state.notice !== notice) setState({ notice });
        return;
      }
      distance -= Math.sign(distance - drag!.distance) * back;
      result = dragged(b, distance);
    }
    refused = notice !== null;
    if (Math.abs(distance - drag!.distance) < 1e-9) {
      if (state.notice !== notice) setState({ notice });
      return;
    }
    showDrag(b, result.block, distance);
    setState({ notice, readout: drag!.readout(distance) });
  };

  /** A distance the pointer asks for, landed on the grid. `plane` is where the drag began on it. */
  const land = (reach: number, plane: number | null, by = step()) => {
    const wanted = Math.min(REACH, Math.max(-REACH, reach));
    if (Math.abs(wanted) < by / 2) return 0;
    return plane === null ? snap(wanted, by) : snap(plane + wanted, by) - plane;
  };
  const signed = (distance: number) => `${distance > 0 ? '+' : ''}${metres(distance)} m`;

  type Hit = NonNullable<ReturnType<typeof pick>>;

  /** Move the face along its normal. */
  const startPull = ({ b, shape, faceId, point: grabbed }: Hit) => {
    const { solid } = b.block.shapes[shape];
    const axis = faceNormal(solid, findFace(solid, faceId)!);
    const normal = sceneNormal(b, solid, faceId);
    /** Scene metres per metre along `axis`. */
    const stretch = length(normal);
    const unit = normalize(normal);
    const corner = toScene(b.placement, solid.vertices[findFace(solid, faceId)!.loop[0]]);
    // Where the face stands along a scene axis; a face at an angle has no grid line to land on.
    const plane = unit.some(n => Math.abs(n) > 0.9999) ? dot(corner, unit) : null;
    const newSides = state.mode === 'extrude';
    startDrag(b, {
      measure: ray => {
        const local = {
          origin: toLocal(b.placement, ray.origin),
          dir: toLocal(b.placement, ray.dir, true),
        };
        const reach = closestOnAxis(local, grabbed, axis);
        return reach === null ? null : land(reach * stretch, plane);
      },
      apply: (from, distance) => pushPull(from, faceId, distance / stretch, newSides),
      readout: signed,
    });
  };

  /** Draw a frame inside the face, as wide as the pointer goes from where it pressed. */
  const startInset = ({ b, shape, faceId, point: grabbed }: Hit) => {
    const { solid } = b.block.shapes[shape];
    const unit = normalize(sceneNormal(b, solid, faceId));
    const start = toScene(b.placement, grabbed);
    startDrag(b, {
      measure: ray => {
        const t = dot(sub(start, ray.origin), unit) / dot(ray.dir, unit);
        if (!Number.isFinite(t) || t <= 0) return null;
        return land(length(sub(along(ray.origin, ray.dir, t), start)), null);
      },
      apply: (from, distance) =>
        insetFace(from, faceId, distance, placer(b), v => toLocal(b.placement, v)),
      readout: distance => `${metres(distance)} m`,
    });
  };

  /** Move the picked edges or corners along the scene axis the pointer follows. */
  const startMove = (b: SceneBlock, grabbed: Vec3, first: Vec3) => {
    const before = parts;
    let axis: Vec3 = [0, 1, 0];
    const by = (distance: number) =>
      toLocal(b.placement, axis.map(n => n * distance) as Vec3, true);
    startDrag(b, {
      measure: ray => {
        const moved = movedAlong(ray, grabbed);
        if (!moved) return null;
        const distance = land(moved.distance, dot(first, moved.axis));
        if (moved.axis !== axis && distance !== 0) {
          // The way along the new axis starts from where the drag began.
          if (drag!.distance !== 0) showDrag(b, drag!.from, 0);
          axis = moved.axis;
        }
        return moved.axis === axis ? distance : 0;
      },
      apply: (from, distance) => moveCorners(from, before.flat(), by(distance)),
      readout: distance =>
        axis[1]
          ? `${distance < 0 ? 'Down' : 'Up'} ${metres(Math.abs(distance))} m`
          : `${axis[0] ? 'X' : 'Z'} ${signed(distance)}`,
      parts: distance =>
        before.map(part => part.map(v => (distance ? round(along(v, by(distance), 1)) : v))),
    });
  };

  /** Cut the picked edges off, as far as the pointer goes from where it pressed. */
  const startBevel = (b: SceneBlock, grabbed: Vec3) => {
    const before = parts;
    const { round: rounded } = state.options;
    startDrag(b, {
      step: small(),
      measure: ray => land(closestOnSegment(ray, grabbed, grabbed).off, null, small()),
      apply: (from, distance) =>
        bevelEdges(from, before, distance, rounded, placer(b), v => toLocal(b.placement, v)),
      readout: distance => `${metres(distance)} m`,
      parts: distance => (distance ? [] : before),
    });
  };

  const onFacePointer = (event: ToolPointerEvent, ray: Ray) => {
    if (event.phase === 'down' && event.button === 0) {
      endDrag(false);
      const hit = pick(ray);
      const b = picked();
      // Picking blocks to combine goes on until a click on the ground.
      if (hit && b && (event.modifiers.shift || state.mode === 'combine')) {
        // Adds blocks to merge or combine, or takes them out again.
        if (hit.b !== b && !others.delete(hit.b.key)) others.add(hit.b.key);
      } else {
        deselect();
        selection = hit && { key: hit.b.key, shape: hit.shape, faceId: hit.faceId };
        if (hit && !picks(state.mode)) (state.mode === 'inset' ? startInset : startPull)(hit);
      }
      drawOutline();
      setState({ notice: null });
    } else if (event.phase === 'up' && event.button === 0) endDrag(true);
    else if (event.phase === 'move' && drag) onDrag(ray);
  };

  /** The edge or corner a ray points at, of the selected shape first, then of what it hits. */
  const pickPart = (ray: Ray, kind: 'edge' | 'corner') => {
    const hit = pick(ray);
    const surface = Math.min(
      hit?.distance ?? Infinity,
      meetGround(ctx.ground, ray)?.distance ?? Infinity,
    );
    const blocked = surface * length(ray.dir);
    const from = (b: SceneBlock, shape: number) => {
      const { solid } = b.block.shapes[shape];
      const found = partAt(solid, kind, placer(b), ray, blocked);
      return found && { b, shape, ...found };
    };
    const own = picked() && from(picked()!, selection!.shape);
    return { hit, found: own ?? (hit && from(hit.b, hit.shape)) };
  };

  const onPartPointer = (event: ToolPointerEvent, ray: Ray, kind: 'edge' | 'corner') => {
    if (event.phase === 'down' && event.button === 0) {
      endDrag(false);
      const { hit, found } = pickPart(ray, kind);
      const bevels = state.mode === 'bevel';
      const same = !!found && selection?.key === found.b.key && selection.shape === found.shape;
      const known = same ? parts.find(p => samePart(p, found.part)) : undefined;
      if (event.modifiers.shift) {
        // Shift adds to what is picked, or takes it out again.
        if (known) parts = parts.filter(p => p !== known);
        else if (same) parts = [...parts, found.part];
      } else if (!found) {
        deselect();
        selection = hit && { key: hit.b.key, shape: hit.shape, faceId: hit.faceId };
        if (hit && bevels) {
          // Away from its edges, a face stands for all of them.
          const { solid } = hit.b.block.shapes[hit.shape];
          parts = edgesOfFace(solid, findFace(solid, hit.faceId)!);
          startBevel(hit.b, toScene(hit.b.placement, hit.point));
        }
      } else {
        if (!same) {
          deselect();
          const { solid } = found.b.block.shapes[found.shape];
          selection = { key: found.b.key, shape: found.shape, faceId: solid.faces[0].id };
        }
        if (!known) parts = [found.part];
        if (bevels) startBevel(found.b, found.at);
        else startMove(found.b, found.at, toScene(found.b.placement, (known ?? found.part)[0]));
      }
      drawOutline();
      setState({ notice: null });
    } else if (event.phase === 'up' && event.button === 0) endDrag(true);
    else if (event.phase === 'move' && drag) onDrag(ray);
  };

  /** The edge of the face a ray hits that it passes closest to, of all of them or `among` some. */
  const edgeBeside = (
    { b, shape, faceId }: Hit,
    ray: Ray,
    among?: Array<[number, number]>,
  ): [number, number] | null => {
    const { solid } = b.block.shapes[shape];
    const placed = (v: number) => toScene(b.placement, solid.vertices[v]);
    const some = among && new Set(among.flatMap(([p, q]) => [`${p},${q}`, `${q},${p}`]));
    const edges = faceEdges(findFace(solid, faceId)!).filter(e => !some || some.has(`${e}`));
    if (edges.length === 0) return null;
    return edges
      .map(edge => ({ edge, off: closestOnSegment(ray, placed(edge[0]), placed(edge[1])).off }))
      .reduce((best, e) => (e.off < best.off ? e : best)).edge;
  };

  /** The cut across the edge nearest the pointer, or null where it would miss the shape. */
  const cutAt = (ray: Ray) => {
    const hit = pick(ray);
    if (!hit) return null;
    const { b, shape } = hit;
    const { solid } = b.block.shapes[shape];
    const place = placer(b);
    const [from, to] = edgeBeside(hit, ray)!.map(v => solid.vertices[v]);
    const [start, end] = [place(from), place(to)];
    const size = length(sub(end, start));
    const unit = normalize(sub(end, start));
    const wanted = dot(sub(closestOnSegment(ray, start, end).point, start), unit);
    const line = unit.some(n => Math.abs(n) > 0.9999) ? dot(start, unit) : 0;
    const at = snap(line + wanted) - line;
    if (at < FINE / 2 || at > size - FINE / 2) return null;
    const dir = sub(to, from);
    return { hit, solid, point: along(from, dir, at / size), normal: normalize(dir), at, size };
  };

  const showCut = (cut: ReturnType<typeof cutAt>) => {
    const lines = cut ? sectionLines(cut.solid, cut.point, cut.normal) : [];
    const place = cut && placer(cut.hit.b);
    const width = Math.max(0.01, cut ? 2 * lineWidth(place!(cut.point)) : 0);
    surface?.setPreviewMesh(
      'blocks:cut',
      lines.length
        ? outlineMesh(
            lines.map(([p, q]) => [place!(p), place!(q)]),
            ORANGE,
            width,
          )
        : null,
    );
    const readout = cut ? `${metres(cut.at)} + ${metres(cut.size - cut.at)} m` : null;
    if (readout !== state.readout) setState({ readout });
  };

  const onCutPointer = (event: ToolPointerEvent, ray: Ray) => {
    if (event.phase === 'move') return showCut(cutAt(ray));
    if (event.phase !== 'down' || event.button !== 0) return;
    const cut = cutAt(ray);
    const hit = cut?.hit ?? pick(ray);
    deselect();
    selection = hit && { key: hit.b.key, shape: hit.shape, faceId: hit.faceId };
    const result = cut && cutAround(cut.solid, cut.point, cut.normal);
    if (result && 'solid' in result) {
      const { b, shape } = cut.hit;
      const shapes = b.block.shapes.map((s, i) => (i === shape ? { ...s, ...result } : s));
      const block = { ...b.block, shapes };
      showPreview(b, block);
      void save(b, block);
    }
    showCut(null);
    drawOutline();
    setState({ notice: result && 'problem' in result ? PROBLEMS[result.problem] : null });
  };

  // --- Trims, railings and copies ----------------------------------------------------------

  const cancelMaking = () => {
    if (!making) return;
    making = null;
    refused = false;
    surface?.setPreviewMesh('blocks:new', null);
    surface?.setInstances?.('blocks:row', null);
    setState({ readout: null });
  };

  /** One mesh of several blocks, already where they stand. */
  const previewOf = (made: SceneBlock[]) => {
    const nothing = { block: { shapes: [], materials: {} }, placement: [] };
    return blockPreview(mergeBlocks([nothing, ...made]), v => v, textures.of);
  };

  const showMade = (ray: Ray) => {
    const next = making!.update(ray);
    if (typeof next === 'string') {
      refused = true;
      if (state.notice !== next) setState({ notice: next });
      return;
    }
    refused = !!next?.notice;
    if (next?.id === making!.made?.id && (next?.notice ?? null) === state.notice) return;
    making!.made = next;
    if (next?.row) showRow('blocks:row', next.blocks, next.row);
    else {
      surface?.setInstances?.('blocks:row', null);
      surface?.setPreviewMesh('blocks:new', next && previewOf(next.blocks));
    }
    setState({ readout: next?.readout ?? null, notice: next?.notice ?? null });
  };

  const onMakingPointer = (
    event: ToolPointerEvent,
    ray: Ray,
    start: (ray: Ray) => Omit<NonNullable<typeof making>, 'made'> | string | null,
  ) => {
    if (event.phase === 'down' && event.button === 0) {
      cancelMaking();
      const how = start(ray);
      setState({ notice: typeof how === 'string' ? how : null });
      if (!how || typeof how === 'string') return;
      making = { ...how, made: null };
      showMade(ray);
    } else if (event.phase === 'move' && making) showMade(ray);
    else if (event.phase === 'up' && event.button === 0 && making) {
      const { made, finish } = making;
      const { notice } = state;
      cancelMaking();
      if (made?.blocks.length) finish(made.blocks, made.row);
      setState({ notice });
      drawOutline();
    }
  };

  /** Solids in scene space as one block that isn't in the scene yet, standing on its own foot. */
  const blockOf = (solids: Solid[]): SceneBlock => {
    const { min, max } = bounds(solids.flatMap(s => s.vertices));
    const foot: Vec3 = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2];
    const shapes = solids.map(solid => ({
      solid: { ...solid, vertices: solid.vertices.map(v => round(sub(v, foot))) },
    }));
    const material = plainMaterial(DEFAULT_COLOR);
    const materials = { [materialName(material)]: material };
    const placement = [at(...foot)];
    return {
      key: 'new',
      entity: null,
      src: '',
      collides: true,
      placement,
      block: { shapes, materials },
    };
  };
  const PLAIN = materialName(plainMaterial(DEFAULT_COLOR));

  /** Where a trim beside the edge nearest the pointer would run. */
  const trimAt = (ray: Ray) => {
    const hit = pick(ray);
    if (!hit) return null;
    const { b, shape, faceId } = hit;
    const { solid } = b.block.shapes[shape];
    // A side of a cylinder has no edge of its own upwards.
    const edge = edgeBeside(hit, ray, sharpEdges(solid));
    const path = edge && trimPath(solid, faceId, edge, state.options.trimAround, placer(b));
    return path && { hit, edge, path };
  };

  const startTrim = (ray: Ray) => {
    const found = trimAt(ray);
    if (!found) return pick(ray) && t('A trim doesn’t fit along this edge.');
    const { hit, edge, path } = found;
    const { solid } = hit.b.block.shapes[hit.shape];
    const placed = { ...solid, vertices: solid.vertices.map(placer(hit.b)) };
    const [p, q] = edge.map(v => placed.vertices[v]);
    const normal = faceNormal(placed, findFace(placed, hit.faceId)!);
    const inward = cross(normal, normalize(sub(q, p)));
    const long = metres(pathLength(path));
    return {
      cursor: 'grabbing',
      update: (now: Ray) => {
        const reach = dot(sub(p, now.origin), normal) / dot(now.dir, normal);
        if (!Number.isFinite(reach) || reach <= 0) return null;
        const size = snap(dot(sub(along(now.origin, now.dir, reach), p), inward), small());
        if (size < FINE / 2) return null;
        const trim = trimSolid(path, size, state.options.trimDepth, PLAIN);
        if (!trim) return t('A trim that wide doesn’t fit here.');
        const made = blockOf([trim]);
        return (
          outside(made, made.block) || {
            id: metres(size),
            blocks: [made],
            readout: `${metres(size)} m ${path.band ? 'high' : 'wide'}, ${long} m long`,
          }
        );
      },
      finish: ([made]: SceneBlock[]) => add(made, 'Trim'),
    };
  };

  /** The height of what a post stands on near a spot, or the spot's own over nothing. */
  const standsOn = ([x, y, z]: Vec3) => {
    const down: Ray = { origin: [x, y + 0.6, z], dir: [0, -1, 0] };
    const met = Math.min(
      pick(down)?.distance ?? Infinity,
      meetGround(ctx.ground, down)?.distance ?? Infinity,
      meetGround(holeFloors(ctx.ground), down)?.distance ?? Infinity,
    );
    return met < 2 ? down.origin[1] - met : y;
  };

  /** Draw copies of the item, as its model or, where the viewport can't, as boxes. */
  const showRow = (id: string, boxes: SceneBlock[], row: ToolTransform[]) => {
    if (surface?.instancing && surface.setInstances) {
      surface.setInstances(id, { src: item!.value.src, instances: new Map(row.entries()) });
    } else surface?.setPreviewMesh('blocks:new', previewOf(boxes));
  };

  /** Copies of the item from one point to another, or why they don't fit. */
  const rowAlong = (from: Vec3, to: Vec3): Made | string => {
    const { itemEvery: every, itemTurn: turn } = state.options;
    const row = rowOf(item!, [from, to], { every, turn, most: MOST_COPIES }, standsOn);
    const { min, max } = item!.box;
    const size = sub(max, min).map(n => Math.max(n, FINE)) as Vec3;
    const solid = boxSolid({ x: size[0], y: size[1], z: size[2] }, PLAIN);
    const middle: Vec3 = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2];
    const vertices = solid.vertices.map(v => v.map((n, i) => n + middle[i]) as Vec3);
    const box = blockOf([{ ...solid, vertices }]);
    const boxes = row.map(
      (copy): SceneBlock => ({
        ...box,
        placement: [...box.placement, { ...at(0, 0, 0), ...copy } as TransformType],
      }),
    );
    const problem = boxes.map(b => outside(b, b.block)).find(Boolean);
    const n = row.length;
    return (
      problem || {
        id: to.join(),
        blocks: boxes,
        row,
        readout: `${n} ${n === 1 ? 'copy' : 'copies'}, ${metres(length(sub(to, from)))} m`,
      }
    );
  };

  /** Add copies of the item to the scene under one entity, as one undo step. */
  const addRow = async (from: Vec3, row: ToolTransform[]) => {
    const { value } = item!;
    const name = state.item!;
    const id = `blocks:row-${nextKey++}`;
    if (surface?.instancing) {
      surface.setInstances?.(id, { src: value.src, instances: new Map(row.entries()) });
    }
    let known = new Set<Entity>();
    await enqueue(async () => {
      known = new Set((await ctx.scene.query(GLTF)).map(m => m.entity));
      const { parent: _, ...stands } = at(...from);
      await ctx.commit({
        ecs: [
          {
            op: 'createEntity',
            ref: 'railing',
            name: 'Railing',
            components: { [TRANSFORM]: stands },
          },
          ...row.map(
            ({ position, rotation, scale }, i): EcsEdit => ({
              op: 'createEntity',
              ref: `copy-${i}`,
              name,
              parent: { ref: 'railing' },
              components: {
                [TRANSFORM]: {
                  position: point(sub(vec(position), from)),
                  rotation,
                  scale,
                },
                [GLTF]: value,
              },
            }),
          ),
        ],
      });
      await sync();
    });
    const made = (await ctx.scene.query<GltfValue>(GLTF)).filter(
      m => m.value.src === value.src && !known.has(m.entity),
    );
    await Promise.all(made.map(m => modelShown(m.entity, m.value.src)));
    surface?.setInstances?.(id, null);
  };

  /** Read the item a railing repeats. False when it has no model. */
  const useItem = async (entity: Entity) => {
    const value = await ctx.scene.get<GltfValue>(entity, GLTF);
    if (!value?.src) return false;
    // A folder the tool may not read has no size to tell; the creator sets the distance.
    const bytes = await ctx.files.read(value.src).catch(() => null);
    const name = await ctx.scene.get<{ value: string }>(entity, NAME);
    const places = await ctx.scene.query<TransformType>(TRANSFORM);
    const placement = placementOf(entity, new Map(places.map(p => [p.entity, p.value])));
    if (disposed) return true;
    item = { entity, value, placement, box: (bytes && modelBox(bytes)) || UNKNOWN_BOX };
    setState({ item: name?.value ?? NAMES.box });
    return true;
  };

  const startRailing = (ray: Ray) => {
    const repeats = state.options.railingOf === 'item';
    if (repeats && !item) return t('Pick the item to repeat first.');
    const floor = floorAt(ray);
    if (!floor || typeof floor === 'string') return floor;
    const { at: from } = floor;
    return {
      cursor: 'crosshair',
      update: (now: Ray) => {
        const met = levelAt(now);
        const level = onLevel(now, from[1]);
        const end = met && typeof met !== 'string' ? met.at : level;
        const run = (to: Vec3) => Math.hypot(to[0] - from[0], to[2] - from[2]);
        const steep = !!end && Math.abs(end[1] - from[1]) > run(end) * STEEP_RAIL;
        const to = steep ? level : end;
        if (!to || run(to) < 0.2) return null;
        if (repeats) return rowAlong(from, to);
        const { railingHeight: height, railingSpacing: spacing } = state.options;
        const made = blockOf(railingSolids(from, to, { height, spacing }, standsOn, PLAIN));
        const slope = Math.round((Math.atan2(to[1] - from[1], run(to)) * 180) / Math.PI);
        return (
          outside(made, made.block) || {
            id: to.join(),
            blocks: [made],
            readout: `${metres(length(sub(to, from)))} m${slope ? `, ${Math.abs(slope)}°` : ''}`,
          }
        );
      },
      finish: ([made]: SceneBlock[], row?: ToolTransform[]) =>
        row ? void addRow(from, row) : add(made, 'Railing'),
    };
  };

  const sceneBounds = (b: SceneBlock) =>
    bounds(b.block.shapes.flatMap(s => s.solid.vertices.map(placer(b))));

  /**
   * Makes copies of a block moved by some metres. On the ground a copy keeps its height over
   * it, or sinks where that leaves a gap below; `sunk` says how far.
   */
  const copier = (b: SceneBlock) => {
    const { min, max } = sceneBounds(b);
    const under = (dx: number, dz: number) =>
      footingOn(
        ctx.ground,
        { min: [min[0] + dx, min[2] + dz], max: [max[0] + dx, max[2] + dz] },
        step(),
        null,
      );
    const here = under(0, 0);
    const stands = min[1] < here.top;
    const moved = (by: Vec3): SceneBlock => {
      const [own, ...above] = b.placement;
      const local = toLocal(above, by, true).map((n, i) => n + vec(own.position)[i]) as Vec3;
      const position = point(local) as TransformType['position'];
      return { ...b, entity: null, placement: [{ ...own, position }, ...above] };
    };
    return ([dx, dy, dz]: Vec3) => {
      if (!stands || dy !== 0) return { copy: moved([dx, dy, dz]), sunk: 0 };
      const there = under(dx, dz);
      const up = there.level - here.level;
      const sunk = ceilTo(Math.max(0, min[1] + up - there.low), LEVEL);
      return { copy: moved([dx, up - sunk, dz]), sunk };
    };
  };

  /** Copies side by side, as far as the pointer goes from where it pressed. */
  const startRepeat = (ray: Ray) => {
    const hit = pick(ray);
    deselect();
    selection = hit && { key: hit.b.key, shape: hit.shape, faceId: hit.faceId };
    drawOutline();
    if (!hit) return null;
    const { b } = hit;
    if (b.entity === null) return null;
    const grabbed = toScene(b.placement, hit.point);
    const { min, max } = sceneBounds(b);
    const copyBy = copier(b);
    const bounded = !outside(b, b.block);
    return {
      cursor: 'grabbing',
      update: (now: Ray) => {
        const moved = movedAlong(now, grabbed);
        if (!moved) return null;
        const k = moved.axis.indexOf(1);
        const pitch = max[k] - min[k] + state.options.gap;
        const wanted = Math.min(MOST_COPIES, Math.round(Math.abs(moved.distance) / pitch));
        const by = Math.sign(moved.distance) * pitch;
        const copies: SceneBlock[] = [];
        let notice: string | undefined;
        while (copies.length < wanted && !notice) {
          const { copy } = copyBy(moved.axis.map(n => n * by * (copies.length + 1)) as Vec3);
          notice = (bounded && outside(copy, copy.block)) || undefined;
          if (!notice) copies.push(copy);
        }
        const n = copies.length;
        if (n === 0 && !notice) return null;
        return {
          id: `${k}:${by}:${n}`,
          blocks: copies,
          readout: `${n} ${n === 1 ? 'copy' : 'copies'}, ${'XYZ'[k]} ${signed(by * n)}`,
          notice,
        };
      },
      finish: (copies: SceneBlock[]) => void addCopies(b, copies),
    };
  };

  /** Add copies of a block to the scene as one undo step. They share its model. */
  const addCopies = async (b: SceneBlock, copies: SceneBlock[]) => {
    const preview = `blocks:copies-${nextKey++}`;
    surface?.setPreviewMesh(preview, previewOf(copies));
    const known = new Set([...blocks.values()].map(o => o.entity));
    await enqueue(async () => {
      const value = b.entity !== null && (await ctx.scene.get<GltfValue>(b.entity, GLTF));
      if (!value) return;
      await ctx.commit({
        ecs: copies.map(
          ({ placement: [{ parent, ...transform }] }, i): EcsEdit => ({
            op: 'createEntity',
            ref: `copy-${i}`,
            name: NAMES.box,
            ...(parent ? { parent } : {}),
            components: { [TRANSFORM]: transform, [GLTF]: value },
          }),
        ),
      });
      await sync();
    });
    const made = [...blocks.values()].filter(o => o.src === b.src && !known.has(o.entity));
    await Promise.all(made.map(o => o.entity !== null && modelShown(o.entity, o.src)));
    surface?.setPreviewMesh(preview, null);
  };

  /** The block under the pointer, mirrored on the side it points at. */
  const mirrorAt = (ray: Ray) => {
    const hit = pick(ray);
    if (!hit) return null;
    const { b, shape, faceId } = hit;
    const { solid } = b.block.shapes[shape];
    const placed = { ...solid, vertices: solid.vertices.map(placer(b)) };
    const normal = faceNormal(placed, findFace(placed, faceId)!);
    const copy = { ...b, entity: null, ...mirrored(b, toScene(b.placement, hit.point), normal) };
    return { hit, copy, problem: outside(copy, copy.block) };
  };

  const onMirrorPointer = (event: ToolPointerEvent, ray: Ray) => {
    if (event.phase !== 'down' || event.button !== 0) return;
    const found = mirrorAt(ray);
    if (!found) deselect();
    else if (!found.problem) add(found.copy, NAMES.box);
    drawOutline();
    setState({ notice: found?.problem ?? null });
  };

  // --- What the panel asks for -------------------------------------------------------------

  /** Save a new look of a face, the selected one by default, or of its whole block. */
  const restyle = async (
    whole: boolean,
    change: (block: Block, target: Target | null) => Block,
    target = selection,
  ) => {
    const b = target && blocks.get(target.key);
    if (!b || drag?.key === b.key) return;
    const block = change(b.block, whole ? null : target);
    if (JSON.stringify(canonicalBlock(block)) === JSON.stringify(b.block)) return;
    showPreview(b, block);
    const saved = save(b, block);
    setState({});
    await saved;
  };

  /** Save the colour that rested, on the face it was picked for. */
  const saveColor = async () => {
    if (!resting) return;
    const { target, color, whole, timer } = resting;
    clearTimeout(timer);
    resting = null;
    await restyle(
      whole,
      (block, to) => paint(block, to, now => plainMaterial(color, now.texture)),
      target,
    );
  };

  const setColor = async (color: string, whole: boolean, rests: boolean) => {
    if (!selection) return;
    if (resting && isSame(resting.target, selection) && resting.whole === whole) {
      clearTimeout(resting.timer);
    } else void saveColor();
    const timer = setTimeout(() => void saveColor(), COLOR_DELAY_MS);
    resting = { target: selection, color, whole, timer };
    if (rests) setState({});
    else await saveColor();
  };

  const setTexture = async (choice: TextureChoice | null, whole: boolean) => {
    painting = selection;
    setState({ busy: true, notice: null, error: null });
    try {
      const texture = choice && (await textures.take(choice));
      await restyle(
        whole,
        (from, target) => {
          // A new image comes at its own size, unless the creator sized the one before.
          const block = !texture
            ? from
            : changeFaces(from, target, f => {
                const before = textureOfFile(from.materials[f.material].texture);
                const size = textureOfFile(texture.name)?.size ?? DEFAULT_UV.scale[0];
                return { ...f, uv: resizedUv(f.uv, before?.size ?? DEFAULT_UV.scale[0], size) };
              });
          return paint(block, target, now => {
            if (!texture) return plainMaterial(now.texture ? DEFAULT_COLOR : now.color);
            // The default grey would only darken a face's first texture.
            return plainMaterial(now.texture ? now.color : '#ffffff', texture.name);
          });
        },
        painting,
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

  const duplicate = async () => {
    const b = picked();
    // Two copies of the same block would stand in the same place.
    if (!b || state.busy) return;
    setState({ busy: true });
    await enqueue(async () => {
      const value = b.entity !== null && (await ctx.scene.get<GltfValue>(b.entity, GLTF));
      if (!value) return;
      const { min, max } = sceneBounds(b);
      const [w, d] = [max[0] - min[0], max[2] - min[2]];
      const beside: Vec3[] = [
        [w, 0, 0],
        [-w, 0, 0],
        [0, 0, d],
        [0, 0, -d],
      ];
      const copies = beside.map(copier(b));
      const inside = copies.filter(({ copy }) => !outside(copy, copy.block));
      const { copy } = (inside.length > 0 ? inside : copies).reduce((best, c) =>
        c.sunk < best.sunk ? c : best,
      );
      copy.key = `block-${nextKey++}`;
      await create(copy, NAMES.box, value);
      blocks.set(copy.key, copy);
      if (selection?.key === b.key) {
        others.clear();
        parts = [];
        selection = { ...selection, key: copy.key };
        drawOutline();
      }
      entities++;
      measure();
    });
    setState({ busy: false });
  };

  const remove = () => {
    const gone = [picked(), ...[...others].map(key => blocks.get(key))];
    return enqueue(async () => {
      const ecs = gone.flatMap((b): EcsEdit[] =>
        b && b.entity !== null && blocks.has(b.key)
          ? [{ op: 'removeEntity', entity: b.entity }]
          : [],
      );
      if (ecs.length > 0) await ctx.commit({ ecs });
      await sync();
    });
  };

  /** The selected block and the others picked with it, or null when they can't become one. */
  const together = async () => {
    // Saves under way first: a block still being added has no entity to remove.
    await queue;
    const b = picked();
    const more = [...others].flatMap(key => blocks.get(key) ?? []);
    if (!b || more.length === 0) return null;
    if (more.some(o => o.entity === null || parents.has(o.entity))) {
      setState({ notice: t('One of these blocks has items attached to it, so it has to stay.') });
      return null;
    }
    return { b, more };
  };

  /** Save what the selected block became with the others in it, which go. */
  const absorb = async (b: SceneBlock, block: Block, more: SceneBlock[]) => {
    others.clear();
    parts = [];
    showPreview(b, block);
    surface?.setPreviewMesh('blocks:try', null);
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

  const merge = async () => {
    const all = await together();
    if (!all || state.busy) return;
    const block = mergeBlocks([all.b, ...all.more]);
    // The others take the first one's scale, which can leave them too small to be shapes.
    if (!block.shapes.every(({ solid }) => isSound(solid))) {
      return setState({
        notice: t('These blocks are scaled too differently. Pick the smallest one first.'),
      });
    }
    setState({ busy: true });
    try {
      await absorb(all.b, block, all.more);
    } finally {
      setState({ busy: false });
    }
  };

  const combine = async (kind: CombineKind) => {
    const all = await together();
    if (!all || state.busy) return;
    const { b, more } = all;
    const from = b.block;
    /** Each block with its shape and where it stands, to tell whether one changed meanwhile. */
    const now = [b, ...more].map(o => ({ o, block: o.block, at: JSON.stringify(o.placement) }));
    setState({ busy: true, notice: null, error: null });
    try {
      const tools = more.flatMap(o => shapesIn(b.placement, o));
      const result = await combiner.combine({ kind, shapes: from.shapes, tools });
      // An undo, or another edit, came first.
      const isStill = ({ o, block, at }: (typeof now)[number]) =>
        blocks.has(o.key) && o.block === block && JSON.stringify(o.placement) === at;
      if (!now.every(isStill)) {
        return setState({ notice: t('One of these blocks changed meanwhile. Try again.') });
      }
      if ('problem' in result) return setState({ notice: COMBINE_PROBLEMS[result.problem] });
      const { shapes } = result;
      const materials = allMaterials([from, ...more.map(o => o.block)]);
      selection = { key: b.key, shape: 0, faceId: shapes[0].solid.faces[0].id };
      await absorb(b, { shapes, materials }, more);
    } catch (e) {
      fail(e);
    } finally {
      setState({ busy: false });
      stopTrying();
    }
  };

  /** Blocks hidden behind the picture of what combining them would make. */
  let trying: SceneBlock[] | null = null;
  const stopTrying = () => {
    surface?.setPreviewMesh('blocks:try', null);
    const back = (trying ?? []).flatMap(b =>
      b.entity !== null && !previews.has(b.key) ? [b.entity] : [],
    );
    trying = null;
    if (back.length > 0) surface?.setEntitiesHidden(back, false);
  };

  /** Show in the viewport what combining the picked blocks would make. */
  const tryCombine = async (kind: CombineKind | null) => {
    if (state.busy) return;
    stopTrying();
    const b = picked();
    const more = [...others].flatMap(key => blocks.get(key) ?? []);
    if (!kind || !b || more.length === 0 || saving > 0 || previews.size > 0) return;
    const mine = (trying = [b, ...more]);
    const { block } = b;
    const tools = more.flatMap(o => shapesIn(b.placement, o));
    const result = await combiner.combine({ kind, shapes: block.shapes, tools }).catch(() => null);
    if (trying !== mine || disposed || !result || 'problem' in result) return;
    const materials = allMaterials(mine.map(o => o.block));
    const made = { shapes: result.shapes, materials };
    surface?.setPreviewMesh('blocks:try', blockPreview(made, placer(b), textures.of));
    surface?.setEntitiesHidden(
      mine.flatMap(o => o.entity ?? []),
      true,
    );
  };

  const swap = () => {
    const b = picked();
    const other = blocks.get([...others][0]);
    if (!b || !other || others.size !== 1 || state.busy) return;
    stopTrying();
    select([other, b]);
    drawOutline();
    setState({ notice: null });
  };

  // --- The editor's own selection --------------------------------------------------------------

  /** Pick blocks, the first to keep. */
  const select = ([first, ...more]: SceneBlock[]) => {
    deselect();
    if (!first) return;
    const { solid } = first.block.shapes[0];
    selection = { key: first.key, shape: 0, faceId: solid.faces[0].id };
    for (const b of more) others.add(b.key);
  };

  /** Leave the viewport to the editor's own selection, with the picked blocks selected in it. */
  const stepAside = async (aside: NonNullable<BlocksState['aside']>) => {
    if (!ctx.selection || state.aside === aside) return;
    const chosen =
      aside === 'arrange' ? [picked(), ...[...others].map(key => blocks.get(key))] : [];
    void saveColor();
    setMode(state.mode);
    deselect();
    aim = null;
    surface?.capturePointer(false);
    setState({ aside });
    drawOutline();
    look();
    // A block still being added has no entity to select yet.
    await queue;
    if (disposed || state.aside !== aside) return;
    await ctx.selection.set(chosen.flatMap(b => b?.entity ?? []));
  };

  /** Take the viewport again, with the blocks the editor has selected picked. */
  const stepBack = async () => {
    if (!state.aside) return;
    const chosen = state.aside === 'arrange' ? ctx.selection!.get() : [];
    await ctx.selection!.set([]);
    if (disposed) return;
    surface?.capturePointer(true);
    select(chosen.flatMap(entity => [...blocks.values()].find(b => b.entity === entity) ?? []));
    setState({ aside: null, notice: null });
    drawOutline();
  };

  const onSelection = async () => {
    const [entity] = state.aside === 'item' ? ctx.selection!.get() : [];
    if (entity === undefined) return;
    const known = await useItem(entity);
    if (disposed || state.aside !== 'item') return;
    if (!known) return setState({ notice: t('That has no model to repeat. Pick another item.') });
    // Copies end to end, to begin with.
    const every = Math.max(0.1, Math.round(lengthAlong(item!, 0) * 100) / 100);
    const options = { ...state.options, itemEvery: every, itemTurn: 0 };
    await stepBack();
    setState({ options });
  };

  // --- Input -------------------------------------------------------------------------------

  /** The edges of what a click would take, by a name that changes with them. */
  type Hover = { id: string; edges: Array<[Vec3, Vec3]> };

  /** What the pointer is ready to do, as a cursor and as an outline of what a click takes. */
  const aimed = (ray: Ray, shift: boolean): { cursor: string | null; hover?: Hover } => {
    const { mode } = state;
    if (state.busy) return { cursor: 'progress' };
    if (refused) return { cursor: 'not-allowed' };
    if (drag) return { cursor: 'grabbing' };
    if (making) return { cursor: making.cursor };
    if (isShape(mode) || mode === 'railing') {
      if (drawn) return { cursor: drawn.phase === 'height' ? 'ns-resize' : 'crosshair' };
      const floor = floorAt(ray);
      return { cursor: floor && typeof floor !== 'string' ? 'crosshair' : 'not-allowed' };
    }
    if (mode === 'cut') {
      const cut = cutAt(ray);
      if (!cut) return { cursor: pick(ray) ? 'not-allowed' : null };
      const up = normalize(toScene(cut.hit.b.placement, cut.normal, true))[1];
      return { cursor: Math.abs(up) > 0.7 ? 'row-resize' : 'col-resize' };
    }
    const name = (b: SceneBlock, ...rest: unknown[]) => [b.key, b.src, ...rest].join(':');
    const whole = (b: SceneBlock): Hover => ({
      id: name(b),
      edges: b.block.shapes.flatMap(s => edgesOf(b, s.solid)),
    });
    const faceOf = ({ b, shape, faceId }: Hit): Hover => {
      const { solid } = b.block.shapes[shape];
      const edges = faceEdges(findFace(solid, faceId)!).map(edge =>
        edge.map(v => solid.vertices[v]),
      );
      return {
        id: name(b, shape, faceId),
        edges: edges.map(([p, q]): [Vec3, Vec3] => [placer(b)(p), placer(b)(q)]),
      };
    };
    if (mode === 'trim') {
      const found = trimAt(ray);
      if (!found) return { cursor: pick(ray) ? 'not-allowed' : null };
      const { points, closed } = found.path;
      const next = [...points.slice(1), ...(closed ? [points[0]] : [])];
      const id = name(found.hit.b, 'trim', ...found.edge, found.hit.faceId, closed);
      return { cursor: 'crosshair', hover: { id, edges: next.map((q, i) => [points[i], q]) } };
    }
    if (mode === 'mirror') {
      const found = mirrorAt(ray);
      if (!found) return { cursor: null };
      if (found.problem) return { cursor: 'not-allowed' };
      const { hit, copy } = found;
      const edges = copy.block.shapes.flatMap(s => edgesOf(copy, s.solid));
      return { cursor: 'copy', hover: { id: name(hit.b, hit.shape, hit.faceId), edges } };
    }
    if (mode === 'repeat') {
      const hit = pick(ray);
      return hit ? { cursor: 'grab', hover: whole(hit.b) } : { cursor: null };
    }
    const kind = partKind(mode);
    if (kind) {
      const { hit, found } = pickPart(ray, kind);
      if (!found && !hit) return { cursor: null };
      if (!found) {
        return mode === 'bevel' && !shift
          ? { cursor: 'grab', hover: faceOf(hit!) }
          : { cursor: 'pointer', hover: whole(hit!.b) };
      }
      const { b, part } = found;
      const [p, q] = part.map(placer(b));
      const known = parts.some(o => samePart(o, part));
      const hover = known
        ? undefined
        : { id: name(b, ...part), edges: [q ? ([p, q] as [Vec3, Vec3]) : dotAt(p)] };
      if (!shift) return { cursor: 'grab', hover };
      const same = selection?.key === b.key && selection.shape === found.shape;
      return same ? { cursor: known ? 'pointer' : 'copy', hover } : { cursor: null };
    }
    const hit = pick(ray);
    if (!hit) return { cursor: null };
    const { b, shape, faceId } = hit;
    const first = picked();
    if (first && (shift || mode === 'combine')) {
      if (b === first) return { cursor: null };
      return others.has(b.key) ? { cursor: 'pointer' } : { cursor: 'copy', hover: whole(b) };
    }
    if (mode === 'combine') return { cursor: 'pointer', hover: whole(b) };
    const known =
      selection?.key === b.key && selection.shape === shape && selection.faceId === faceId;
    return { cursor: picks(mode) ? 'pointer' : 'grab', hover: known ? undefined : faceOf(hit) };
  };

  let shownCursor: string | null = null;
  let shownHover: string | undefined;
  /** Bring the cursor and the outline under it in line with what a click or drag does now. */
  function look() {
    const { cursor, hover } =
      aim && !disposed && canPreview()
        ? aimed(aim.ray, aim.shift)
        : { cursor: null, hover: undefined };
    if (cursor !== shownCursor) surface?.setCursor?.(cursor);
    shownCursor = cursor;
    if (hover?.id === shownHover) return;
    shownHover = hover?.id;
    const width = hover ? lineWidth(hover.edges[0][0]) : 0;
    const thick = width * (state.mode === 'corner' && hover?.edges.length === 1 ? 6 : 1.3);
    surface?.setPreviewMesh('blocks:hover', hover ? outlineMesh(hover.edges, BLUE, thick) : null);
  }

  const onPointer = (event: ToolPointerEvent) => {
    if (!canPreview() || state.aside) return;
    if (!state.supported) setState({});
    if (event.phase === 'leave') {
      aim = null;
      showCut(null);
      return look();
    }
    const ray = { origin: vec(event.ray.origin), dir: vec(event.ray.direction) };
    if (length(ray.origin.map((n, i) => n - eye[i]) as Vec3) > 0.5) {
      eye = ray.origin;
      if (!drag) drawOutline();
    }
    const kind = partKind(state.mode);
    if (isShape(state.mode)) onShapePointer(event, ray);
    else if (kind) onPartPointer(event, ray, kind);
    else if (state.mode === 'cut') onCutPointer(event, ray);
    else if (state.mode === 'trim') onMakingPointer(event, ray, startTrim);
    else if (state.mode === 'railing') onMakingPointer(event, ray, startRailing);
    else if (state.mode === 'repeat') onMakingPointer(event, ray, startRepeat);
    else if (state.mode === 'mirror') onMirrorPointer(event, ray);
    else onFacePointer(event, ray);
    aim = { ray, shift: event.modifiers.shift };
    look();
  };

  /** Another grid size, one step finer or coarser. */
  const stepGrid = (by: number) => {
    const next = GRID_SIZES[GRID_SIZES.indexOf(state.grid) + by];
    setState({ snapping: true, ...(next ? { grid: next } : {}) });
  };

  const onKey = (event: ToolKeyEvent) => {
    if (state.aside) {
      if (event.key !== 'Escape' || event.phase === 'up') return false;
      void stepBack();
      return true;
    }
    if (event.key === 'Shift' && aim) {
      aim.shift = event.phase === 'down';
      look();
      return false;
    }
    if (event.phase === 'up') return false;
    if (event.key === 'Escape' && (drawn || drag || making)) {
      cancelShape();
      cancelMaking();
      endDrag(false);
      setState({ notice: null });
      look();
      return true;
    }
    if (event.modifiers.ctrl || event.modifiers.alt) return false;
    const shown = TEXTURE_GROUPS.find(group => group.id === state.textures)!.textures;
    const texture = state.mode === 'paint' && shown[Number(event.key) - 1];
    if (texture && selection && !state.busy) {
      void setTexture({ builtin: texture.id }, state.whole);
      return true;
    }
    const mode = TASKS[taskOf(state.mode)][Number(event.key) - 1];
    if (mode) {
      setMode(mode);
      return true;
    }
    if (event.key === '[' || event.key === ']') {
      stepGrid(event.key === ']' ? 1 : -1);
      return true;
    }
    if (event.key.toLowerCase() === 'g') {
      setState({ snapping: !state.snapping });
      return true;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && selection && !drag) {
      void remove();
      return true;
    }
    return false;
  };

  function setMode(mode: BlocksMode) {
    cancelShape();
    cancelMaking();
    endDrag(false);
    showCut(null);
    stopTrying();
    parts = [];
    setState({ mode, notice: null });
    drawOutline();
    look();
  }

  function syncSoon() {
    stale = true;
    if (saving > 0 || disposed) return;
    stale = false;
    void enqueue(sync);
  }

  /** Count the scene's files that are not blocks. */
  const countFiles = async () => {
    const listed = await Promise.all(['assets', 'custom'].map(ctx.files.list));
    const published = (path: string) =>
      !/\.(ts|tsx|md)$/.test(path) && !path.startsWith('assets/terrain/src/');
    otherFiles = listed.flat().filter(path => published(path) && !isBlocksFile(path)).length;
    measure();
  };

  const stops = [
    surface?.onPointer(onPointer),
    surface?.onKey?.(onKey),
    ctx.scene.onChange([GLTF, TRANSFORM], syncSoon),
    ctx.selection?.onChange(() => void onSelection()),
  ];
  surface?.capturePointer(true);
  await enqueue(sync);
  void enqueue(() => countFiles().catch(e => console.warn('Could not count the scene files', e)));

  return {
    getState: () => state,
    onStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async perform(action) {
      switch (action.type) {
        case 'mode':
          await stepBack();
          return setMode(action.mode);
        case 'arrange':
          return stepAside('arrange');
        case 'pickItem':
          return action.on ? stepAside('item') : stepBack();
        case 'grid':
          return setState({ grid: action.grid, snapping: true });
        case 'snapping':
          return setState({ snapping: action.on });
        case 'whole':
          return setState({ whole: action.on });
        case 'textures':
          return setState({ textures: action.group });
        case 'options':
          setState({ options: { ...state.options, ...action.options } });
          return look();
        case 'color':
          return setColor(action.color, action.whole, !!action.resting);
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
        case 'combine':
          return combine(action.kind);
        case 'try':
          return tryCombine(action.kind);
        case 'swap':
          return swap();
        case 'smooth':
          return restyle(action.whole, (block, target) => shade(block, target, action.degrees));
        case 'select': {
          const b = [...blocks.values()].find(o => o.entity === action.entity);
          if (!b) return setState({ notice: t('This block can’t be edited here.') });
          await stepBack();
          select([b]);
          setState({ mode: 'push' });
          return drawOutline();
        }
        case 'listImages': {
          const paths = await ctx.files.list('assets');
          const images = paths.filter(p => IMAGE_FILE.test(p) && !p.startsWith(`${BLOCKS_DIR}/`));
          const own = [...new Set([...blocks.values()].flatMap(b => blockTextures(b.block)))];
          const shown = own.map(name => textures.of(name)?.path).filter(path => path !== undefined);
          return setState({ sceneImages: [...new Set([...shown, ...images.sort()])] });
        }
      }
    },
    async settled() {
      // A save can be followed by a look at what the scene became.
      while (saving > 0) await queue;
    },
    dispose() {
      cancelShape();
      cancelMaking();
      endDrag(false);
      void saveColor();
      stopTrying();
      disposed = true;
      look();
      for (const stop of stops) stop?.();
      surface?.capturePointer(false);
      combiner.dispose();
      deselect();
      drawOutline();
      showCut(null);
      // Previews of saves under way stay until their model shows.
      return queue.finally(() => textures.dispose());
    },
  };
}
