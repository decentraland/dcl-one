import type { Entity } from '@dcl/ecs';

import type { ToolKeyEvent, ToolOverlayShape, ToolPointerEvent } from '../../renderer/types';
import type { EcsEdit, ToolCatalogModel, ToolContext, ToolSession } from '../types';
import type { CellSize, Coords, EdgeSettings } from './field';
import { MAX_PAINT_LAYERS, TerrainField, parcelKey } from './field';
import type { Brush, FalloffKind, RampEnd } from './brush';
import {
  applyBrush,
  applyPaint,
  applyRamp,
  fillHeight,
  halfWeightRadius,
  raiseAll,
  setHeights,
} from './brush';
import { raycastTerrain } from './ray';
import { chunkOrigin, visibleTriangles } from './mesh';
import type { ChunkMesh } from './mesh';
import { bakeChunk, chunkGeometry } from './bake';
import type {
  MeshDetail,
  PaintLayer,
  ScatterCopy,
  ScatterModel,
  TerrainSettings,
  WaterBody,
  WaterStyle,
} from './codec';
import {
  DEFAULT_LAYER_EDGE,
  MAX_LAYER_EDGE,
  TERRAIN_DIR,
  decodeScatter,
  encodeScatter,
  scatterOfPath,
  scatterPath,
  waterOfPath,
} from './codec';
import type { GenerateRecipe, HeightPicture, Preset } from './generate';
import { generate, heightPicture } from './generate';
import {
  WATER_NORMAL_PATH,
  bakeWater,
  floodRegion,
  levelFromSpill,
  spillLevel,
  spillMap,
  vertexAt,
  waterNormalBytes,
  waterOutline,
} from './water';
import type { ScatterCopies, ScatterSource } from './scatter';
import {
  bakeScatter,
  copiesNear,
  copyReach,
  dropOutside,
  dropModel,
  eraseCopies,
  randomSource,
  readScatterSource,
  scatterDab,
} from './scatter';
import { STARTER_LAYERS, starterTextureBytes } from './layers';
import { readImageInfo, textureProblem } from './image';
import {
  canAddLayer,
  canRemoveLayer,
  clampPaint,
  cleanLayerName,
  layerTexturePath,
  newLayerId,
  parcelsUsingLayer,
  removePaintLayer,
} from './layer-edits';
import {
  CHUNK_DIR,
  SETTINGS_PATH,
  decodeParcelInto,
  decodeSettings,
  encodeParcel,
  encodeSettings,
  isBakedPath,
  isLayerTexturePath,
  parcelOfChunkPath,
  quantizeParcels,
  sourcePath,
} from './codec';

export const GLTF = 'core::GltfContainer';
export const TRANSFORM = 'core::Transform';
export const LOCK = 'inspector::Lock';
export const GROUND = 'inspector::Ground';
export const TILE = 'inspector::Tile';

/** Guidelines' triangle budget per parcel, which the metrics panel also warns on. */
const TRIANGLES_PER_PARCEL_BUDGET = 10_000;
/** How long a stroke's preview stays after saving, while the viewport loads the new models. */
const PREVIEW_HANDOVER_MS = 700;
/** Longest brush step: a stall (a tab switch) must not dump seconds of brush at once. */
const MAX_STEP_SECONDS = 0.25;
const CURSOR_SEGMENTS = 48;
/** Shortest time between two model previews of a stroke, in a viewport that loads files. */
const MODEL_PREVIEW_INTERVAL_MS = 150;
const CURSOR_COLOR: [number, number, number] = [1, 0.85, 0.3];

type GltfValue = {
  src: string;
  visibleMeshesCollisionMask?: number;
  invisibleMeshesCollisionMask?: number;
};

/** What the panel's tabs switch between; each gives the pointer its own job. */
export type TerrainMode = 'sculpt' | 'paint' | 'scatter' | 'water' | 'generate';
export const TERRAIN_MODES: TerrainMode[] = ['sculpt', 'paint', 'scatter', 'water', 'generate'];

export type SculptKind = 'raise' | 'lower' | 'smooth' | 'flatten' | 'ramp';
export const SCULPT_KINDS: SculptKind[] = ['raise', 'lower', 'smooth', 'flatten', 'ramp'];

export const MIN_BRUSH_RADIUS = 0.5;
export const MAX_BRUSH_RADIUS = 16;
export const MIN_BRUSH_STRENGTH = 0.05;
/** Most scatter models one terrain keeps. */
export const MAX_SCATTER_MODELS = 16;

export type TerrainBrushSettings = {
  kind: SculptKind;
  /** Metres; a ramp's half width. */
  radius: number;
  strength: number;
  falloff: FalloffKind;
  /** The layer the paint brush lays down, an index into `layers`. */
  layer: number;
  /** The model the scatter brush places, an index into `scatter`. */
  model: number;
};

/** A paint layer as the panel shows it. */
export type TerrainLayerView = {
  id: string;
  name: string;
  url: string;
  /** How far the layer's border wanders into its neighbours, in metres. */
  edge: number;
};

/** A scatter model as the panel shows it. */
export type TerrainScatterView = ScatterModel & {
  copies: number;
  /** Why it can't be baked (a missing file, an animated model), or null. */
  problem: string | null;
};

/** A water body as the panel shows it; `empty` when its level is below the ground it was put on. */
export type TerrainWaterView = WaterBody & { empty: boolean };

export type TerrainState = {
  status: 'loading' | 'empty' | 'ready' | 'error';
  saving: boolean;
  error: string | null;
  /** A passing note about the last click, e.g. why water would not stay there. */
  hint: string | null;
  mode: TerrainMode;
  brush: TerrainBrushSettings;
  /** Flatten's height picked with Alt+click; null takes it where each stroke starts. */
  flattenHeight: number | null;
  /** A ramp's first click, waiting for the second. */
  rampStart: RampEnd | null;
  /** A Generate form's result is drawn but not saved. */
  generating: boolean;
  /** The previewed heightmap's result seen from above, as it would be applied. */
  generatePicture: HeightPicture | null;
  layers: TerrainLayerView[];
  /** Most layers a terrain can have. */
  maxLayers: number;
  /** The scene's PNG and JPEG files a layer can take its texture from. */
  sceneImages: string[];
  scatter: TerrainScatterView[];
  /** The scene's model files a scatter model can use. */
  sceneModels: string[];
  /** The asset packs' nature models, or null when not listed (yet, or not allowed). */
  catalogModels: ToolCatalogModel[] | null;
  water: TerrainWaterView[];
  /** Where the pointer is in Water mode: the level water put there would fill to, or `runs-off`. */
  waterHover: number | 'runs-off' | null;
  edges: EdgeSettings;
  meshDetail: MeshDetail;
  cellSize: CellSize;
  /** False when the viewport can't host the brush (the terrain can still be created and baked). */
  canSculpt: boolean;
  /** The scene has ground tiles a new terrain would replace. */
  hasGround: boolean;
  /** The scene's parcels no longer match the terrain's. */
  layoutChanged: boolean;
  parcels: number;
  /** Ground triangles, as baked or previewed. */
  triangles: number;
  /** Triangles of every scattered copy. */
  scatterTriangles: number;
  triangleBudget: number;
  maxHeight: number;
};

export type TerrainAction =
  | { type: 'create'; replaceGround: boolean; preset?: Preset }
  | { type: 'remove' }
  | { type: 'sync' }
  | { type: 'setMode'; mode: TerrainMode }
  | { type: 'setBrush'; brush: Partial<TerrainBrushSettings> }
  | { type: 'setFlattenHeight'; height: number | null }
  | { type: 'cancel' }
  | { type: 'setEdges'; edges: EdgeSettings }
  | { type: 'fill'; height: number }
  | { type: 'reload' }
  | { type: 'listImages' }
  | { type: 'setLayerTexture'; index: number; image: LayerImage }
  | { type: 'renameLayer'; index: number; name: string }
  | { type: 'setLayerEdge'; index: number; edge: number }
  | { type: 'setMeshDetail'; detail: MeshDetail }
  | { type: 'setCellSize'; cellSize: CellSize }
  | { type: 'addLayer' }
  | { type: 'removeLayer'; index: number }
  | { type: 'previewGenerate'; recipe: GenerateRecipe }
  | { type: 'applyGenerate' }
  | { type: 'cancelGenerate' }
  | { type: 'raiseBase'; amount: number; moveItems: boolean }
  | { type: 'setWater'; id: string; level?: number; style?: WaterStyle }
  | { type: 'removeWater'; id: string }
  | { type: 'listModels' }
  | { type: 'addScatterModel'; source: { src: string } | { catalogId: string } }
  | {
      type: 'setScatterModel';
      index: number;
      patch: Partial<Pick<ScatterModel, 'density' | 'scaleMin' | 'scaleMax' | 'turn' | 'lean'>>;
    }
  | { type: 'removeScatterModel'; index: number };

/** A new texture for a layer: one of the scene's images, or a file the creator picked. */
export type LayerImage = { path: string } | { name: string; bytes: Uint8Array };

const IMAGE_FILE = /\.(png|jpe?g)$/i;
const MODEL_FILE = /\.(glb|gltf)$/i;
const INNER_RING_COLOR: [number, number, number] = [1, 0.85, 0.3].map(c => c * 0.6) as [
  number,
  number,
  number,
];
const TARGET_COLOR: [number, number, number] = [0.35, 0.85, 1];
const COPY_COLOR: [number, number, number] = [0.45, 1, 0.45];
const RUNOFF_COLOR: [number, number, number] = [1, 0.4, 0.3];
/** How far over the water the hover outline is drawn, so the ground doesn't hide it. */
const OUTLINE_LIFT = 0.03;
/** Most copy markers the cursor draws. */
const MAX_COPY_MARKERS = 150;
/** Size steps of `[` and `]`. */
const RADIUS_STEP = 1.2;
const STRENGTH_STEP = 0.1;

/** Water and scatter draw no collider: walking through a bush or into a lake is fine. */
const looksOnly = (src: string): GltfValue => ({
  src,
  visibleMeshesCollisionMask: 0,
  invisibleMeshesCollisionMask: 0,
});

const atOrigin = (x: number, y: number, z: number) => ({
  position: { x, y, z },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
});

/** An id in `terrain.json` from a file or model name: `pine-tree`, `pine-tree-2`, … */
/** A quick fingerprint of the heights, to tell when a spill map no longer fits them. */
function heightsHash(heights: Float32Array): number {
  const bits = new Uint32Array(heights.buffer, heights.byteOffset, heights.length);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bits.length; i++) hash = Math.imul(hash ^ bits[i], 0x01000193);
  return hash >>> 0;
}

function freshId(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/\.[a-z0-9]+$/, '')
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 32) || 'item';
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}

const scatterKey = (parcel: Coords, model: string) => `${parcelKey(parcel)}|${model}`;

/** Every chunk a terrain saves points its GltfContainer at one of its baked files. */
const chunkValue = (src: string): GltfValue => ({
  src,
  visibleMeshesCollisionMask: 0,
  invisibleMeshesCollisionMask: 3, // CL_POINTER | CL_PHYSICS
});

/** Orphaned chunk files are deleted once per editor load: by then no undo step can need them. */
let orphansSwept = false;

const mimeOf = (path: string) =>
  path.endsWith('.png') ? ('image/png' as const) : ('image/jpeg' as const);

/** A chunk mesh moved from its parcel's corner to scene space, for a viewport preview. */
function inScene(mesh: ChunkMesh, origin: { x: number; z: number }): Float32Array {
  const positions = mesh.positions.slice();
  for (let v = 0; v < positions.length; v += 3) {
    positions[v] += origin.x;
    positions[v + 2] += origin.z;
  }
  return positions;
}

export async function startTerrainSession(
  ctx: ToolContext,
): Promise<ToolSession<TerrainState, TerrainAction>> {
  const listeners = new Set<(state: TerrainState) => void>();
  let state: TerrainState = {
    status: 'loading',
    saving: false,
    error: null,
    hint: null,
    mode: 'sculpt',
    brush: { kind: 'raise', radius: 4, strength: 0.5, falloff: 'smooth', layer: 1, model: 0 },
    flattenHeight: null,
    rampStart: null,
    generating: false,
    generatePicture: null,
    layers: [],
    maxLayers: MAX_PAINT_LAYERS,
    sceneImages: [],
    scatter: [],
    sceneModels: [],
    catalogModels: null,
    water: [],
    waterHover: null,
    edges: { lock: true, falloff: 2 },
    meshDetail: 'balanced',
    cellSize: 0.25,
    canSculpt: !!ctx.surface,
    hasGround: false,
    layoutChanged: false,
    parcels: 0,
    triangles: 0,
    scatterTriangles: 0,
    triangleBudget: 0,
    maxHeight: 0,
  };
  const setState = (patch: Partial<TerrainState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };

  let settings: TerrainSettings = decodeSettings(null);
  let field: TerrainField | null = null;
  let root: Entity | null = null;
  /** Chunk entity and the src this session last saw or wrote, by parcel key. */
  let chunks = new Map<string, { entity: Entity; parcel: Coords; src: string }>();
  /** Editor URL of each layer's texture. */
  let layerUrls: string[] = [];
  /** Textures the bakes name that the scene folder lacks, for the next commit to write. */
  let pendingTextures: Record<string, Uint8Array> = {};
  /** Triangles each chunk draws, by parcel key, as last baked or previewed. */
  const chunkTriangles = new Map<string, number>();
  /** Scatter entities by `parcel|model`, and water entities by body id, with the src last seen. */
  let scatterEntities = new Map<string, { entity: Entity; src: string }>();
  let waterEntities = new Map<string, { entity: Entity; src: string }>();
  /** Every scattered copy, by parcel key; parcels whose copies changed since their last save. */
  let scatterCopies: ScatterCopies = new Map();
  const scatterDirty = new Map<string, Coords>();
  /** Scatter models read once per session, by scene path. */
  const scatterSources = new Map<string, Promise<ScatterSource>>();
  /** Each read source's sideways reach, so a dab keeps copies off the scene edge. */
  const scatterReach = new Map<string, Pick<ScatterSource, 'reach' | 'extent'>>();
  const scatterProblems = new Map<string, string>();
  const random = randomSource(Date.now());
  /** Files of the terrain folder on disk or written by this session (a commit needn't repeat them). */
  const knownFiles = new Set<string>();
  /** Heights and paint before a Generate preview, to restore on cancel. */
  let generateBackup: { heights: Float32Array; paint: Uint8Array } | null = null;
  /**
   * Scattered copies and water hidden while a Generate form previews: they stand at the old
   * heights until Apply bakes them on the new ground, so they would float or sink meanwhile.
   */
  let hiddenForGenerate: Entity[] = [];
  const hideForGenerate = (hide: boolean) => {
    if (hide === hiddenForGenerate.length > 0) return;
    if (hide) {
      hiddenForGenerate = [...scatterEntities.values(), ...waterEntities.values()]
        .map(e => e.entity)
        .filter(e => e >= 0);
      ctx.surface?.setEntitiesHidden(hiddenForGenerate, true);
    } else {
      ctx.surface?.setEntitiesHidden(hiddenForGenerate, false);
      hiddenForGenerate = [];
    }
  };
  /** The pointer's modifier keys as last seen, so holding one mid-stroke takes effect. */
  let modifiers = { shift: false, ctrl: false, alt: false };
  /** The mode of the stroke under way, fixed when it starts. */
  let strokeMode: TerrainMode = 'sculpt';
  const blobUrls: string[] = [];
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();

  // Stroke state
  let stroking = false;
  let hit: { x: number; y: number; z: number } | null = null;
  let lastFrame = 0;
  let frame = 0;
  const strokeDirty = new Map<string, Coords>();
  const previewed = new Map<string, Coords>();
  const handovers = new Map<string, ReturnType<typeof setTimeout>>();

  // A viewport that can only draw model files (Bevy) previews a stroke with baked chunks
  // written outside the undo history, at most every MODEL_PREVIEW_INTERVAL_MS.
  const modelPreview = ctx.surface?.preview === 'model';
  /** Parcels changed since their last model preview. */
  const modelDirty = new Map<string, Coords>();
  /** Chunk entities drawn with a preview model, by parcel key. */
  const modelShown = new Map<string, Entity>();
  let modelPump: Promise<void> | null = null;
  /** Chunk files on disk or saved by this session: an undo step may point at any of them. */
  const keptFiles = new Set<string>();
  /** Chunk files written only for a preview, deleted once the stroke is saved. */
  const previewFiles = new Set<string>();

  const enqueue = (job: () => Promise<void>) => {
    const run = queue.then(async () => {
      if (disposed) return;
      // A failed load's message stays until the creator retries.
      setState(state.status === 'error' ? { saving: true } : { saving: true, error: null });
      try {
        await job();
      } catch (e) {
        setState({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        setState({ saving: false });
      }
    });
    queue = run;
    return run;
  };

  /** The scene's entities showing a baked ground chunk, scatter or water file. */
  const readBaked = async () => {
    const ground = new Map<string, { entity: Entity; parcel: Coords; src: string }>();
    const scatter = new Map<string, { entity: Entity; src: string }>();
    const water = new Map<string, { entity: Entity; src: string }>();
    for (const { entity, value } of await ctx.scene.query<GltfValue>(GLTF)) {
      const parcel = parcelOfChunkPath(value.src);
      const scattered = scatterOfPath(value.src);
      const body = waterOfPath(value.src);
      if (parcel) ground.set(parcelKey(parcel), { entity, parcel, src: value.src });
      else if (scattered) {
        scatter.set(scatterKey(scattered.parcel, scattered.model), { entity, src: value.src });
      } else if (body) water.set(body, { entity, src: value.src });
    }
    return { ground, scatter, water };
  };

  const bakedSignature = (baked: {
    ground: Map<string, { src: string }>;
    scatter: Map<string, { src: string }>;
    water: Map<string, { src: string }>;
  }) =>
    [baked.ground, baked.scatter, baked.water]
      .map(map =>
        [...map]
          .map(([key, { src }]) => `${key}=${src}`)
          .sort()
          .join(','),
      )
      .join('#');

  const totalTriangles = () => {
    let triangles = 0;
    for (const key of chunks.keys()) triangles += chunkTriangles.get(key) ?? 0;
    return triangles;
  };

  const totalScatterTriangles = () => {
    let triangles = 0;
    for (const copies of scatterCopies.values()) {
      for (const copy of copies) triangles += settings.scatter[copy.model]?.triangles ?? 0;
    }
    return triangles;
  };

  const scatterViews = (): TerrainScatterView[] =>
    settings.scatter.map((model, index) => {
      let copies = 0;
      for (const list of scatterCopies.values())
        for (const c of list) if (c.model === index) copies++;
      return { ...model, copies, problem: scatterProblems.get(model.src) ?? null };
    });

  const waterViews = (): TerrainWaterView[] =>
    settings.water.map(body => ({ ...body, empty: !waterEntities.has(body.id) }));

  /** The state the panel lists from the settings: scatter models, water and the totals. */
  const showLists = () =>
    setState({
      scatter: scatterViews(),
      water: waterViews(),
      scatterTriangles: totalScatterTriangles(),
      brush: {
        ...state.brush,
        model: Math.max(0, Math.min(state.brush.model, settings.scatter.length - 1)),
      },
    });

  const summarize = (layout: { parcels: Coords[] }) => {
    const sameParcels =
      chunks.size === layout.parcels.length && layout.parcels.every(p => chunks.has(parcelKey(p)));
    if (field) {
      for (const [key, chunk] of chunks) {
        if (!chunkTriangles.has(key) && field.isOwned(chunk.parcel)) {
          chunkTriangles.set(key, visibleTriangles(chunkGeometry(field, chunk.parcel, settings)));
        }
      }
    }
    setState({
      layoutChanged: chunks.size > 0 && !sameParcels,
      parcels: layout.parcels.length,
      triangles: totalTriangles(),
      triangleBudget: layout.parcels.length * TRIANGLES_PER_PARCEL_BUDGET,
      maxHeight: field?.maxHeight ?? 0,
    });
  };

  const loadField = async (layout: { base: Coords; parcels: Coords[] }) => {
    const next = new TerrainField(layout, settings.edges, settings.cellSize);
    const problems: string[] = [];
    await Promise.all(
      layout.parcels.map(async parcel => {
        const bytes = await ctx.files.read(sourcePath(parcel));
        if (!bytes) return;
        try {
          decodeParcelInto(next, parcel, bytes);
        } catch (e) {
          problems.push(`${parcelKey(parcel)}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
    );
    return { field: next, problems };
  };

  const clearPreviews = () => {
    for (const timer of handovers.values()) clearTimeout(timer);
    handovers.clear();
    for (const key of previewed.keys()) removePreview(key);
    const hidden = [...previewed.keys()]
      .map(k => chunks.get(k)?.entity)
      .filter((e): e is Entity => e !== undefined);
    ctx.surface?.setEntitiesHidden(hidden, false);
    previewed.clear();
  };

  /** Load, and on failure leave the panel in its error state instead of loading forever. */
  const loadOrFail = async () => {
    try {
      await load();
    } catch (e) {
      field = null;
      setState({ status: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  };

  const blobUrl = (bytes: Uint8Array, type: string) => {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
    blobUrls.push(url);
    return url;
  };

  /** Where each layer's texture loads from, and the starter textures the scene folder lacks. */
  const loadLayers = async () => {
    for (const url of blobUrls.splice(0)) URL.revokeObjectURL(url);
    const urls: string[] = [];
    const known = pendingTextures;
    const pending: Record<string, Uint8Array> = {};
    const read = async (path: string) => {
      const bytes = pending[path] ?? known[path];
      if (bytes) pending[path] = bytes;
      return bytes ?? (await ctx.files.read(path));
    };
    for (const layer of settings.layers) {
      let bytes = await read(layer.texture);
      const starter = STARTER_LAYERS.find(s => s.texture === layer.texture);
      if (!bytes && starter) {
        bytes = await starterTextureBytes(starter);
        pending[layer.texture] = bytes;
      }
      urls.push(bytes ? blobUrl(bytes, mimeOf(layer.texture)) : (starter?.url ?? ''));
    }
    layerUrls = urls;
    pendingTextures = pending;
    setState({
      layers: settings.layers.map((layer, i) => ({
        id: layer.id,
        name: layer.name,
        url: urls[i],
        edge: layer.edge,
      })),
      brush: { ...state.brush, layer: Math.min(state.brush.layer, settings.layers.length - 1) },
    });
  };

  /** The textures the scene folder lacks, for the next commit to write. */
  const takePendingTextures = () => {
    const files = pendingTextures;
    pendingTextures = {};
    return files;
  };

  const load = async () => {
    clearPreviews();
    generateBackup = null;
    hideForGenerate(false);
    const layout = await ctx.scene.layout();
    settings = decodeSettings(await ctx.files.read(SETTINGS_PATH));
    await loadLayers();
    const baked = await readBaked();
    chunks = baked.ground;
    scatterEntities = baked.scatter;
    waterEntities = baked.water;
    knownFiles.clear();
    for (const path of await ctx.files.list(TERRAIN_DIR)) {
      knownFiles.add(path);
      if (modelPreview) keptFiles.add(path);
    }
    const ground = await ctx.scene.query(GROUND);
    root = null;
    const common = {
      edges: settings.edges,
      meshDetail: settings.meshDetail,
      cellSize: settings.cellSize,
      hasGround: ground.length > 0,
      generating: false,
      generatePicture: null,
      rampStart: null,
    };
    if (chunks.size === 0) {
      field = null;
      scatterCopies = new Map();
      setState({ status: 'empty', ...common });
      showLists();
      summarize(layout);
      return;
    }
    const first = chunks.values().next().value!;
    const transform = await ctx.scene.get<{ parent?: Entity }>(first.entity, TRANSFORM);
    root = transform?.parent ?? null;
    const loaded = await loadField(layout);
    field = loaded.field;
    chunkTriangles.clear();
    clampPaint(field, settings.layers.length);
    scatterCopies = new Map();
    scatterDirty.clear();
    await Promise.all(
      layout.parcels.map(async parcel => {
        const bytes = await ctx.files.read(scatterPath(parcel));
        if (!bytes) return;
        try {
          const copies = decodeScatter(bytes).filter(c => c.model < settings.scatter.length);
          scatterCopies.set(parcelKey(parcel), copies);
        } catch (e) {
          loaded.problems.push(
            `${parcelKey(parcel)}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }),
    );
    setState({
      status: 'ready',
      ...common,
      error: loaded.problems.length
        ? `Some parcels could not be read: ${loaded.problems.join('; ')}`
        : null,
    });
    showLists();
    summarize(layout);
    void tidyScatter();
  };

  const sweepOrphans = async () => {
    if (orphansSwept) return;
    orphansSwept = true;
    const referenced = new Set((await ctx.scene.query<GltfValue>(GLTF)).map(e => e.value.src));
    const files = await ctx.files.list(CHUNK_DIR);
    const orphans = files.filter(path => isBakedPath(path) && !referenced.has(path));
    await ctx.files.removeUntracked(orphans);
  };

  /** A model's reach at scale 1 as its source was last read; 0 until then. */
  const reachOfModel = (model: ScatterModel) => {
    const source = scatterReach.get(model.src);
    return source ? copyReach(model, source) : 0;
  };

  /** Copies placed before new ones kept inside the scene are checked once per session. */
  let scatterTidied = false;

  /**
   * Remove scattered copies that reach past the scene's parcels (placed before the scatter
   * brush kept them inside), so the bake stays within the scene. One undo step, saying so.
   */
  const tidyScatter = async () => {
    if (scatterTidied || !field || scatterCopies.size === 0) return;
    scatterTidied = true;
    const models = settings.scatter;
    const reaches = await Promise.all(
      models.map(model =>
        scatterSource(model).then(
          source => copyReach(model, source),
          () => undefined,
        ),
      ),
    );
    const reachOf = (model: number) => reaches[model];
    // Only a scene with such copies queues a save: a check on a copy of the map changes nothing.
    if (!field || dropOutside(field, new Map(scatterCopies), reachOf).dropped === 0) return;
    await enqueue(async () => {
      if (!field || root === null || settings.scatter !== models) return;
      const { parcels, dropped } = dropOutside(field, scatterCopies, reachOf);
      if (dropped === 0) return;
      const files: Record<string, Uint8Array> = {};
      const ecs: EcsEdit[] = [];
      for (const parcel of parcels) {
        scatterDirty.set(parcelKey(parcel), parcel);
        await saveScatter(parcel, root, files, ecs);
      }
      await commit({ files, ecs });
      setState({
        hint: `Removed ${dropped} scattered ${dropped === 1 ? 'copy' : 'copies'} that reached outside the scene.`,
      });
      showLists();
    });
  };

  /** A scatter model's source, read once per session; a failure is shown on the model. */
  const scatterSource = (model: ScatterModel) => {
    let source = scatterSources.get(model.src);
    if (!source) {
      source = readScatterSource(model.src, path => ctx.files.read(path));
      scatterSources.set(model.src, source);
      source.then(
        read => {
          scatterProblems.delete(model.src);
          scatterReach.set(model.src, read);
        },
        e => scatterProblems.set(model.src, e instanceof Error ? e.message : String(e)),
      );
    }
    return source;
  };

  /** Add a file to a commit unless the scene already has these exact bytes under that name. */
  const addFile = (files: Record<string, Uint8Array>, path: string, bytes: Uint8Array) => {
    if (knownFiles.has(path)) return;
    files[path] = bytes;
    knownFiles.add(path);
    keptFiles.add(path);
  };

  /** Edits that bake one parcel's scattered copies, a file and an entity per model. */
  const saveScatter = async (
    parcel: Coords,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    if (!field) return;
    const key = parcelKey(parcel);
    const copies: ScatterCopy[] = scatterCopies.get(key) ?? [];
    if (scatterDirty.has(key)) {
      files[scatterPath(parcel)] = encodeScatter(copies);
      scatterDirty.delete(key);
    }
    const origin = chunkOrigin(field, parcel);
    for (const [index, model] of settings.scatter.entries()) {
      const entityKey = scatterKey(parcel, model.id);
      const existing = scatterEntities.get(entityKey);
      let baked = null;
      if (copies.some(c => c.model === index)) {
        try {
          baked = await bakeScatter(
            field,
            parcel,
            index,
            model,
            await scatterSource(model),
            copies,
          );
        } catch {
          continue; // the panel shows the model's problem; its copies stay as they are
        }
      }
      if (!baked) {
        if (existing) {
          ecs.push({ op: 'removeEntity', entity: existing.entity });
          scatterEntities.delete(entityKey);
        }
        continue;
      }
      for (const [path, bytes] of Object.entries(baked.files)) addFile(files, path, bytes);
      if (baked.path === existing?.src) continue;
      addFile(files, baked.path, baked.bytes);
      if (existing) {
        ecs.push({
          op: 'put',
          entity: existing.entity,
          component: GLTF,
          value: looksOnly(baked.path),
        });
        existing.src = baked.path;
      } else {
        const ref = `scatter:${entityKey}`;
        ecs.push({
          op: 'createEntity',
          ref,
          name: `${model.name} ${parcel.x},${parcel.y}`,
          parent,
          components: {
            [TRANSFORM]: atOrigin(origin.x, 0, origin.z),
            [GLTF]: looksOnly(baked.path),
            [LOCK]: { value: true },
          },
        });
        // The entity id is known once the commit lands; the next load reads it.
        scatterEntities.set(entityKey, { entity: -1 as Entity, src: baked.path });
      }
    }
  };

  /** Edits that bake water bodies again over the ground as it is now. */
  const saveWater = async (
    bodies: WaterBody[],
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    if (!field || bodies.length === 0) return;
    if (!knownFiles.has(WATER_NORMAL_PATH)) {
      addFile(
        files,
        WATER_NORMAL_PATH,
        (await ctx.files.read(WATER_NORMAL_PATH)) ?? (await waterNormalBytes()),
      );
    }
    for (const body of bodies) {
      const existing = waterEntities.get(body.id);
      const baked = bakeWater(field, body);
      if (!baked) {
        if (existing) {
          ecs.push({ op: 'removeEntity', entity: existing.entity });
          waterEntities.delete(body.id);
        }
        continue;
      }
      if (baked.path === existing?.src) continue;
      addFile(files, baked.path, baked.bytes);
      const transform = atOrigin(baked.origin.x, baked.origin.y, baked.origin.z);
      if (existing) {
        ecs.push({ op: 'put', entity: existing.entity, component: TRANSFORM, value: transform });
        ecs.push({
          op: 'put',
          entity: existing.entity,
          component: GLTF,
          value: looksOnly(baked.path),
        });
        existing.src = baked.path;
      } else {
        ecs.push({
          op: 'createEntity',
          ref: `water:${body.id}`,
          name: `Water ${body.id}`,
          parent,
          components: {
            [TRANSFORM]: transform,
            [GLTF]: looksOnly(baked.path),
            [LOCK]: { value: true },
          },
        });
        waterEntities.set(body.id, { entity: -1 as Entity, src: baked.path });
      }
    }
  };

  /**
   * Files and edits that save the given parcels' current heights and paint, the copies
   * scattered on them, and the water (which may now hold more or less).
   */
  const saveParcels = async (
    parcels: Coords[],
    what: { ground?: boolean; water?: boolean } = {},
  ) => {
    const files: Record<string, Uint8Array> = takePendingTextures();
    const ecs: EcsEdit[] = [];
    if (!field || root === null) return { files, ecs };
    const ground = what.ground ?? true;
    if (ground) quantizeParcels(field, parcels);
    for (const parcel of parcels) {
      const chunk = chunks.get(parcelKey(parcel));
      if (!chunk) continue;
      if (ground) {
        const baked = bakeChunk(field, parcel, settings);
        files[sourcePath(parcel)] = encodeParcel(field, parcel);
        files[baked.path] = baked.bytes;
        keptFiles.add(baked.path);
        knownFiles.add(baked.path);
        chunkTriangles.set(parcelKey(parcel), baked.triangles);
        if (baked.path !== chunk.src) {
          ecs.push({
            op: 'put',
            entity: chunk.entity,
            component: GLTF,
            value: chunkValue(baked.path),
          });
          // Recorded before the commit lands, so the change it causes isn't taken for an outside edit.
          chunk.src = baked.path;
        }
      }
      await saveScatter(parcel, root, files, ecs);
    }
    if (what.water ?? ground) await saveWater(settings.water, root, files, ecs);
    return { files, ecs };
  };

  const handOver = (parcels: Coords[]) => {
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const previous = handovers.get(key);
      if (previous) clearTimeout(previous);
      handovers.set(
        key,
        setTimeout(() => {
          handovers.delete(key);
          if (strokeDirty.has(key)) return; // a new stroke is drawing it again
          removePreview(key);
          const entity = chunks.get(key)?.entity;
          if (entity !== undefined) ctx.surface?.setEntitiesHidden([entity], false);
          previewed.delete(key);
        }, PREVIEW_HANDOVER_MS),
      );
    }
  };

  const removePreview = (key: string) => ctx.surface?.setPreviewMesh(`terrain:${key}`, null);

  /** Draw parcels as their bake would: the ground, its triangles split by layer. */
  const drawPreview = (parcels: Iterable<Coords>) => {
    if (!field || !ctx.surface) return;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const geometry = chunkGeometry(field, parcel, settings);
      const origin = chunkOrigin(field, parcel);
      chunkTriangles.set(key, visibleTriangles(geometry));
      ctx.surface.setPreviewMesh(`terrain:${key}`, {
        ...geometry.ground,
        positions: inScene(geometry.ground, origin),
        color: [1, 1, 1, 1],
        shading: 'lit',
        parts: geometry.parts.map(part => ({
          indices: part.indices,
          texture: layerUrls[part.layer] || undefined,
        })),
      });
      setState({ triangles: totalTriangles() });
      if (!previewed.has(key)) {
        previewed.set(key, parcel);
        const entity = chunks.get(key)?.entity;
        if (entity !== undefined) ctx.surface.setEntitiesHidden([entity], true);
      }
    }
  };

  /** Bake as a save would (heights rounded to 1 cm), so a stroke's last preview is the saved file. */
  const bakePreview = (parcel: Coords) => {
    const exact = field!.heights.slice();
    quantizeParcels(field!, field!.layout.parcels);
    try {
      return bakeChunk(field!, parcel, settings);
    } finally {
      field!.heights.set(exact);
    }
  };

  const pumpModelPreview = async () => {
    while (modelDirty.size > 0 && field && ctx.surface?.setPreviewModel && !disposed) {
      const started = performance.now();
      const shown: Array<{ key: string; entity: Entity; path: string }> = [];
      // The bakes name textures the next save writes; the viewport needs them now.
      const files: Record<string, Uint8Array> = { ...pendingTextures };
      for (const [key, parcel] of modelDirty) {
        const chunk = chunks.get(key);
        if (!chunk) continue;
        const baked = bakePreview(parcel);
        chunkTriangles.set(key, baked.triangles);
        setState({ triangles: totalTriangles() });
        if (!keptFiles.has(baked.path)) {
          files[baked.path] = baked.bytes;
          previewFiles.add(baked.path);
        }
        shown.push({ key, entity: chunk.entity, path: baked.path });
      }
      modelDirty.clear();
      await ctx.files.writeUntracked(files);
      if (disposed) return;
      for (const { key, entity, path } of shown) {
        ctx.surface.setPreviewModel(entity, path);
        modelShown.set(key, entity);
      }
      const wait = MODEL_PREVIEW_INTERVAL_MS - (performance.now() - started);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    }
  };

  const queueModelPreview = (parcels: Iterable<Coords>) => {
    for (const parcel of parcels) modelDirty.set(parcelKey(parcel), parcel);
    modelPump ??= pumpModelPreview()
      .catch(e => setState({ error: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        modelPump = null;
      });
  };

  /** After a save: draw the saved models again and delete the preview files nothing uses. */
  const endModelPreview = async () => {
    modelDirty.clear();
    await modelPump;
    for (const entity of modelShown.values()) ctx.surface?.setPreviewModel?.(entity, null);
    modelShown.clear();
    const stale = [...previewFiles].filter(path => !keptFiles.has(path));
    previewFiles.clear();
    if (stale.length > 0) await ctx.files.removeUntracked(stale);
  };

  /** Commit, then learn the ids of entities the commit created. */
  const commit = async (edits: { files?: Record<string, Uint8Array>; ecs?: EcsEdit[] }) => {
    await ctx.commit(edits);
    if (edits.ecs?.some(e => e.op === 'createEntity')) {
      const baked = await readBaked();
      for (const [key, found] of baked.ground) {
        const chunk = chunks.get(key);
        if (chunk) chunk.entity = found.entity;
      }
      scatterEntities = baked.scatter;
      waterEntities = baked.water;
    }
  };

  /** The sculpt brush the modifier keys make of the chosen one: Ctrl smooths, Shift inverts. */
  const sculptKind = (): SculptKind => {
    if (modifiers.ctrl) return 'smooth';
    const kind = state.brush.kind;
    if (modifiers.shift && kind === 'raise') return 'lower';
    if (modifiers.shift && kind === 'lower') return 'raise';
    return kind;
  };

  const ring = (
    center: { x: number; z: number },
    radius: number,
    color: [number, number, number],
    height?: number,
  ): ToolOverlayShape => {
    const points = [];
    for (let i = 0; i <= CURSOR_SEGMENTS; i++) {
      const angle = (i / CURSOR_SEGMENTS) * Math.PI * 2;
      const x = center.x + Math.cos(angle) * radius;
      const z = center.z + Math.sin(angle) * radius;
      points.push({ x, y: (height ?? field!.sample(x, z)) + 0.05, z });
    }
    return { kind: 'polyline', points, color };
  };

  const line = (
    from: { x: number; y: number; z: number },
    to: { x: number; y: number; z: number },
    color: [number, number, number],
  ): ToolOverlayShape => ({
    kind: 'polyline',
    points: [
      { x: from.x, y: from.y + 0.05, z: from.z },
      { x: to.x, y: to.y + 0.05, z: to.z },
    ],
    color,
  });

  /** Every vertex's spill height, for the field as it was when worked out. */
  let spillCache: { field: TerrainField; hash: number; map: Float32Array } | null = null;
  /** The last hovered pool, reused while the pointer stays inside it. */
  let shore: { level: number; region: Uint8Array; lines: { x: number; z: number }[][] } | null =
    null;

  /** What water put at `point` would fill: its level, area and shoreline; null where it runs off. */
  const waterAt = (point: { x: number; z: number }) => {
    if (!field) return null;
    const hash = heightsHash(field.heights);
    if (!spillCache || spillCache.field !== field || spillCache.hash !== hash) {
      spillCache = { field, hash, map: spillMap(field) };
      shore = null;
    }
    const index = vertexAt(field, point.x, point.z);
    if (index < 0) return null;
    const level = levelFromSpill(field, spillCache.map, index);
    if (level === null) return null;
    if (shore && shore.region[index] === 1 && Math.abs(shore.level - level) < 1e-4) return shore;
    const region = floodRegion(field, { x: point.x, z: point.z, level });
    shore = { level, region, lines: waterOutline(field, region, level) };
    return shore;
  };

  const drawCursor = () => {
    if (!ctx.surface) return;
    const showHover = (waterHover: TerrainState['waterHover']) => {
      if (state.waterHover !== waterHover) setState({ waterHover });
    };
    if (!field || !hit || state.status !== 'ready' || state.mode === 'generate') {
      ctx.surface.setOverlay('terrain:cursor', null);
      showHover(null);
      return;
    }
    if (state.mode !== 'water') showHover(null);
    const { radius, falloff } = state.brush;
    const shapes: ToolOverlayShape[] = [];
    switch (state.mode) {
      case 'sculpt': {
        const kind = sculptKind();
        if (kind === 'ramp') {
          const start = state.rampStart;
          if (!start) {
            shapes.push(ring(hit, radius, CURSOR_COLOR), ring(hit, 0.25, TARGET_COLOR));
            break;
          }
          // The ramp's centre and side lines, from its start to the pointer.
          const dx = hit.x - start.x;
          const dz = hit.z - start.z;
          const length = Math.hypot(dx, dz) || 1;
          const side = { x: (-dz / length) * radius, z: (dx / length) * radius };
          shapes.push(line(start, hit, TARGET_COLOR));
          for (const sign of [-1, 1]) {
            shapes.push(
              line(
                { x: start.x + side.x * sign, y: start.y, z: start.z + side.z * sign },
                { x: hit.x + side.x * sign, y: hit.y, z: hit.z + side.z * sign },
                CURSOR_COLOR,
              ),
            );
          }
          shapes.push(ring(start, 0.25, TARGET_COLOR, start.y));
          break;
        }
        shapes.push(ring(hit, radius, CURSOR_COLOR));
        shapes.push(ring(hit, halfWeightRadius(falloff, radius), INNER_RING_COLOR));
        if (kind === 'flatten') {
          const target = state.flattenHeight ?? (stroking ? flattenTarget : hit.y) ?? hit.y;
          shapes.push(ring(hit, radius * 0.6, TARGET_COLOR, target));
          shapes.push(line(hit, { ...hit, y: target }, TARGET_COLOR));
        }
        break;
      }
      case 'paint':
        shapes.push(ring(hit, radius, CURSOR_COLOR));
        break;
      case 'scatter': {
        shapes.push(ring(hit, radius, modifiers.shift ? [1, 0.4, 0.3] : CURSOR_COLOR));
        const near = copiesNear(field, scatterCopies, hit, radius * 1.5).slice(0, MAX_COPY_MARKERS);
        for (const copy of near) {
          if (copy.model === state.brush.model) shapes.push(ring(copy, 0.15, COPY_COLOR));
        }
        break;
      }
      case 'water': {
        const water = waterAt(hit);
        if (water) {
          const y = water.level + OUTLINE_LIFT;
          for (const points of water.lines) {
            shapes.push({
              kind: 'polyline',
              points: points.map(p => ({ x: p.x, y, z: p.z })),
              color: TARGET_COLOR,
            });
          }
          shapes.push(ring(hit, 0.15, TARGET_COLOR));
        } else {
          shapes.push(ring(hit, 0.5, RUNOFF_COLOR), ring(hit, 0.15, RUNOFF_COLOR));
        }
        showHover(water ? Math.round(water.level * 100) / 100 : 'runs-off');
        break;
      }
    }
    ctx.surface.setOverlay('terrain:cursor', shapes);
  };

  const step = () => {
    if (!stroking || disposed) return;
    // The frame's own timestamp can precede the press, so time steps on one clock.
    const now = performance.now();
    const dt = Math.min(MAX_STEP_SECONDS, Math.max(0, now - lastFrame) / 1000);
    lastFrame = now;
    if (field && hit) {
      const { radius, strength, falloff, layer, model } = state.brush;
      let changed: Coords[] = [];
      if (strokeMode === 'paint') {
        changed = applyPaint(field, hit, radius, modifiers.shift ? 0 : layer);
      } else if (strokeMode === 'scatter') {
        const scattered = settings.scatter[model];
        changed = modifiers.shift
          ? eraseCopies(field, scatterCopies, hit, radius, model)
          : scattered
            ? scatterDab(
                field,
                scatterCopies,
                hit,
                radius,
                strength,
                model,
                scattered,
                random,
                reachOfModel(scattered),
              )
            : [];
        for (const parcel of changed) scatterDirty.set(parcelKey(parcel), parcel);
      } else {
        const brush: Brush = {
          kind: sculptKind() as Brush['kind'],
          radius,
          strength,
          falloff,
          target: flattenTarget,
        };
        changed = applyBrush(field, brush, hit, dt);
      }
      for (const parcel of changed) strokeDirty.set(parcelKey(parcel), parcel);
      if (strokeMode !== 'scatter') {
        if (modelPreview) queueModelPreview(changed);
        else drawPreview(changed);
      } else if (changed.length > 0) {
        setState({ scatter: scatterViews(), scatterTriangles: totalScatterTriangles() });
      }
      hit = { ...hit, y: field.sample(hit.x, hit.z) };
      drawCursor();
    }
    frame = requestAnimationFrame(step);
  };

  let flattenTarget: number | undefined;

  const endStroke = () => {
    if (!stroking) return;
    stroking = false;
    cancelAnimationFrame(frame);
    const parcels = [...strokeDirty.values()];
    strokeDirty.clear();
    if (parcels.length === 0) return;
    const scattering = strokeMode === 'scatter';
    void enqueue(async () => {
      const saved = await saveParcels(parcels, scattering ? { ground: false, water: false } : {});
      if (modelPreview) modelDirty.clear();
      await commit(saved);
      if (scattering) showLists();
      else if (modelPreview) await endModelPreview();
      else handOver(parcels);
    });
  };

  /** Alt+click: take the height under the pointer for Flatten, or its layer for Paint. */
  const pick = (point: { x: number; y: number; z: number }) => {
    if (!field) return;
    if (state.mode === 'paint') {
      setState({ brush: { ...state.brush, layer: field.paintAt(point.x, point.z) } });
    } else if (state.mode === 'sculpt') {
      setState({ flattenHeight: point.y, brush: { ...state.brush, kind: 'flatten' } });
    }
  };

  const rampClick = (point: { x: number; y: number; z: number }) => {
    if (!field) return;
    const start = state.rampStart;
    if (!start) {
      setState({ rampStart: point });
      return;
    }
    setState({ rampStart: null });
    const parcels = applyRamp(field, start, point, state.brush.radius * 2);
    if (parcels.length === 0) return;
    if (!modelPreview) drawPreview(parcels);
    void enqueue(async () => {
      await commit(await saveParcels(parcels));
      if (!modelPreview) handOver(parcels);
    });
  };

  const addWaterAt = (point: { x: number; z: number }) => {
    if (!field) return;
    const level = waterAt(point)?.level ?? null;
    if (level === null) {
      setState({
        hint: 'Water would run off the scene from here. Dig a hollow, or raise the ground around it, then click inside it.',
      });
      return;
    }
    setState({ hint: null });
    void enqueue(async () => {
      if (!field || root === null) return;
      const body: WaterBody = {
        id: freshId(
          'pond',
          settings.water.map(w => w.id),
        ),
        x: point.x,
        z: point.z,
        level: Math.round(level * 100) / 100,
        style: 'lake',
      };
      settings = { ...settings, water: [...settings.water, body] };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      const ecs: EcsEdit[] = [];
      await saveWater([body], root, files, ecs);
      await commit({ files, ecs });
      showLists();
    });
  };

  const onPointer = (event: ToolPointerEvent) => {
    if (!field || state.status !== 'ready') return;
    modifiers = event.modifiers;
    const point = raycastTerrain(field, event.ray);
    if (event.phase === 'leave') {
      hit = null;
      endStroke();
      drawCursor();
      return;
    }
    hit = point;
    drawCursor();
    if (state.mode === 'generate' || state.generating) return;
    if (event.phase === 'down' && event.button === 0 && point) {
      if (state.hint) setState({ hint: null });
      if (event.modifiers.alt) {
        pick(point);
        drawCursor();
        return;
      }
      if (state.mode === 'water') {
        addWaterAt(point);
        return;
      }
      if (state.mode === 'sculpt' && state.brush.kind === 'ramp') {
        rampClick(point);
        drawCursor();
        return;
      }
      if (state.mode === 'scatter' && !settings.scatter[state.brush.model]) {
        setState({ hint: 'Add a model to scatter first.' });
        return;
      }
      if (state.mode === 'scatter') void scatterSource(settings.scatter[state.brush.model]);
      stroking = true;
      strokeMode = state.mode;
      flattenTarget = state.flattenHeight ?? point.y;
      lastFrame = performance.now();
      frame = requestAnimationFrame(step);
    } else if (event.phase === 'up' && event.button === 0) {
      endStroke();
    }
  };

  const clampRadius = (r: number) =>
    Math.round(Math.min(MAX_BRUSH_RADIUS, Math.max(MIN_BRUSH_RADIUS, r)) * 10) / 10;
  const clampStrength = (v: number) =>
    Math.round(Math.min(1, Math.max(MIN_BRUSH_STRENGTH, v)) * 100) / 100;

  /** Keys over the viewport: `[` `]` size, Shift+`[` `]` strength, 1–9 pick, Esc cancels. */
  const onKey = (event: ToolKeyEvent) => {
    if (state.status !== 'ready') return false;
    const { brush } = state;
    const strengthKey = event.key === '{' || event.key === '}' || event.modifiers.shift;
    switch (event.key) {
      case '[':
      case ']':
      case '{':
      case '}': {
        const up = event.key === ']' || event.key === '}';
        const next = strengthKey
          ? { strength: clampStrength(brush.strength + (up ? STRENGTH_STEP : -STRENGTH_STEP)) }
          : { radius: clampRadius(up ? brush.radius * RADIUS_STEP : brush.radius / RADIUS_STEP) };
        setState({ brush: { ...brush, ...next } });
        drawCursor();
        return true;
      }
      case 'Escape':
        if (state.rampStart) {
          setState({ rampStart: null });
          drawCursor();
          return true;
        }
        if (state.generating) {
          void session.perform({ type: 'cancelGenerate' });
          return true;
        }
        return false;
    }
    const digit = Number(event.key);
    if (!Number.isInteger(digit) || digit < 1 || event.modifiers.ctrl || event.modifiers.alt) {
      return false;
    }
    if (state.mode === 'sculpt' && digit <= SCULPT_KINDS.length) {
      setState({ brush: { ...brush, kind: SCULPT_KINDS[digit - 1] }, rampStart: null });
    } else if (state.mode === 'paint' && digit <= settings.layers.length) {
      setState({ brush: { ...brush, layer: digit - 1 } });
    } else if (state.mode === 'scatter' && digit <= settings.scatter.length) {
      setState({ brush: { ...brush, model: digit - 1 } });
    } else {
      return false;
    }
    drawCursor();
    return true;
  };

  const unsubscribePointer = ctx.surface?.onPointer(onPointer);
  const unsubscribeKeys = ctx.surface?.onKey?.(onKey);
  ctx.surface?.capturePointer(true);

  const unsubscribeScene = ctx.scene.onChange([GLTF], () => {
    if (stroking || disposed) return;
    void (async () => {
      const current = bakedSignature(await readBaked());
      const unchanged =
        current ===
        bakedSignature({ ground: chunks, scatter: scatterEntities, water: waterEntities });
      if (!unchanged) await enqueue(loadOrFail); // undo, redo, or an edit from elsewhere
    })();
  });

  const actions = {
    async create(replaceGround: boolean, preset?: Preset) {
      const layout = await ctx.scene.layout();
      field = new TerrainField(layout, settings.edges, settings.cellSize);
      const water: WaterBody[] = [];
      if (preset && preset !== 'flat') {
        const made = generate(field, { kind: 'preset', preset, seed: Math.floor(random() * 1e6) });
        setHeights(field, made.heights);
        if (made.paint) field.paint.set(made.paint);
        clampPaint(field, settings.layers.length);
        quantizeParcels(field, layout.parcels);
        const middle = {
          x: (field.xOf(0) + field.xOf(field.columns - 1)) / 2,
          z: (field.zOf(0) + field.zOf(field.rows - 1)) / 2,
        };
        const level = preset === 'valley' ? spillLevel(field, middle.x, middle.z) : null;
        if (level !== null) {
          water.push({
            id: 'pond',
            ...middle,
            level: Math.round(level * 100) / 100,
            style: 'lake',
          });
        }
      }
      settings = { ...settings, water, scatter: settings.scatter };
      const ecs: EcsEdit[] = [];
      if (replaceGround) {
        for (const { entity } of await ctx.scene.query(GROUND))
          ecs.push({ op: 'removeEntity', entity });
      }
      ecs.push({
        op: 'createEntity',
        ref: 'root',
        name: 'Terrain',
        components: { [LOCK]: { value: true } },
      });
      const files: Record<string, Uint8Array> = {
        [SETTINGS_PATH]: encodeSettings(settings),
        ...takePendingTextures(),
      };
      for (const parcel of layout.parcels) {
        const baked = bakeChunk(field, parcel, settings);
        const origin = chunkOrigin(field, parcel);
        files[sourcePath(parcel)] = encodeParcel(field, parcel);
        files[baked.path] = baked.bytes;
        ecs.push({
          op: 'createEntity',
          ref: `chunk:${parcelKey(parcel)}`,
          name: `Terrain ${parcel.x},${parcel.y}`,
          parent: { ref: 'root' },
          components: {
            [TRANSFORM]: {
              position: { x: origin.x, y: 0, z: origin.z },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
            },
            [GLTF]: chunkValue(baked.path),
            [LOCK]: { value: true },
          },
        });
      }
      await saveWater(water, { ref: 'root' }, files, ecs);
      await commit({ files, ecs });
      await load();
    },
    async remove() {
      if (root === null) return;
      await commit({ ecs: [{ op: 'removeEntity', entity: root }] });
      await load();
    },
    async sync() {
      if (!field || root === null) return;
      const layout = await ctx.scene.layout();
      const loaded = await loadField(layout);
      // Heights of parcels still in the scene come from memory, newer than their files.
      for (const parcel of layout.parcels) {
        if (!field.isOwned(parcel)) continue;
        const from = field.parcelOrigin(parcel);
        const to = loaded.field.parcelOrigin(parcel);
        for (let j = 0; j < field.verticesPerParcel; j++) {
          for (let i = 0; i < field.verticesPerParcel; i++) {
            loaded.field.heights[loaded.field.index(to.col + i, to.row + j)] = field.heightAt(
              from.col + i,
              from.row + j,
            );
          }
        }
      }
      const next = loaded.field;
      quantizeParcels(next, layout.parcels);
      const ecs: EcsEdit[] = [];
      const files: Record<string, Uint8Array> = takePendingTextures();
      const wanted = new Set(layout.parcels.map(parcelKey));
      for (const [key, chunk] of chunks) {
        if (!wanted.has(key)) ecs.push({ op: 'removeEntity', entity: chunk.entity });
      }
      for (const [key, scattered] of scatterEntities) {
        if (!wanted.has(key.split('|')[0]))
          ecs.push({ op: 'removeEntity', entity: scattered.entity });
      }
      for (const parcel of layout.parcels) {
        const key = parcelKey(parcel);
        const baked = bakeChunk(next, parcel, settings);
        files[sourcePath(parcel)] = encodeParcel(next, parcel);
        files[baked.path] = baked.bytes;
        const existing = chunks.get(key);
        if (existing) {
          ecs.push({
            op: 'put',
            entity: existing.entity,
            component: GLTF,
            value: chunkValue(baked.path),
          });
        } else {
          const origin = chunkOrigin(next, parcel);
          ecs.push({
            op: 'createEntity',
            ref: `chunk:${key}`,
            name: `Terrain ${parcel.x},${parcel.y}`,
            parent: root,
            components: {
              [TRANSFORM]: {
                position: { x: origin.x, y: 0, z: origin.z },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 1, y: 1, z: 1 },
              },
              [GLTF]: chunkValue(baked.path),
              [LOCK]: { value: true },
            },
          });
        }
      }
      await commit({ files, ecs });
      await load();
    },
    async setEdges(edges: EdgeSettings) {
      settings = { ...settings, edges };
      field?.setEdges(edges);
      setState({ edges });
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
    },
    async listImages() {
      const paths = await ctx.files.list('assets');
      setState({ sceneImages: paths.filter(p => IMAGE_FILE.test(p)).sort() });
    },
    async setLayerTexture(index: number, image: LayerImage) {
      const layer = settings.layers[index];
      if (!field || !layer) return;
      const name = 'path' in image ? image.path.split('/').pop()! : image.name;
      const bytes = 'path' in image ? await ctx.files.read(image.path) : image.bytes;
      if (!bytes) throw new Error(`${name} could not be read.`);
      const problem = textureProblem(name, bytes);
      if (problem) throw new Error(problem);
      // A texture already in the layer folder is used as it is; any other image is copied in.
      const inPlace = 'path' in image && isLayerTexturePath(image.path);
      const texture = inPlace
        ? image.path
        : layerTexturePath(layer.id, bytes, readImageInfo(bytes)!);
      if (texture === layer.texture) return;
      settings = {
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? { ...l, texture } : l)),
      };
      if (!inPlace) pendingTextures[texture] = bytes;
      await loadLayers();
      const saved = await saveParcels(parcelsUsingLayer(field, index));
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
    },
    async renameLayer(index: number, name: string) {
      const clean = cleanLayerName(name);
      const layer = settings.layers[index];
      if (!layer || clean === null || clean === layer.name) return;
      settings = {
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? { ...l, name: clean } : l)),
      };
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
      await loadLayers();
    },
    async addLayer() {
      if (!canAddLayer(settings.layers)) return;
      // A starter texture no layer shows yet, for the creator to replace.
      const starter =
        STARTER_LAYERS.find(s => !settings.layers.some(l => l.texture === s.texture)) ??
        STARTER_LAYERS[0];
      const added: PaintLayer = {
        id: newLayerId(settings.layers),
        name: `Layer ${settings.layers.length + 1}`,
        texture: starter.texture,
        edge: DEFAULT_LAYER_EDGE,
      };
      settings = { ...settings, layers: [...settings.layers, added] };
      await loadLayers();
      await commit({
        files: { ...takePendingTextures(), [SETTINGS_PATH]: encodeSettings(settings) },
      });
      setState({ brush: { ...state.brush, layer: settings.layers.length - 1 } });
    },
    async removeLayer(index: number) {
      if (!field || !settings.layers[index] || !canRemoveLayer(settings.layers)) return;
      settings = { ...settings, layers: settings.layers.filter((_, i) => i !== index) };
      const saved = await saveParcels(removePaintLayer(field, index));
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
      const layer = state.brush.layer;
      await loadLayers();
      setState({
        brush: {
          ...state.brush,
          layer: layer > index ? layer - 1 : Math.min(layer, settings.layers.length - 1),
        },
      });
    },
    async setLayerEdge(index: number, edge: number) {
      const layer = settings.layers[index];
      if (!field || !layer) return;
      const clean = Math.round(Math.min(MAX_LAYER_EDGE, Math.max(0, edge)) * 100) / 100;
      if (clean === layer.edge) return;
      settings = {
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? { ...l, edge: clean } : l)),
      };
      setState({
        layers: state.layers.map((l, i) => (i === index ? { ...l, edge: clean } : l)),
      });
      // The border reaches the neighbours of the layer's cells, so any parcel may change.
      const saved = await saveParcels(field.layout.parcels);
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
    },
    async setMeshDetail(detail: MeshDetail) {
      if (detail === settings.meshDetail) return;
      settings = { ...settings, meshDetail: detail };
      setState({ meshDetail: detail });
      if (!field) {
        await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
        return;
      }
      const saved = await saveParcels(field.layout.parcels);
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
      summarize(await ctx.scene.layout());
    },
    async fill(height: number) {
      if (!field) return;
      const parcels = fillHeight(field, height).filter(p => chunks.has(parcelKey(p)));
      if (!modelPreview) drawPreview(parcels);
      await commit(await saveParcels(parcels));
      if (!modelPreview) handOver(parcels);
    },
    setMode(mode: TerrainMode) {
      if (mode === state.mode) return;
      endStroke();
      setState({ mode, rampStart: null, hint: null });
      drawCursor();
    },
    async previewGenerate(recipe: GenerateRecipe) {
      if (!field) return;
      generateBackup ??= { heights: field.heights.slice(), paint: field.paint.slice() };
      field.heights.set(generateBackup.heights);
      field.paint.set(generateBackup.paint);
      const made = generate(field, recipe);
      setHeights(field, made.heights);
      if (made.paint) {
        field.paint.set(made.paint);
        clampPaint(field, settings.layers.length);
      }
      hideForGenerate(true);
      setState({
        generating: true,
        generatePicture:
          recipe.kind === 'heightmap' ? heightPicture(field, recipe.low, recipe.high) : null,
      });
      const parcels = field.layout.parcels.filter(p => chunks.has(parcelKey(p)));
      if (modelPreview) queueModelPreview(parcels);
      else drawPreview(parcels);
    },
    async applyGenerate() {
      if (!field || !generateBackup) return;
      generateBackup = null;
      const parcels = field.layout.parcels.filter(p => chunks.has(parcelKey(p)));
      const saved = await saveParcels(parcels);
      if (modelPreview) modelDirty.clear();
      await commit(saved);
      hideForGenerate(false);
      setState({ generating: false, generatePicture: null });
      if (modelPreview) await endModelPreview();
      else handOver(parcels);
      showLists();
    },
    async cancelGenerate() {
      if (!field || !generateBackup) return;
      field.heights.set(generateBackup.heights);
      field.paint.set(generateBackup.paint);
      generateBackup = null;
      hideForGenerate(false);
      setState({ generating: false, generatePicture: null });
      if (modelPreview) await endModelPreview();
      else clearPreviews();
    },
    async raiseBase(amount: number, moveItems: boolean) {
      if (!field || root === null || amount === 0) return;
      const parcels = raiseAll(field, amount);
      settings = {
        ...settings,
        water: settings.water.map(w => ({
          ...w,
          level: Math.min(field!.maxHeight, Math.max(0, w.level + amount)),
        })),
      };
      const saved = await saveParcels(parcels);
      saved.files[SETTINGS_PATH] = encodeSettings(settings);
      if (moveItems) {
        type TransformValue = { position: { x: number; y: number; z: number }; parent?: number };
        for (const { entity, value } of await ctx.scene.query<TransformValue>(TRANSFORM)) {
          // Items standing in the scene itself; the terrain's own entities move with it.
          if (entity === root || (value.parent !== undefined && value.parent !== 0)) continue;
          saved.ecs.push({
            op: 'put',
            entity,
            component: TRANSFORM,
            value: { ...value, position: { ...value.position, y: value.position.y + amount } },
          });
        }
      }
      if (!modelPreview) drawPreview(parcels);
      await commit(saved);
      if (!modelPreview) handOver(parcels);
      showLists();
      summarize(await ctx.scene.layout());
    },
    async setCellSize(cellSize: CellSize) {
      if (cellSize === settings.cellSize) return;
      settings = { ...settings, cellSize };
      setState({ cellSize });
      if (!field) {
        await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
        return;
      }
      const next = new TerrainField(field.layout, settings.edges, cellSize);
      next.resampleFrom(field);
      field = next;
      chunkTriangles.clear();
      const saved = await saveParcels(field.layout.parcels);
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
      summarize(await ctx.scene.layout());
    },
    async setWater(id: string, level?: number, style?: WaterStyle) {
      if (!field || root === null) return;
      const body = settings.water.find(w => w.id === id);
      if (!body) return;
      const next: WaterBody = {
        ...body,
        level:
          level === undefined
            ? body.level
            : Math.round(Math.min(field.maxHeight, Math.max(0, level)) * 100) / 100,
        style: style ?? body.style,
      };
      if (next.level === body.level && next.style === body.style) return;
      settings = { ...settings, water: settings.water.map(w => (w.id === id ? next : w)) };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      const ecs: EcsEdit[] = [];
      await saveWater([next], root, files, ecs);
      await commit({ files, ecs });
      showLists();
    },
    async removeWater(id: string) {
      if (!settings.water.some(w => w.id === id)) return;
      settings = { ...settings, water: settings.water.filter(w => w.id !== id) };
      const ecs: EcsEdit[] = [];
      const existing = waterEntities.get(id);
      if (existing) {
        ecs.push({ op: 'removeEntity', entity: existing.entity });
        waterEntities.delete(id);
      }
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) }, ecs });
      showLists();
    },
    async listModels() {
      const paths = await ctx.files.list('assets');
      setState({
        sceneModels: paths
          .filter(p => MODEL_FILE.test(p) && !p.startsWith(`${TERRAIN_DIR}/`))
          .sort(),
      });
      if (ctx.catalog) {
        try {
          setState({ catalogModels: await ctx.catalog.models('nature') });
        } catch {
          setState({ catalogModels: [] });
        }
      }
    },
    async addScatterModel(source: { src: string } | { catalogId: string }) {
      if (settings.scatter.length >= MAX_SCATTER_MODELS) {
        throw new Error(`A terrain scatters at most ${MAX_SCATTER_MODELS} models`);
      }
      let src: string;
      let name: string;
      if ('catalogId' in source) {
        if (!ctx.catalog) throw new Error('The asset catalog is not available here');
        src = await ctx.catalog.importModel(source.catalogId);
        name =
          state.catalogModels?.find(m => m.id === source.catalogId)?.name ?? src.split('/').pop()!;
      } else {
        src = source.src;
        name = src.split('/').pop()!.replace(MODEL_FILE, '');
      }
      const existing = settings.scatter.findIndex(m => m.src === src);
      if (existing >= 0) {
        setState({ brush: { ...state.brush, model: existing } });
        return;
      }
      scatterSources.delete(src);
      const read = await scatterSource({ src } as ScatterModel);
      const model: ScatterModel = {
        id: freshId(
          name,
          settings.scatter.map(m => m.id),
        ),
        name,
        src,
        triangles: read.triangles,
        density: 2,
        scaleMin: 0.85,
        scaleMax: 1.15,
        turn: true,
        lean: false,
      };
      settings = { ...settings, scatter: [...settings.scatter, model] };
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
      setState({ brush: { ...state.brush, model: settings.scatter.length - 1 } });
      showLists();
    },
    async setScatterModel(
      index: number,
      patch: Partial<Pick<ScatterModel, 'density' | 'scaleMin' | 'scaleMax' | 'turn' | 'lean'>>,
    ) {
      const model = settings.scatter[index];
      if (!model) return;
      const next = { ...model, ...patch };
      next.scaleMax = Math.max(next.scaleMin, next.scaleMax);
      settings = { ...settings, scatter: settings.scatter.map((m, i) => (i === index ? next : m)) };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      const ecs: EcsEdit[] = [];
      // Leaning changes how the placed copies stand; density and scale only the next ones.
      if (patch.lean !== undefined && patch.lean !== model.lean && field && root !== null) {
        for (const parcel of field.layout.parcels) {
          if (scatterCopies.get(parcelKey(parcel))?.some(c => c.model === index)) {
            await saveScatter(parcel, root, files, ecs);
          }
        }
      }
      await commit({ files, ecs });
      showLists();
    },
    async removeScatterModel(index: number) {
      const model = settings.scatter[index];
      if (!model || !field) return;
      const ecs: EcsEdit[] = [];
      for (const [key, scattered] of scatterEntities) {
        if (key.endsWith(`|${model.id}`)) {
          ecs.push({ op: 'removeEntity', entity: scattered.entity });
          scatterEntities.delete(key);
        }
      }
      const files: Record<string, Uint8Array> = {};
      for (const parcel of dropModel(scatterCopies, index)) {
        files[scatterPath(parcel)] = encodeScatter(scatterCopies.get(parcelKey(parcel)) ?? []);
      }
      settings = { ...settings, scatter: settings.scatter.filter((_, i) => i !== index) };
      files[SETTINGS_PATH] = encodeSettings(settings);
      await commit({ files, ecs });
      showLists();
    },
  };

  /**
   * A layer edit changes the settings and paint in memory before it saves them; if it
   * fails, read them back from the scene and keep the error for the panel.
   */
  const layerEdit = (edit: () => Promise<void>) => async () => {
    try {
      await edit();
    } catch (e) {
      await loadOrFail();
      throw e;
    }
  };

  const session: ToolSession<TerrainState, TerrainAction> = {
    getState: () => state,
    onStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async perform(action) {
      switch (action.type) {
        case 'setBrush':
          setState({
            brush: { ...state.brush, ...action.brush },
            rampStart: action.brush.kind ? null : state.rampStart,
          });
          drawCursor();
          return;
        case 'create':
          return enqueue(() => actions.create(action.replaceGround, action.preset));
        case 'setMode':
          return actions.setMode(action.mode);
        case 'setFlattenHeight':
          setState({ flattenHeight: action.height });
          drawCursor();
          return;
        case 'cancel':
          setState({ rampStart: null, hint: null });
          drawCursor();
          return actions.cancelGenerate();
        case 'previewGenerate':
          return enqueue(() => actions.previewGenerate(action.recipe));
        case 'applyGenerate':
          return enqueue(layerEdit(actions.applyGenerate));
        case 'cancelGenerate':
          return enqueue(actions.cancelGenerate);
        case 'raiseBase':
          return enqueue(layerEdit(() => actions.raiseBase(action.amount, action.moveItems)));
        case 'setCellSize':
          return enqueue(layerEdit(() => actions.setCellSize(action.cellSize)));
        case 'setWater':
          return enqueue(layerEdit(() => actions.setWater(action.id, action.level, action.style)));
        case 'removeWater':
          return enqueue(layerEdit(() => actions.removeWater(action.id)));
        case 'listModels':
          return enqueue(actions.listModels);
        case 'addScatterModel':
          return enqueue(layerEdit(() => actions.addScatterModel(action.source)));
        case 'setScatterModel':
          return enqueue(layerEdit(() => actions.setScatterModel(action.index, action.patch)));
        case 'removeScatterModel':
          return enqueue(layerEdit(() => actions.removeScatterModel(action.index)));
        case 'remove':
          return enqueue(actions.remove);
        case 'sync':
          return enqueue(actions.sync);
        case 'setEdges':
          return enqueue(() => actions.setEdges(action.edges));
        case 'fill':
          return enqueue(() => actions.fill(action.height));
        case 'reload':
          setState({ status: 'loading', error: null });
          return enqueue(loadOrFail);
        case 'listImages':
          return enqueue(actions.listImages);
        case 'setLayerTexture':
          return enqueue(layerEdit(() => actions.setLayerTexture(action.index, action.image)));
        case 'renameLayer':
          return enqueue(layerEdit(() => actions.renameLayer(action.index, action.name)));
        case 'setLayerEdge':
          return enqueue(layerEdit(() => actions.setLayerEdge(action.index, action.edge)));
        case 'setMeshDetail':
          return enqueue(layerEdit(() => actions.setMeshDetail(action.detail)));
        case 'addLayer':
          return enqueue(layerEdit(actions.addLayer));
        case 'removeLayer':
          return enqueue(layerEdit(() => actions.removeLayer(action.index)));
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stroking = false;
      cancelAnimationFrame(frame);
      unsubscribePointer?.();
      unsubscribeKeys?.();
      unsubscribeScene();
      ctx.surface?.capturePointer(false);
      ctx.surface?.setOverlay('terrain:cursor', null);
      clearPreviews();
      hideForGenerate(false);
      for (const entity of modelShown.values()) ctx.surface?.setPreviewModel?.(entity, null);
      modelShown.clear();
      for (const url of blobUrls.splice(0)) URL.revokeObjectURL(url);
      listeners.clear();
    },
  };

  await enqueue(loadOrFail);
  void enqueue(sweepOrphans);
  return session;
}
