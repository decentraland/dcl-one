import type { Entity } from '@dcl/ecs';

import type {
  ToolKeyEvent,
  ToolOverlayShape,
  ToolPointerEvent,
  ToolTransform,
} from '../../renderer/types';
import type { EcsEdit, ToolCatalogModel, ToolContext, ToolSession } from '../types';
import type { CellSize, Coords, EdgeSettings } from './field';
import { CELL_HOLE, CELL_LOCK, MAX_PAINT_LAYERS, TerrainField, parcelKey } from './field';
import type { Brush, FalloffKind, RampEnd } from './brush';
import {
  applyBrush,
  applyCellFlag,
  applyHoles,
  applyGrass,
  applyPaint,
  applyRamp,
  applyTint,
  fillHeight,
  halfWeightRadius,
  raiseAll,
  setHeights,
} from './brush';
import { raycastTerrain } from './ray';
import { perfMeasure, perfNow } from './perf';
import { VISIBLE_LIFT, chunkOrigin } from './mesh';
import type { ChunkMesh } from './mesh';
import { bakeChunk, bakeField, chunkPreviewMesh } from './bake';
import type { EngineBake, EngineReply, EngineRequest, PreviewChunk } from './engine';
import { fieldData, parcelPatch } from './engine';
import { startTerrainEngine } from './engine-client';
import type {
  ColorVariation,
  GrassSettings,
  LayerCover,
  LayerRule,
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
  MAX_COVER_DEPTH,
  MAX_DEPTH_RANGE,
  MAX_GRASS_BUDGET,
  MAX_HOLE_WALL,
  MAX_LAYER_EDGE,
  MAX_RULE_HEIGHT,
  MAX_SCATTER_TILT,
  SOURCE_DIR,
  TERRAIN_DIR,
  decodeScatter,
  encodeScatter,
  grassOfPath,
  scatterOfPath,
  scatterPath,
  waterOfPath,
} from './codec';
import type { BrushMask, StrokeMask } from './masks';
import { NO_MASK, lockOutline, strokeMask } from './masks';
import type { AnalysisView } from './analysis';
import { NO_ANALYSIS, analysisMesh, isAnalysisOn } from './analysis';
import type { StampMode } from './stamps';
import { MAX_STAMP_SIDE, STAMP_PRESETS, applyStamp, isPresetStamp, presetStamp } from './stamps';
import { EffectiveField, effectiveLayerAt, slopeAt } from './effective';
import type { BakedGrass } from './grass';
import { GRASS_CARD_PATH, bakeGrass, grassCardBytes } from './grass';
import { exportHeightmap } from './png-write';
import { readHeightmap } from './heightmap';
import type { GreyImage } from './generate';
import type { GlbNode } from './glb';
import type { GenerateRecipe, HeightPicture, Preset } from './generate';
import { generate, heightPicture, paintFromImage } from './generate';
import {
  DEFAULT_DEPTH_RANGE,
  WATER_DEPTH_COLOURS,
  WATER_NORMAL_PATH,
  bakeWater,
  fitsWater,
  floodRegion,
  levelFromSpill,
  lowestPoint,
  spillLevel,
  spillMap,
  vertexAt,
  noWater,
  waterNormalBytes,
  waterOutline,
  waterProbe,
  wetParcels,
} from './water';
import type { WaterProbe } from './water';
import type { ScatterCopies, ScatterPick, ScatterSource } from './scatter';
import {
  bakeScatter,
  copiesNear,
  copyReach,
  dropOutside,
  dropModel,
  eraseCopies,
  placeScatter,
  placementInScene,
  randomSource,
  readScatterSource,
  fitsInScene,
  scatterDab,
  scatterTarget,
} from './scatter';
import { BUILTIN_TEXTURES, COVER_PRESETS, STARTER_LAYERS, starterTextureBytes } from './layers';
import { BIOMES, biomeById } from './biomes';
import type { BiomeId } from './biomes';
import { fitTexture, readImageInfo, textureProblem } from './image';
import type { SpawnPointValue } from './spawn';
import { liftBuriedSpawnPoints } from './spawn';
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
/** The scene's metadata, whose spawn points a save lifts out of the ground. */
export const SCENE = 'inspector::SceneMetadata';
/**
 * Components of the moving-ripple entities an earlier build of the tool put under water
 * bodies. Hosts on an older SDK saved their mesh empty, drawing a box, so a load removes them.
 */
export const MESH_RENDERER = 'core::MeshRenderer';
export const MATERIAL = 'core::Material';
export const TWEEN = 'core::Tween';

/** Guidelines' triangle budget per parcel, which the metrics panel also warns on. */
const TRIANGLES_PER_PARCEL_BUDGET = 10_000;
/** How long a stroke's preview stays after saving, while the viewport loads the new models. */
const PREVIEW_HANDOVER_MS = 700;
/** Shortest time between two updates of the panel's counts while a stroke runs. */
const COUNTS_INTERVAL_MS = 250;
/** Seconds a held scatter brush takes to fill its circle to the models' density. */
const SCATTER_FILL_SECONDS = 0.5;
/** Most brush applications one frame spreads along the pointer's path. */
const MAX_SUBSTEPS = 8;
/** Longest brush step: a stall (a tab switch) must not dump seconds of brush at once. */
const MAX_STEP_SECONDS = 0.25;
const CURSOR_SEGMENTS = 48;
/** Shortest time between two model previews of a stroke, in a viewport that loads files. */
const MODEL_PREVIEW_INTERVAL_MS = 150;

const textOf = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : '');
const newRevision = () => Math.random().toString(36).slice(2, 10);
const CURSOR_COLOR: [number, number, number] = [1, 0.85, 0.3];

type GltfValue = {
  src: string;
  visibleMeshesCollisionMask?: number;
  invisibleMeshesCollisionMask?: number;
};

/** What the panel's tabs switch between; each gives the pointer its own job. */
export type TerrainMode = 'sculpt' | 'paint' | 'scatter' | 'biome' | 'water' | 'generate';

export type SculptKind = 'raise' | 'lower' | 'smooth' | 'flatten' | 'ramp' | 'stamp' | 'holes';
export const SCULPT_KINDS: SculptKind[] = [
  'raise',
  'lower',
  'smooth',
  'flatten',
  'ramp',
  'stamp',
  'holes',
];

/** What the Paint tab's brush lays down. */
export type PaintMode = 'texture' | 'tint';
/** What the Scatter tab's brush places. */
export type ScatterMode = 'models' | 'grass';
/** A brush stroke kept to a line through where it started. */
export type AxisLock = 'free' | 'x' | 'z';
/** The tabs that keep masks of their own. */
/** The settings a scatter model starts with. */
export const NEW_SCATTER_MODEL = {
  density: 2,
  scaleMin: 0.85,
  scaleMax: 1.15,
  turnMax: 360,
  tiltMax: 0,
  weight: 1,
  lean: false,
  water: 'dry',
} as const satisfies Partial<ScatterModel>;

export type MaskTab = 'sculpt' | 'paint' | 'scatter';
/** The paint brush's layer that hands cells back to the layers' rules. */
export const AUTO_LAYER = -1;
/** Most metres a stamp's white raises the ground. */
export const MAX_STAMP_HEIGHT = 20;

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
  /** The layer the paint brush lays down, an index into `layers`; `AUTO_LAYER` for the rules. */
  layer: number;
  /** The model the scatter brush places, an index into `scatter`. */
  model: number;
  paintMode: PaintMode;
  scatterMode: ScatterMode;
  /** Models the scatter brush places together, by weight; empty places only `model`. */
  mix: number[];
  /** The scatter brush removes copies instead of placing them (as Shift does). */
  erase: boolean;
  /** The colour the tint brush lays down, sRGB bytes. */
  tint: [number, number, number];
  /** Holes the brush cuts get a dark floor; without one, a cave placed below shows through. */
  holeFloor: boolean;
  /** The stamp pressed: a built-in shape's id or a creator's stamp's. */
  stamp: string;
  stampMode: StampMode;
  /** Metres a stamp's white raises (or lowers) the ground. */
  stampHeight: number;
  /** Degrees, anticlockwise seen from above. */
  stampRotation: number;
  /** Degrees each press may turn at random either way. */
  rotationJitter: number;
  /** Fraction each press may grow or shrink at random. */
  sizeJitter: number;
  axis: AxisLock;
  /** The brush paints the locked area (Shift unlocks) instead of its tab's work. */
  lockPaint: boolean;
  /** The look of the water a Water click adds. */
  waterStyle: WaterStyle;
  /** What the biome brush paints. */
  biome: BiomeId;
};

/** A paint layer as the panel shows it. */
export type TerrainLayerView = {
  id: string;
  name: string;
  url: string;
  /** The texture's path in the scene, for telling which built-in texture a layer shows. */
  texture: string;
  /** How far the layer's border wanders into its neighbours, in metres. */
  edge: number;
  rule?: LayerRule;
  color?: [number, number, number];
  roughness?: number;
  cover?: LayerCover;
};

/** A stamp the Stamp tool offers. */
export type TerrainStampView = { id: string; name: string; custom: boolean };

/** What a layer's settings change; null removes the setting. */
export type LayerPatch = {
  rule?: LayerRule | null;
  color?: [number, number, number] | null;
  roughness?: number | null;
  cover?: LayerCover | null;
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
  /** Triangles of every parcel's grass. */
  grassTriangles: number;
  /** Textures and materials the terrain's baked files use, and what the scene may hold. */
  textures: number;
  textureBudget: number;
  materials: number;
  materialBudget: number;
  /** The highest ground, metres. */
  highest: number;
  masks: Record<MaskTab, BrushMask>;
  analysis: AnalysisView;
  showReadout: boolean;
  /** What is under the pointer, while the readout is on. */
  readout: { height: number; slope: number; layer: string } | null;
  variation: ColorVariation;
  cliffProjection: boolean;
  breakUpRepeats: boolean;
  holeWall: number;
  grass: GrassSettings;
  stamps: TerrainStampView[];
  /** B held over the viewport: moving the pointer sets the brush's size, Shift+B its strength. */
  adjusting: 'size' | 'strength' | null;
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
  | { type: 'addLayer'; texture?: LayerTexture }
  | { type: 'removeLayer'; index: number }
  | { type: 'previewGenerate'; recipe: GenerateRecipe }
  | { type: 'applyGenerate' }
  | { type: 'cancelGenerate' }
  | { type: 'raiseBase'; amount: number; moveItems: boolean }
  | {
      type: 'setWater';
      id: string;
      level?: number;
      style?: WaterStyle;
      /** Colour by depth with these, or null for one colour. */
      depth?: {
        shallow: [number, number, number, number];
        deep: [number, number, number, number];
        range: number;
      } | null;
    }
  | { type: 'removeWater'; id: string }
  | { type: 'listModels' }
  | { type: 'prepareBiome'; biome: BiomeId }
  | { type: 'addScatterModel'; source: { src: string } | { catalogId: string } }
  | {
      type: 'setScatterModel';
      index: number;
      patch: Partial<Pick<ScatterModel, ScatterPatchKey>>;
    }
  | { type: 'removeScatterModel'; index: number }
  | { type: 'setMask'; tab: MaskTab; mask: Partial<BrushMask> }
  | { type: 'setView'; analysis?: Partial<AnalysisView>; showReadout?: boolean }
  | { type: 'setLayer'; index: number; patch: LayerPatch }
  | { type: 'addWetCopy'; index: number }
  | { type: 'addCoverLayer'; preset: string }
  | { type: 'setLayerCover'; index: number; preset: string | null }
  | {
      type: 'paintLayerFromImage';
      index: number;
      image: GreyImage;
      fit: 'stretch' | 'crop';
      threshold: number;
    }
  | {
      type: 'setLook';
      patch: Partial<
        Pick<TerrainSettings, 'variation' | 'cliffProjection' | 'breakUpRepeats' | 'holeWall'>
      >;
    }
  | { type: 'setGrass'; patch: Partial<GrassSettings> }
  | { type: 'addStamp'; name: string; bytes: Uint8Array }
  | { type: 'removeStamp'; id: string }
  | { type: 'exportHeightmap' };

/** Actions the panel sends on its own (loading lists, syncing), which leave a hint showing. */
const PASSIVE_ACTIONS = new Set<TerrainAction['type']>([
  'sync',
  'listModels',
  'listImages',
  'reload',
]);

type ScatterPatchKey =
  | 'density'
  | 'scaleMin'
  | 'scaleMax'
  | 'turnMax'
  | 'tiltMax'
  | 'weight'
  | 'lean'
  | 'water';

/** A new texture for a layer: one of the scene's images, or a file the creator picked. */
export type LayerImage = { path: string } | { name: string; bytes: Uint8Array };

/** What a new layer starts with: a texture the editor ships, or an image as for a layer. */
export type LayerTexture = { builtin: string } | LayerImage;

const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
const MODEL_FILE = /\.(glb|gltf)$/i;
const INNER_RING_COLOR: [number, number, number] = [1, 0.85, 0.3].map(c => c * 0.6) as [
  number,
  number,
  number,
];
const TARGET_COLOR: [number, number, number] = [0.35, 0.85, 1];
const COPY_COLOR: [number, number, number] = [0.45, 1, 0.45];
const LOCK_COLOR: [number, number, number] = [1, 0.25, 0.2];
/** Metres an axis guide reaches either way. */
const GUIDE_REACH = 40;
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
  const openedAt = perfNow();
  const listeners = new Set<(state: TerrainState) => void>();
  let state: TerrainState = {
    status: 'loading',
    saving: false,
    error: null,
    hint: null,
    mode: 'sculpt',
    brush: {
      kind: 'raise',
      radius: 4,
      strength: 0.5,
      falloff: 'smooth',
      layer: 1,
      model: 0,
      paintMode: 'texture',
      scatterMode: 'models',
      mix: [],
      erase: false,
      tint: [196, 150, 90],
      holeFloor: true,
      stamp: 'hill',
      stampMode: 'raise',
      stampHeight: 2,
      stampRotation: 0,
      rotationJitter: 0,
      sizeJitter: 0,
      axis: 'free',
      lockPaint: false,
      waterStyle: 'lake',
      biome: 'forest',
    },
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
    adjusting: null,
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
    grassTriangles: 0,
    textures: 0,
    textureBudget: 0,
    materials: 0,
    materialBudget: 0,
    highest: 0,
    masks: { sculpt: NO_MASK, paint: NO_MASK, scatter: NO_MASK },
    analysis: NO_ANALYSIS,
    showReadout: false,
    readout: null,
    variation: { strength: 0, size: 24 },
    cliffProjection: true,
    breakUpRepeats: true,
    holeWall: 1,
    grass: { layers: [], height: 0.45, budget: 1000, color: [1, 1, 1], avoidWater: true },
    stamps: [],
  };
  const setState = (patch: Partial<TerrainState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };

  let settings: TerrainSettings = decodeSettings(null);
  let field: TerrainField | null = null;
  let root: Entity | null = null;

  // The heavy work (preview geometry, bakes, counts) runs in the terrain engine, a worker
  // where the page can start one, on its own copy of the field. `touch` notes the parcels
  // the session changed; `ask` sends them before its request, so every request reads the
  // field as it was when sent.
  let engineField: TerrainField | null = null;
  let engineEdges: Float32Array | null = null;
  let engineSettings: TerrainSettings | null = null;
  const engine = startTerrainEngine(() => {
    engineField = null; // the page's own engine starts from the whole field
  });
  const enginePending = new Map<string, Coords>();
  /** The field as the bake reads it, kept up to date around each change. */
  let effective: EffectiveField | null = null;
  let effectiveLayers = '';
  let effectiveEdges: Float32Array | null = null;
  const effectivePending = new Map<string, Coords>();

  /** Counts changes to the field, so work read from it knows when it is stale. */
  let fieldVersion = 0;
  /**
   * Note parcels whose heights, paint, flags, tint or grass the session changed; `changed`
   * false only sends parcels already noted to the engine again.
   */
  const touch = (parcels: Iterable<Coords>, changed = true) => {
    if (changed) fieldVersion++;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      enginePending.set(key, parcel);
      effectivePending.set(key, parcel);
    }
  };
  /** Note a change across the whole field. */
  const touchAll = () => {
    fieldVersion++;
    engineField = null;
    effective = null;
  };

  const syncEngine = () => {
    if (!field) return;
    const quiet = (p: Promise<unknown>) => void p.catch(() => {});
    if (engineField !== field || engineEdges !== field.edgeWeights) {
      quiet(engine.request({ kind: 'reset', field: fieldData(field, settings.edges), settings }));
      engineField = field;
      engineEdges = field.edgeWeights;
      engineSettings = settings;
      enginePending.clear();
      return;
    }
    if (engineSettings !== settings) {
      quiet(engine.request({ kind: 'settings', settings }));
      engineSettings = settings;
    }
    if (enginePending.size > 0) {
      const live = field;
      const patches = [...enginePending.values()]
        .filter(p => live.isOwned(p))
        .map(p => parcelPatch(live, p));
      enginePending.clear();
      quiet(engine.request({ kind: 'patch', patches }));
    }
  };

  /** Ask the engine; once more, in the page, if its worker stopped meanwhile. */
  const ask = async <K extends EngineRequest['kind']>(
    request: Extract<EngineRequest, { kind: K }>,
  ): Promise<EngineReply[K]> => {
    syncEngine();
    try {
      return await engine.request(request);
    } catch (e) {
      if (engine.inWorker || disposed) throw e;
      syncEngine();
      return engine.request(request);
    }
  };

  /** The field as the bake reads it now (`bakeField`), without working out all of it again. */
  const bakedNow = (): TerrainField => {
    const source = field!;
    const layers = JSON.stringify(settings.layers);
    if (
      !effective ||
      effective.source !== source ||
      effectiveLayers !== layers ||
      effectiveEdges !== source.edgeWeights
    ) {
      effective = new EffectiveField(source, settings.layers);
      effectiveLayers = layers;
      effectiveEdges = source.edgeWeights;
      effectivePending.clear();
    }
    const n = source.cellsPerParcel;
    for (const parcel of effectivePending.values()) {
      if (!source.isOwned(parcel)) continue;
      const { col, row } = source.parcelOrigin(parcel);
      effective.update(col, row, col + n, row + n);
    }
    effectivePending.clear();
    return effective.field;
  };

  let countsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Show the triangle and scatter counts soon: a stroke changes them every frame. */
  const showCountsSoon = () => {
    countsTimer ??= setTimeout(() => {
      countsTimer = null;
      if (disposed) return;
      setState({
        triangles: totalTriangles(),
        scatter: scatterViews(),
        scatterTriangles: totalScatterTriangles(),
      });
    }, COUNTS_INTERVAL_MS);
  };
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
  /** Ripple entities an earlier build left under the water bodies, to remove. */
  let rippleEntities: Entity[] = [];
  /** Grass entities by parcel key, and the triangles each parcel's grass draws. */
  let grassEntities = new Map<string, { entity: Entity; src: string }>();
  const grassTriangles = new Map<string, number>();
  /** Creators' stamp images, read once, by stamp id. */
  const stampImages = new Map<string, GreyImage>();
  /** Every scattered copy, by parcel key; parcels whose copies changed since their last save. */
  let scatterCopies: ScatterCopies = new Map();
  const scatterDirty = new Map<string, Coords>();
  /** A number per copy, so the viewport's live copies move or go one by one. */
  const copyKeys = new WeakMap<ScatterCopy, number>();
  let nextCopyKey = 1;
  const copyKey = (copy: ScatterCopy) => {
    let key = copyKeys.get(copy);
    if (key === undefined) copyKeys.set(copy, (key = nextCopyKey++));
    return key;
  };
  /**
   * (parcel, model) pairs drawn as live copies instead of their baked model, by `parcel|model`,
   * with the baked entity hidden meanwhile, and the handover under way for each.
   */
  const liveScatter = new Map<
    string,
    { id: string; hidden: Entity | null; handover: { cancelled: boolean } | null }
  >();
  /** The pairs the stroke changed, to save and hand over; and those changed this frame. */
  const strokeScatter = new Map<string, { parcel: Coords; index: number }>();
  const frameScatter = new Map<string, { parcel: Coords; index: number }>();
  /** Whether this stroke draws its copies live, decided when it starts. */
  let strokeInstanced = false;
  /** Copies the held brush may still place, building up with time. */
  let scatterCarry = 0;
  /** A model of this stroke too wide to stand where it was painted, to say why nothing came. */
  let strokeTooWide: { name: string; reach: number } | null = null;
  /** Models the viewport keeps loaded for live copies, by model id. */
  const warmModels = new Map<string, string>();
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
      hiddenForGenerate = [
        ...scatterEntities.values(),
        ...waterEntities.values(),
        ...grassEntities.values(),
      ]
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
  /** The stroke under way paints the locked area. */
  let strokeLocks = false;
  /** What a biome stroke paints with, fixed when it starts. */
  let strokeBiome: {
    layer: number;
    picks: { index: number; weight: number }[];
    grass: boolean;
  } | null = null;
  /** Where the stroke started, which an axis lock keeps it in line with. */
  let strokeStart: { x: number; y: number; z: number } | null = null;
  /** The masks of the stroke under way, worked out when it starts. */
  let strokeMasks: StrokeMask | null = null;
  /** Where water lies as the stroke found it, for models that avoid it; worked out on demand. */
  let strokeWet: WaterProbe | null = null;
  /** The last probe worked out, kept while the field and the water stay as they were. */
  let wetCache: { version: number; water: unknown; field: unknown; probe: WaterProbe } | null =
    null;
  const currentWater = (): WaterProbe => {
    if (!field || settings.water.length === 0) return noWater;
    if (
      wetCache?.version === fieldVersion &&
      wetCache.water === settings.water &&
      wetCache.field === field
    ) {
      return wetCache.probe;
    }
    // Probing the whole field takes tens of milliseconds: worked out once, not each stroke.
    const probe = waterProbe(bakedNow(), settings.water);
    wetCache = { version: fieldVersion, water: settings.water, field, probe };
    return probe;
  };
  const strokeWater = (): WaterProbe => (strokeWet ??= currentWater());
  let wetWarm: ReturnType<typeof setTimeout> | null = null;
  /** Work the probe out while the scatter brush hovers, so the first dab does not wait. */
  const warmWater = () => {
    if (wetWarm || stroking || state.mode !== 'scatter') return;
    wetWarm = setTimeout(() => {
      wetWarm = null;
      if (!disposed && !stroking) currentWater();
    }, 0);
  };
  /** Where the stroke last pressed its stamp, and the height under its start. */
  let lastStamp: { x: number; z: number } | null = null;
  let stampBase = 0;
  const blobUrls: string[] = [];
  let disposed = false;
  /** Set by dispose: settles once the queued saves are done and the session is torn down. */
  let closing: Promise<void> | null = null;
  let queue: Promise<void> = Promise.resolve();
  /** `terrain.json` as this session last read or wrote it; null before the first load. */
  let settingsText: string | null = null;

  // Stroke state
  let stroking = false;
  let hit: { x: number; y: number; z: number } | null = null;
  /** Where B went down, and whether the pointer sets the brush's size or strength. */
  let adjust: { kind: 'size' | 'strength'; center: { x: number; y: number; z: number } } | null =
    null;
  let lastFrame = 0;
  let frame = 0;
  const strokeDirty = new Map<string, Coords>();
  const previewed = new Map<string, Coords>();
  /** Per parcel, the handover in progress; a newer one, or clearing the previews, ends it. */
  const handovers = new Map<string, { cancelled: boolean }>();

  // A viewport that can only draw model files (Bevy) previews a stroke with baked chunks
  // written outside the undo history, at most every MODEL_PREVIEW_INTERVAL_MS.
  const modelPreview = () => ctx.surface?.preview === 'model';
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
  /** The mesh entities under a water body: ripples an earlier build of the tool added. */
  const readRipples = async () => {
    const water = new Set([...waterEntities.values()].map(w => w.entity));
    const meshes = new Set((await ctx.scene.query(MESH_RENDERER)).map(({ entity }) => entity));
    if (meshes.size === 0) return [];
    return (await ctx.scene.query<{ parent?: number }>(TRANSFORM))
      .filter(
        ({ entity, value }) =>
          meshes.has(entity) && value.parent !== undefined && water.has(value.parent as Entity),
      )
      .map(({ entity }) => entity);
  };

  /** Remove the ripple entities an earlier build left, in one save. */
  const removeRipples = async () => {
    if (rippleEntities.length === 0) return;
    await enqueue(async () => {
      const ecs: EcsEdit[] = rippleEntities.map(entity => ({ op: 'removeEntity', entity }));
      rippleEntities = [];
      if (ecs.length > 0) await commit({ files: {}, ecs });
    });
  };

  const readBaked = async () => {
    const ground = new Map<string, { entity: Entity; parcel: Coords; src: string }>();
    const scatter = new Map<string, { entity: Entity; src: string }>();
    const water = new Map<string, { entity: Entity; src: string }>();
    const grass = new Map<string, { entity: Entity; src: string }>();
    for (const { entity, value } of await ctx.scene.query<GltfValue>(GLTF)) {
      const parcel = parcelOfChunkPath(value.src);
      const scattered = scatterOfPath(value.src);
      const body = waterOfPath(value.src);
      const grown = grassOfPath(value.src);
      if (parcel) ground.set(parcelKey(parcel), { entity, parcel, src: value.src });
      else if (scattered) {
        scatter.set(scatterKey(scattered.parcel, scattered.model), { entity, src: value.src });
      } else if (body) water.set(body, { entity, src: value.src });
      else if (grown) grass.set(parcelKey(grown), { entity, src: value.src });
    }
    return { ground, scatter, water, grass };
  };

  const bakedSignature = (baked: {
    ground: Map<string, { src: string }>;
    scatter: Map<string, { src: string }>;
    water: Map<string, { src: string }>;
    grass: Map<string, { src: string }>;
  }) =>
    [baked.ground, baked.scatter, baked.water, baked.grass]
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

  /**
   * The state the panel lists from the settings: scatter models, water and the totals. The
   * brush's models start loading here too, so the first dab draws its copies.
   */
  const showLists = () => {
    setState({
      scatter: scatterViews(),
      water: waterViews(),
      scatterTriangles: totalScatterTriangles(),
      brush: {
        ...state.brush,
        model: Math.max(0, Math.min(state.brush.model, settings.scatter.length - 1)),
      },
    });
    warmBrush();
  };

  const totalGrassTriangles = () => {
    let triangles = 0;
    for (const key of chunks.keys()) triangles += grassTriangles.get(key) ?? 0;
    return triangles;
  };

  /**
   * The textures and materials the baked files use (ground layers drawn, water, grass), the
   * highest ground, and the grass of parcels not baked this session, as the engine counts them.
   */
  const countUse = async () => {
    if (!field) return;
    const live = field;
    const missing = [...chunks.values()]
      .map(c => c.parcel)
      .filter(p => live.isOwned(p) && !grassTriangles.has(parcelKey(p)));
    const usage = await ask({ kind: 'usage', parcels: missing });
    if (disposed || field !== live) return;
    for (const { parcel, triangles } of usage.grass) {
      const key = parcelKey(parcel);
      if (!grassTriangles.has(key)) grassTriangles.set(key, triangles);
    }
    const layers = usage.layers.map(i => settings.layers[i]).filter(Boolean);
    const textures = new Set(layers.map(l => l.texture));
    if (waterEntities.size > 0) textures.add(WATER_NORMAL_PATH);
    const grass = totalGrassTriangles() > 0;
    if (grass) textures.add(GRASS_CARD_PATH);
    const n = chunks.size || 1;
    setState({
      textures: textures.size,
      materials: layers.length + waterEntities.size + (grass ? 1 : 0),
      textureBudget: Math.floor(10 * Math.log2(n + 1)),
      materialBudget: Math.floor(20 * Math.log2(n + 1)),
      highest: Math.round(usage.highest * 100) / 100,
      grassTriangles: totalGrassTriangles(),
    });
  };
  const countUseSoon = () =>
    void countUse().catch(e => setState({ error: e instanceof Error ? e.message : String(e) }));

  /** Count the triangles of chunks not counted yet, in the engine, then show them. */
  const countTriangles = async () => {
    if (!field) return;
    const live = field;
    const missing = [...chunks]
      .filter(([key, chunk]) => !chunkTriangles.has(key) && live.isOwned(chunk.parcel))
      .map(([, chunk]) => chunk.parcel);
    if (missing.length === 0) return;
    const counted = await ask({ kind: 'triangles', parcels: missing });
    if (disposed || field !== live) return;
    for (const { parcel, triangles } of counted) {
      const key = parcelKey(parcel);
      if (!chunkTriangles.has(key)) chunkTriangles.set(key, triangles);
    }
    setState({ triangles: totalTriangles() });
  };

  const summarize = (layout: { parcels: Coords[] }) => {
    const sameParcels =
      chunks.size === layout.parcels.length && layout.parcels.every(p => chunks.has(parcelKey(p)));
    if (field) {
      // Counted in the engine, so opening shows the panel before every chunk is counted.
      void countTriangles().catch(e =>
        setState({ error: e instanceof Error ? e.message : String(e) }),
      );
      countUseSoon();
    }
    setState({
      layoutChanged: chunks.size > 0 && !sameParcels,
      parcels: layout.parcels.length,
      triangles: totalTriangles(),
      triangleBudget: layout.parcels.length * TRIANGLES_PER_PARCEL_BUDGET,
      maxHeight: field?.maxHeight ?? 0,
    });
  };

  /** The settings the panel shows beside the layers. */
  const showSettings = () =>
    setState({
      variation: settings.variation,
      cliffProjection: settings.cliffProjection,
      breakUpRepeats: settings.breakUpRepeats,
      holeWall: settings.holeWall,
      grass: settings.grass,
      stamps: [
        ...STAMP_PRESETS.map(p => ({ id: p.id, name: p.name, custom: false })),
        ...settings.stamps.map(st => ({ id: st.id, name: st.name, custom: true })),
      ],
    });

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
    previewEpoch++;
    previewWanted.clear();
    for (const handover of handovers.values()) handover.cancelled = true;
    handovers.clear();
    for (const key of previewed.keys()) removePreview(key);
    const hidden = [...previewed.keys()]
      .map(k => chunks.get(k)?.entity)
      .filter((e): e is Entity => e !== undefined);
    ctx.surface?.setEntitiesHidden(hidden, false);
    previewed.clear();
    for (const key of [...liveScatter.keys()]) dropLiveScatter(key);
  };

  /** Show a pair's baked model again and take its live copies away. */
  const dropLiveScatter = (key: string) => {
    const live = liveScatter.get(key);
    if (!live) return;
    if (live.handover) live.handover.cancelled = true;
    liveScatter.delete(key);
    ctx.surface?.setInstances?.(live.id, null);
    if (live.hidden !== null) ctx.surface?.setEntitiesHidden([live.hidden], false);
  };

  /**
   * Draw the given pairs' copies live, as their bake would place them, and hide their baked
   * models: a dab shows its copies the next frame, and an erased copy goes at once.
   */
  const showLiveScatter = (pairs: Iterable<{ parcel: Coords; index: number }>) => {
    const surface = ctx.surface;
    if (!field || !surface?.setInstances) return;
    const started = perfNow();
    const ground = bakedNow();
    const water = strokeWater();
    for (const { parcel, index } of pairs) {
      const model = settings.scatter[index];
      if (!model) continue;
      const key = scatterKey(parcel, model.id);
      const instances = new Map<number, ToolTransform>();
      const copies = scatterCopies.get(parcelKey(parcel)) ?? [];
      for (const placed of placeScatter(ground, parcel, index, model, copies, water)) {
        instances.set(copyKey(placed.copy), placementInScene(ground, parcel, placed));
      }
      let live = liveScatter.get(key);
      if (!live) {
        live = { id: `scatter:${parcelKey(parcel)}:${model.id}`, hidden: null, handover: null };
        liveScatter.set(key, live);
      }
      // A pair's entity is known once the commit that made it lands, maybe mid-handover.
      const baked = scatterEntities.get(key);
      if (live.hidden === null && baked && baked.entity !== (-1 as Entity)) {
        live.hidden = baked.entity;
        surface.setEntitiesHidden([baked.entity], true);
      }
      if (live.handover) {
        live.handover.cancelled = true;
        live.handover = null;
      }
      surface.setInstances(live.id, { src: model.src, instances });
    }
    perfMeasure('scatter-live', started);
  };

  /** Keep the brush's models loaded in the viewport, so a first dab draws at once. */
  const warmScatterModels = (indices: number[]) => {
    const surface = ctx.surface;
    if (!surface?.setInstances) return;
    for (const index of indices) {
      const model = settings.scatter[index];
      if (!model || warmModels.get(model.id) === model.src) continue;
      warmModels.set(model.id, model.src);
      surface.setInstances(`scatter-warm:${model.id}`, { src: model.src, instances: new Map() });
    }
  };

  /**
   * Start loading the brush's models as soon as they are in it (added, ticked, or there when
   * the tool opens): their source for the brush, and the model in the viewport, which keeps
   * copies sent while it loads and draws them once it has. Models gone from the list let go.
   */
  const warmBrush = () => {
    const kept = new Set(settings.scatter.map(m => m.id));
    for (const id of [...warmModels.keys()]) {
      if (kept.has(id)) continue;
      warmModels.delete(id);
      ctx.surface?.setInstances?.(`scatter-warm:${id}`, null);
    }
    if (root === null) return;
    const indices = brushModels();
    for (const index of indices) void scatterSource(settings.scatter[index]);
    warmScatterModels(indices);
  };

  /**
   * Take the saved pairs' live copies away once the viewport shows their new baked model, and
   * show that model again: before then it would show the copies from before the stroke.
   */
  const handOverScatter = (keys: Iterable<string>) => {
    const swapMs = ctx.surface?.modelSwapMs ?? PREVIEW_HANDOVER_MS;
    for (const key of keys) {
      const live = liveScatter.get(key);
      if (!live) continue;
      if (live.handover) live.handover.cancelled = true;
      const handover = { cancelled: false };
      live.handover = handover;
      const baked = scatterEntities.get(key);
      const known = baked && baked.entity !== (-1 as Entity);
      const shown: Promise<'shown' | 'failed' | 'unsupported'> = !known
        ? Promise.resolve('shown') // every copy went: nothing to wait for
        : ctx.surface?.whenModelShown
          ? ctx.surface.whenModelShown(baked.entity, baked.src)
          : Promise.resolve('unsupported');
      void shown
        .catch(() => 'unsupported' as const)
        .then(result =>
          result === 'unsupported'
            ? new Promise<void>(resolve => setTimeout(resolve, swapMs))
            : undefined,
        )
        .then(() => {
          if (handover.cancelled || disposed) return;
          if (known && baked.entity !== live.hidden) {
            ctx.surface?.setEntitiesHidden([baked.entity], false);
          }
          dropLiveScatter(key);
        });
    }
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

  /**
   * The texture path an image gives a layer, and the bytes to copy in when it is not
   * already in the layer folder. Throws when the image can't be a texture.
   */
  const layerImage = async (layerId: string, image: LayerImage) => {
    const name = 'path' in image ? image.path.split('/').pop()! : image.name;
    const read = 'path' in image ? await ctx.files.read(image.path) : image.bytes;
    if (!read) throw new Error(`${name} could not be read.`);
    // A texture already in the layer folder is used as it is; any other image is copied in,
    // redrawn first when its size or encoding is one a viewer may not show.
    if ('path' in image && isLayerTexturePath(image.path) && !textureProblem(name, read))
      return { name, texture: image.path, bytes: null };
    const { bytes, note } = await fitTexture(name, read);
    const problem = textureProblem(name, bytes);
    if (problem) throw new Error(problem);
    if (note) setState({ hint: note });
    return { name, texture: layerTexturePath(layerId, bytes, readImageInfo(bytes)!), bytes };
  };

  /** Where each layer's texture loads from, and the built-in textures the scene folder lacks. */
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
      const starter = BUILTIN_TEXTURES.find(s => s.texture === layer.texture);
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
        texture: layer.texture,
        edge: layer.edge,
        rule: layer.rule,
        color: layer.color,
        roughness: layer.roughness,
        cover: layer.cover,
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
    const settingsBytes = await ctx.files.read(SETTINGS_PATH);
    settingsText = textOf(settingsBytes);
    settings = decodeSettings(settingsBytes);
    await loadLayers();
    const baked = await readBaked();
    chunks = baked.ground;
    scatterEntities = baked.scatter;
    waterEntities = baked.water;
    rippleEntities = await readRipples();
    grassEntities = baked.grass;
    grassTriangles.clear();
    knownFiles.clear();
    for (const path of await ctx.files.list(TERRAIN_DIR)) {
      knownFiles.add(path);
      keptFiles.add(path);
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
    showSettings();
    void loadStamps();
    void removeRipples();
    if (chunks.size === 0) {
      field = null;
      scatterCopies = new Map();
      drawLocks();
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
    drawLocks();
    showAnalysis();
    void tidyScatter();
  };

  /** Read the creators' stamp images not read yet; one that can't be read is skipped. */
  const loadStamps = async () => {
    for (const stamp of settings.stamps) {
      if (stampImages.has(stamp.id)) continue;
      const bytes = await ctx.files.read(stamp.src);
      if (!bytes) continue;
      try {
        stampImages.set(stamp.id, await readHeightmap(bytes, stamp.src));
      } catch {
        // The Stamp tool says so when it is pressed.
      }
    }
  };

  /** Outline the locked area, or remove the outline when nothing is locked. */
  const drawLocks = () => {
    if (!ctx.surface) return;
    const lines = field ? lockOutline(field) : [];
    ctx.surface.setOverlay(
      'terrain:locks',
      lines.length > 0
        ? lines.map(points => ({ kind: 'polyline' as const, points, color: LOCK_COLOR }))
        : null,
    );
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
    baked0?: TerrainField,
    only?: ReadonlySet<number>,
  ) => {
    if (!field) return;
    const key = parcelKey(parcel);
    const copies: ScatterCopy[] = scatterCopies.get(key) ?? [];
    if (scatterDirty.has(key)) {
      files[scatterPath(parcel)] = encodeScatter(copies);
      scatterDirty.delete(key);
    }
    const origin = chunkOrigin(field, parcel);
    let ground: TerrainField | null = null;
    let water: WaterProbe | null = null;
    for (const [index, model] of settings.scatter.entries()) {
      // A scatter stroke changed only its models' copies: the others' files stay as they are.
      if (only && !only.has(index)) continue;
      const entityKey = scatterKey(parcel, model.id);
      const existing = scatterEntities.get(entityKey);
      let baked = null;
      if (copies.some(c => c.model === index)) {
        try {
          ground ??= baked0 ?? bakedNow();
          water ??= waterProbe(ground, settings.water);
          baked = await bakeScatter(
            ground,
            parcel,
            index,
            model,
            await scatterSource(model),
            copies,
            water,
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
    baked?: TerrainField,
  ) => {
    if (!field || bodies.length === 0) return;
    const ground = baked ?? bakedNow();
    await putWater(
      bodies.map(body => ({ body, baked: bakeWater(ground, body) })),
      parent,
      files,
      ecs,
    );
  };

  /** Edits that show water bodies as baked (a null bake: the body holds no water now). */
  const putWater = async (
    bodies: EngineBake['water'],
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    if (bodies.length === 0) return;
    if (!knownFiles.has(WATER_NORMAL_PATH)) {
      addFile(
        files,
        WATER_NORMAL_PATH,
        (await ctx.files.read(WATER_NORMAL_PATH)) ?? (await waterNormalBytes()),
      );
    }
    for (const { body, baked } of bodies) {
      const existing = waterEntities.get(body.id);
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

  /** Edits that bake one parcel's grass: a file and an entity, or none where nothing grows. */
  const saveGrass = async (
    parcel: Coords,
    baked: TerrainField,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    await putGrass(parcel, bakeGrass(baked, parcel, settings), parent, files, ecs);
  };

  /** Edits that show one parcel's grass as baked (null: nothing grows there). */
  const putGrass = async (
    parcel: Coords,
    grown: BakedGrass | null,
    parent: Entity | { ref: string },
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    const key = parcelKey(parcel);
    const existing = grassEntities.get(key);
    grassTriangles.set(key, grown?.triangles ?? 0);
    if (!grown) {
      if (existing) {
        ecs.push({ op: 'removeEntity', entity: existing.entity });
        grassEntities.delete(key);
      }
      return;
    }
    if (!knownFiles.has(GRASS_CARD_PATH)) {
      addFile(
        files,
        GRASS_CARD_PATH,
        (await ctx.files.read(GRASS_CARD_PATH)) ?? (await grassCardBytes()),
      );
    }
    if (grown.path === existing?.src) return;
    addFile(files, grown.path, grown.bytes);
    if (existing) {
      ecs.push({
        op: 'put',
        entity: existing.entity,
        component: GLTF,
        value: looksOnly(grown.path),
      });
      existing.src = grown.path;
    } else {
      const origin = chunkOrigin(field!, parcel);
      ecs.push({
        op: 'createEntity',
        ref: `grass:${key}`,
        name: `Grass ${parcel.x},${parcel.y}`,
        parent,
        components: {
          [TRANSFORM]: atOrigin(origin.x, 0, origin.z),
          [GLTF]: looksOnly(grown.path),
          [LOCK]: { value: true },
        },
      });
      grassEntities.set(key, { entity: -1 as Entity, src: grown.path });
    }
  };

  type SaveWhat = {
    ground?: boolean;
    source?: boolean;
    water?: boolean;
    scatter?: boolean;
    /** Bake only these models' copies, by parcel key; absent: every model's. */
    scatterModels?: ReadonlyMap<string, ReadonlySet<number>>;
  };

  /**
   * What a save of the given parcels writes, frozen now: their heights rounded as files keep
   * them, a copy of the field, and the engine's bake of it. A save waits its turn in the
   * queue while the creator may already be on the next stroke; it writes this, not that.
   */
  const snapshotSave = (parcels: Coords[], what: SaveWhat = {}) => {
    const live = field!;
    const ground = what.ground ?? true;
    const kept = parcels.filter(p => chunks.has(parcelKey(p)));
    if (ground) quantizeParcels(live, kept);
    touch(kept, ground);
    const scattered =
      (what.scatter ?? true) && kept.some(p => (scatterCopies.get(parcelKey(p))?.length ?? 0) > 0);
    const bake = ask({
      kind: 'bake',
      parcels: kept,
      ground,
      grass: true,
      water: (what.water ?? ground) ? settings.water : [],
    });
    bake.catch(() => {}); // awaited by the save, which reports it
    return {
      field: live.clone(),
      baked: scattered ? bakedNow().clone() : null,
      bake,
    };
  };
  type SaveSnapshot = ReturnType<typeof snapshotSave>;

  /**
   * Files and edits that save the given parcels' current heights and paint, the copies
   * scattered on them, their grass, and the water (which may now hold more or less).
   * `ground: false` keeps the ground models; `source` still saves the parcels' files.
   */
  const saveParcels = async (parcels: Coords[], what: SaveWhat = {}, snapshot?: SaveSnapshot) => {
    const files: Record<string, Uint8Array> = takePendingTextures();
    const ecs: EcsEdit[] = [];
    if (!field || root === null) return { files, ecs };
    const ground = what.ground ?? true;
    const snap = snapshot ?? snapshotSave(parcels, what);
    const baked = await snap.bake;
    const chunkOf = new Map(baked.ground.map(c => [parcelKey(c.parcel), c]));
    const grassOf = new Map(baked.grass.map(g => [parcelKey(g.parcel), g.baked]));
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const chunk = chunks.get(key);
      if (!chunk) continue;
      if (!ground && what.source) files[sourcePath(parcel)] = encodeParcel(snap.field, parcel);
      const made = chunkOf.get(key);
      if (ground && made) {
        files[sourcePath(parcel)] = encodeParcel(snap.field, parcel);
        files[made.path] = made.bytes;
        keptFiles.add(made.path);
        knownFiles.add(made.path);
        chunkTriangles.set(key, made.triangles);
        if (made.path !== chunk.src) {
          ecs.push({
            op: 'put',
            entity: chunk.entity,
            component: GLTF,
            value: chunkValue(made.path),
          });
          // Recorded before the commit lands, so the change it causes isn't taken for an outside edit.
          chunk.src = made.path;
        }
      }
      if (what.scatter ?? true) {
        const only = what.scatterModels ? (what.scatterModels.get(key) ?? new Set()) : undefined;
        await saveScatter(parcel, root, files, ecs, snap.baked ?? undefined, only);
      }
      await putGrass(parcel, grassOf.get(key) ?? null, root, files, ecs);
    }
    await putWater(baked.water, root, files, ecs);
    countUseSoon();
    setState({ triangles: totalTriangles() });
    return { files, ecs };
  };

  /**
   * Rebake the scatter and grass of the parcels the given bodies fill (as they were and as
   * they are), so copies and grass that avoid water follow a body as it comes, rises or goes.
   */
  const saveAroundWater = async (
    bodies: WaterBody[],
    files: Record<string, Uint8Array>,
    ecs: EcsEdit[],
  ) => {
    if (!field || root === null) return;
    const ground = bakedNow();
    const parcels = new Map<string, Coords>();
    for (const parcel of wetParcels(ground, bodies)) parcels.set(parcelKey(parcel), parcel);
    for (const parcel of parcels.values()) {
      if (!chunks.has(parcelKey(parcel))) continue;
      await saveScatter(parcel, root, files, ecs, ground);
      await saveGrass(parcel, ground, root, files, ecs);
    }
    if (parcels.size > 0) countUseSoon();
  };

  /**
   * Take each parcel's live preview away once the viewport shows its saved model, and show
   * the chunk again: before that, it would show the model from before the stroke. A viewport
   * that cannot tell when a model is shown gets its usual swap time.
   */
  const handOver = (parcels: Coords[]) => {
    const swapMs = ctx.surface?.modelSwapMs ?? PREVIEW_HANDOVER_MS;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const previous = handovers.get(key);
      if (previous) previous.cancelled = true;
      const handover = { cancelled: false };
      handovers.set(key, handover);
      const chunk = chunks.get(key);
      const shown =
        chunk && ctx.surface?.whenModelShown
          ? ctx.surface.whenModelShown(chunk.entity, chunk.src)
          : Promise.resolve('unsupported' as const);
      void shown
        .catch(() => 'unsupported' as const)
        .then(result =>
          result === 'unsupported'
            ? new Promise<void>(resolve => setTimeout(resolve, swapMs))
            : undefined,
        )
        .then(() => {
          if (handover.cancelled || disposed) return;
          handovers.delete(key);
          if (strokeDirty.has(key)) return; // a new stroke is drawing it again
          removePreview(key);
          const entity = chunks.get(key)?.entity;
          if (entity !== undefined) ctx.surface?.setEntitiesHidden([entity], false);
          previewed.delete(key);
        });
    }
  };

  const removePreview = (key: string) => ctx.surface?.setPreviewMesh(`terrain:${key}`, null);

  /** Parcels a preview should draw again; a newer epoch drops replies to older requests. */
  const previewWanted = new Map<string, Coords>();
  let previewBusy = false;
  let previewEpoch = 0;

  /**
   * Draw parcels as their bake would: the ground, its triangles split by layer. The engine
   * builds the geometry; one request is out at a time, and parcels changed meanwhile go in
   * the next, so a stroke previews as fast as the engine keeps up.
   */
  const drawPreview = (parcels: Iterable<Coords>) => {
    if (!field || !ctx.surface) return;
    const list = [...parcels];
    if (list.length === 0) return;
    touch(list);
    for (const parcel of list) previewWanted.set(parcelKey(parcel), parcel);
    void pumpPreview();
  };

  const pumpPreview = async () => {
    if (previewBusy) return;
    previewBusy = true;
    try {
      while (previewWanted.size > 0 && field && ctx.surface && !disposed) {
        const list = [...previewWanted.values()];
        previewWanted.clear();
        const epoch = previewEpoch;
        const started = perfNow();
        const drawn = await ask({ kind: 'preview', parcels: list });
        if (disposed || epoch !== previewEpoch || modelPreview()) continue;
        showPreview(drawn);
        drawAnalysis(list);
        perfMeasure('preview', started);
      }
    } catch (e) {
      setState({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      previewBusy = false;
    }
  };

  const showPreview = (drawn: PreviewChunk[]) => {
    if (!field || !ctx.surface) return;
    for (const { parcel, ground, parts, triangles } of drawn) {
      const key = parcelKey(parcel);
      chunkTriangles.set(key, triangles);
      ctx.surface.setPreviewMesh(
        `terrain:${key}`,
        chunkPreviewMesh(ground, parts, settings, chunkOrigin(field, parcel), layerUrls),
      );
      if (!previewed.has(key)) {
        previewed.set(key, parcel);
        const entity = chunks.get(key)?.entity;
        if (entity !== undefined) ctx.surface.setEntitiesHidden([entity], true);
      }
    }
    showCountsSoon();
  };

  /** Parcels with an analysis mesh drawn (Babylon), by key. */
  const analysisShown = new Set<string>();

  /** Draw the analysis view over parcels as a preview mesh, or remove it when it is off. */
  const drawAnalysis = (parcels: Coords[]) => {
    if (!ctx.surface || !field || modelPreview()) return;
    const on = isAnalysisOn(state.analysis);
    if (!on && analysisShown.size === 0) return;
    const baked = on ? bakedNow() : field;
    for (const parcel of parcels) {
      const key = parcelKey(parcel);
      const mesh = on && chunks.has(key) ? analysisMesh(baked, parcel, state.analysis) : null;
      if (!mesh) {
        if (analysisShown.delete(key)) ctx.surface.setPreviewMesh(`terrain-analysis:${key}`, null);
        continue;
      }
      ctx.surface.setPreviewMesh(`terrain-analysis:${key}`, {
        ...mesh,
        positions: inScene(mesh, chunkOrigin(baked, parcel)),
        color: [1, 1, 1, 1],
        shading: 'flat',
      });
      analysisShown.add(key);
    }
  };

  /** Show the analysis view as it is set now over every parcel, in either viewport. */
  const showAnalysis = () => {
    if (!field || !ctx.surface) return;
    const parcels = [...chunks.values()].map(c => c.parcel).filter(p => field!.isOwned(p));
    if (modelPreview()) {
      if (isAnalysisOn(state.analysis)) queueModelPreview(parcels);
      else if (modelShown.size > 0 && !stroking) void endModelPreview();
      return;
    }
    for (const key of [...analysisShown]) {
      if (!chunks.has(key)) {
        analysisShown.delete(key);
        ctx.surface.setPreviewMesh(`terrain-analysis:${key}`, null);
      }
    }
    drawAnalysis(parcels);
  };

  /** Bake as a save would (heights rounded to 1 cm), so a stroke's last preview is the saved file. */
  const bakePreviews = (parcels: Coords[]) => {
    const exact = field!.heights.slice();
    quantizeParcels(field!, field!.layout.parcels);
    try {
      const baked = bakeField(field!, settings);
      return parcels.map(parcel => {
        // The analysis view rides in the preview model: Bevy draws no loose meshes.
        const mesh = isAnalysisOn(state.analysis)
          ? analysisMesh(baked, parcel, state.analysis)
          : null;
        const extra: GlbNode[] = mesh
          ? [
              {
                name: 'analysis',
                mesh,
                material: { name: 'analysis', baseColor: [1, 1, 1, 1], roughness: 1, metallic: 0 },
              },
            ]
          : [];
        return bakeChunk(field!, parcel, settings, baked, extra);
      });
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
      const dirty = [...modelDirty].filter(([key]) => chunks.has(key));
      const bakes = bakePreviews(dirty.map(([, parcel]) => parcel));
      for (const [k, [key]] of dirty.entries()) {
        const chunk = chunks.get(key)!;
        const baked = bakes[k];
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
      perfMeasure('preview', started);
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
    // The saved models carry no analysis view: draw it again over them.
    if (isAnalysisOn(state.analysis) && !closing) showAnalysis();
  };

  /** A put that lifts the spawn points this edit's ground buries, if any. */
  const spawnLift = async (files: Record<string, Uint8Array> | undefined): Promise<EcsEdit[]> => {
    if (!field || !Object.keys(files ?? {}).some(path => parcelOfChunkPath(path) !== null)) {
      return [];
    }
    const [scene] = await ctx.scene.query<{ spawnPoints?: SpawnPointValue[] }>(SCENE);
    if (!scene?.value.spawnPoints?.length) return [];
    // The engine samples the ground: first learn where, then lift with its answers.
    const where = new Map<string, { x: number; z: number }>();
    liftBuriedSpawnPoints(scene.value.spawnPoints, (x, z) => {
      where.set(`${x},${z}`, { x, z });
      return 0;
    });
    const points = [...where.values()];
    const heights = await ask({ kind: 'sample', points });
    const ground = new Map(points.map((p, i) => [`${p.x},${p.z}`, heights[i]]));
    const lifted = liftBuriedSpawnPoints(scene.value.spawnPoints, (x, z) => {
      const h = ground.get(`${x},${z}`);
      return h === null || h === undefined ? null : h + VISIBLE_LIFT;
    });
    if (!lifted) return [];
    return [
      {
        op: 'put',
        entity: scene.entity,
        component: SCENE,
        value: { ...scene.value, spawnPoints: lifted },
      },
    ];
  };

  /** Commit, then learn the ids of entities the commit created. */
  const commit = async (edits: { files?: Record<string, Uint8Array>; ecs?: EcsEdit[] }) => {
    // Every edit rewrites terrain.json with a new revision, so its undo shows in that file
    // even when it changed no model (a layer setting, a locked area).
    const written = encodeSettings(settings, newRevision());
    settingsText = textOf(written);
    const lift = await spawnLift(edits.files);
    try {
      await ctx.commit({
        ...edits,
        ...(lift.length > 0 ? { ecs: [...(edits.ecs ?? []), ...lift] } : {}),
        files: { ...edits.files, [SETTINGS_PATH]: written },
      });
    } catch (e) {
      // What the session took as saved (chunk files, models) may not be: read the scene
      // again, so the next edit writes everything it needs instead of skipping it.
      await loadOrFail();
      throw e;
    }
    if (edits.ecs?.some(e => e.op === 'createEntity')) {
      const baked = await readBaked();
      for (const [key, found] of baked.ground) {
        const chunk = chunks.get(key);
        if (chunk) chunk.entity = found.entity;
      }
      scatterEntities = baked.scatter;
      waterEntities = baked.water;
      rippleEntities = await readRipples();
      grassEntities = baked.grass;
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
    if (adjust) {
      // The ring stays where B went down: size follows the pointer, strength fills it in.
      const s = state.brush.strength;
      const glow: [number, number, number] = [0.35 + 0.65 * s, 0.35 + 0.65 * s, 0.35 + 0.65 * s];
      shapes.push(ring(adjust.center, radius, adjust.kind === 'size' ? CURSOR_COLOR : glow));
      if (adjust.kind === 'strength') shapes.push(ring(adjust.center, radius * s, glow));
      ctx.surface.setOverlay('terrain:cursor', shapes);
      return;
    }
    if (state.mode !== 'water' && state.brush.axis !== 'free') shapes.push(...axisGuide());
    if (state.brush.lockPaint && state.mode !== 'water') {
      shapes.push(ring(hit, radius, modifiers.shift ? COPY_COLOR : LOCK_COLOR));
      ctx.surface.setOverlay('terrain:cursor', shapes);
      return;
    }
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
        if (kind === 'holes') {
          shapes.push(ring(hit, radius, modifiers.shift ? CURSOR_COLOR : RUNOFF_COLOR));
          break;
        }
        if (kind === 'stamp') {
          // The stamp's square, turned as it will press.
          const angle = (state.brush.stampRotation * Math.PI) / 180;
          const corners = [0, 1, 2, 3, 4].map(i => {
            const a = angle + Math.PI / 4 + (i * Math.PI) / 2;
            const x = hit!.x + Math.cos(a) * radius * Math.SQRT2;
            const z = hit!.z + Math.sin(a) * radius * Math.SQRT2;
            return { x, y: field!.sample(x, z) + 0.05, z };
          });
          shapes.push({ kind: 'polyline', points: corners, color: CURSOR_COLOR });
          shapes.push(ring(hit, radius, INNER_RING_COLOR));
          const north = {
            x: hit.x - Math.sin(angle) * radius,
            z: hit.z + Math.cos(angle) * radius,
          };
          shapes.push(line(hit, { ...north, y: field.sample(north.x, north.z) }, TARGET_COLOR));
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
      case 'paint': {
        const mode = state.brush.paintMode;
        const color: [number, number, number] =
          mode === 'tint' && !modifiers.shift
            ? (state.brush.tint.map(c => c / 255) as [number, number, number])
            : CURSOR_COLOR;
        shapes.push(ring(hit, radius, color));
        if (mode === 'tint')
          shapes.push(ring(hit, halfWeightRadius(falloff, radius), INNER_RING_COLOR));
        break;
      }
      case 'biome':
        shapes.push(ring(hit, radius, modifiers.shift ? [1, 0.4, 0.3] : CURSOR_COLOR));
        break;
      case 'scatter': {
        const erasing = modifiers.shift || state.brush.erase;
        shapes.push(ring(hit, radius, erasing ? [1, 0.4, 0.3] : CURSOR_COLOR));
        if (state.brush.scatterMode === 'grass') break;
        const inBrush = new Set(brushModels());
        const near = copiesNear(field, scatterCopies, hit, radius * 1.5).slice(0, MAX_COPY_MARKERS);
        for (const copy of near) {
          if (inBrush.has(copy.model)) shapes.push(ring(copy, 0.15, COPY_COLOR));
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

  /** Where the brush last went down this stroke, which the next frame continues from. */
  let lastApplied: { x: number; z: number } | null = null;

  /** Scatter the models' copies under the brush for `dt` seconds; the parcels it changed. */
  const placeCopies = (
    at: { x: number; z: number },
    dt: number,
    models: { index: number; model: ScatterModel }[],
    mask: StrokeMask,
  ): Coords[] => {
    if (!field) return [];
    const { radius, strength } = state.brush;
    const wet = strokeWater();
    const mix: ScatterPick[] = models.map(({ index, model }) => ({
      index,
      model,
      reach: reachOfModel(model),
    }));
    // A held brush fills its circle over SCATTER_FILL_SECONDS rather than in one frame.
    const target = Math.max(1, scatterTarget(radius, strength, mix));
    scatterCarry = Math.min(target, scatterCarry + (target / SCATTER_FILL_SECONDS) * dt);
    const dab = scatterDab(
      field,
      scatterCopies,
      at,
      radius,
      strength,
      mix,
      random,
      (x, z, index) =>
        mask.point(x, z) && fitsWater(wet, settings.scatter[index]?.water ?? 'anywhere', x, z),
      Math.floor(scatterCarry),
      index => {
        const model = settings.scatter[index];
        return model ? reachOfModel(model) : 0;
      },
    );
    scatterCarry -= dab.placed ?? 0;
    if (!dab.placed) {
      const wide = mix.find(p => !fitsInScene(field!, at.x, at.z, p.reach * p.model.scaleMin));
      if (wide) strokeTooWide = { name: wide.model.name, reach: wide.reach * wide.model.scaleMin };
    }
    return dab;
  };

  /** Note copies of these models changed on these parcels, for the live view and the save. */
  const noteScatter = (changed: Coords[], indices: number[]) => {
    for (const parcel of changed) {
      scatterDirty.set(parcelKey(parcel), parcel);
      for (const index of indices) {
        const pair = { parcel, index };
        strokeScatter.set(`${parcelKey(parcel)}|${index}`, pair);
        frameScatter.set(`${parcelKey(parcel)}|${index}`, pair);
      }
    }
  };

  /**
   * One dab of the biome brush: its layer, its grass and its models together; Shift takes
   * the grass and the biome's copies away and leaves the paint.
   */
  const applyBiome = (
    at: { x: number; z: number },
    dt: number,
    biome: NonNullable<typeof strokeBiome>,
    mask: StrokeMask,
  ): Coords[] => {
    if (!field) return [];
    const { radius, strength, falloff } = state.brush;
    const changed = new Map<string, Coords>();
    const add = (parcels: Coords[]) => {
      for (const parcel of parcels) changed.set(parcelKey(parcel), parcel);
    };
    const indices = biome.picks.map(p => p.index);
    if (modifiers.shift) {
      const unlocked = (x: number, z: number) => !field!.hasFlagAt(x, z, CELL_LOCK);
      const erased = eraseCopies(field, scatterCopies, at, radius, new Set(indices), unlocked);
      noteScatter(erased, indices);
      add(erased);
      if (biome.grass)
        add(applyGrass(field, at, { radius, strength, falloff }, false, dt, mask.cell));
      return [...changed.values()];
    }
    add(applyPaint(field, at, radius, biome.layer, mask.cell));
    if (biome.grass) add(applyGrass(field, at, { radius, strength, falloff }, true, dt, mask.cell));
    const models = biome.picks
      .filter(p => settings.scatter[p.index])
      .map(p => ({ index: p.index, model: { ...settings.scatter[p.index], weight: p.weight } }));
    if (models.length > 0) {
      const placed = placeCopies(at, dt, models, mask);
      noteScatter(placed, indices);
      add(placed);
    }
    return [...changed.values()];
  };

  /** Apply the stroke's brush once at a point, for `dt` seconds; the parcels it changed. */
  const applyAt = (at: { x: number; z: number }, dt: number): Coords[] => {
    if (!field) return [];
    const { radius, strength, falloff, layer } = state.brush;
    const mask = strokeMasks ?? strokeMask(field, NO_MASK);
    let changed: Coords[] = [];
    if (strokeLocks) {
      changed = applyCellFlag(field, at, radius, CELL_LOCK, !modifiers.shift);
      if (changed.length > 0) drawLocks();
    } else if (strokeMode === 'paint') {
      const mode = state.brush.paintMode;
      if (mode === 'tint') {
        const tint = modifiers.shift ? null : state.brush.tint;
        changed = applyTint(field, at, { radius, strength, falloff }, tint, dt, mask.vertex);
      } else {
        const paint = modifiers.shift ? 0 : layer === AUTO_LAYER ? null : layer;
        changed = applyPaint(field, at, radius, paint, mask.cell);
      }
    } else if (strokeMode === 'scatter' && state.brush.scatterMode === 'grass') {
      changed = applyGrass(
        field,
        at,
        { radius, strength, falloff },
        !modifiers.shift,
        dt,
        mask.cell,
      );
    } else if (strokeMode === 'scatter') {
      const indices = brushModels();
      if (modifiers.shift || state.brush.erase) {
        // Erasing takes every copy of the ticked models under the brush, whatever the
        // masks for placing say (a lake bed outside the layer mask, say), except where
        // the ground is locked.
        const unlocked = (x: number, z: number) => !field!.hasFlagAt(x, z, CELL_LOCK);
        changed = eraseCopies(field, scatterCopies, at, radius, new Set(indices), unlocked);
      } else {
        changed = placeCopies(
          at,
          dt,
          indices.map(index => ({ index, model: settings.scatter[index] })),
          mask,
        );
      }
      noteScatter(changed, indices);
    } else if (strokeMode === 'biome' && strokeBiome) {
      changed = applyBiome(at, dt, strokeBiome, mask);
    } else if (sculptKind() === 'holes') {
      const cut = !modifiers.shift;
      changed = applyHoles(field, at, radius, cut, state.brush.holeFloor, mask.cell);
    } else if (sculptKind() === 'stamp') {
      changed = pressStamp(at, mask);
    } else {
      const brush: Brush = {
        kind: sculptKind() as Brush['kind'],
        radius,
        strength,
        falloff,
        target: flattenTarget,
      };
      changed = applyBrush(field, brush, at, dt, mask.vertex);
    }
    return changed;
  };

  const step = () => {
    if (!stroking || disposed) return;
    const stepStart = perfNow();
    // The frame's own timestamp can precede the press, so time steps on one clock.
    const now = performance.now();
    const dt = Math.min(MAX_STEP_SECONDS, Math.max(0, now - lastFrame) / 1000);
    lastFrame = now;
    if (field && hit) {
      // A fast drag moves the pointer several brush widths a frame: lay the brush down
      // along the way, so the stroke stays one line instead of a row of dabs. Stamps keep
      // their own spacing; scatter dabs half a brush width apart.
      const spreads = strokeLocks || strokeMode !== 'sculpt' || sculptKind() !== 'stamp';
      const from = spreads && lastApplied ? lastApplied : hit;
      const spacing = Math.max(
        field.cellSize,
        state.brush.radius * (strokeMode === 'scatter' || strokeMode === 'biome' ? 0.5 : 0.25),
      );
      const steps = Math.min(
        MAX_SUBSTEPS,
        Math.max(1, Math.ceil(Math.hypot(hit.x - from.x, hit.z - from.z) / spacing)),
      );
      const changed = new Map<string, Coords>();
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const at = { x: from.x + (hit.x - from.x) * t, z: from.z + (hit.z - from.z) * t };
        for (const parcel of applyAt(at, dt / steps)) changed.set(parcelKey(parcel), parcel);
      }
      lastApplied = { x: hit.x, z: hit.z };
      const list = [...changed.values()];
      // Placing or erasing copies leaves the field as it was.
      const copiesOnly =
        strokeMode === 'scatter' && state.brush.scatterMode !== 'grass' && !strokeLocks;
      touch(list, !copiesOnly);
      for (const parcel of list) strokeDirty.set(parcelKey(parcel), parcel);
      if (strokeLocks || (strokeMode === 'scatter' && state.brush.scatterMode === 'grass')) {
        // Neither changes the ground's look; the grass appears when the stroke is saved.
      } else if (strokeMode !== 'scatter') {
        if (modelPreview()) queueModelPreview(list);
        else drawPreview(list);
        if (strokeMode === 'biome' && strokeInstanced && frameScatter.size > 0) {
          showLiveScatter(frameScatter.values());
        }
      } else if (list.length > 0) {
        if (strokeInstanced && frameScatter.size > 0) showLiveScatter(frameScatter.values());
        showCountsSoon();
      }
      frameScatter.clear();
      hit = { ...hit, y: field.sample(hit.x, hit.z) };
      drawCursor();
    }
    perfMeasure('step', stepStart);
    frame = requestAnimationFrame(step);
  };

  let flattenTarget: number | undefined;

  const endStroke = () => {
    if (!stroking) return;
    stroking = false;
    strokeStart = null;
    cancelAnimationFrame(frame);
    const parcels = [...strokeDirty.values()];
    strokeDirty.clear();
    const pairs = [...strokeScatter.values()];
    strokeScatter.clear();
    frameScatter.clear();
    const tooWide = strokeTooWide;
    strokeTooWide = null;
    if (parcels.length === 0) {
      if (tooWide && (strokeMode === 'scatter' || strokeMode === 'biome')) {
        setState({
          hint: `${tooWide.name} is too wide to stand here: a copy must stay inside the scene, and this one reaches ${tooWide.reach.toFixed(1)} m from its middle. Paint nearer the middle of the scene or lower its smallest size.`,
        });
      }
      return;
    }
    // Scatter, grass and locks leave the ground's models as they are.
    const keepsGround = strokeMode === 'scatter' || strokeLocks;
    const grass = strokeMode === 'scatter' && state.brush.scatterMode === 'grass';
    const releasedAt = perfNow();
    const biome = strokeMode === 'biome';
    const scatterModels = new Map<string, Set<number>>();
    for (const { parcel, index } of pairs) {
      const key = parcelKey(parcel);
      scatterModels.set(key, (scatterModels.get(key) ?? new Set()).add(index));
    }
    const liveKeys = pairs
      .map(
        ({ parcel, index }) =>
          settings.scatter[index] && scatterKey(parcel, settings.scatter[index].id),
      )
      .filter((key): key is string => !!key && liveScatter.has(key));
    const what: SaveWhat = keepsGround
      ? {
          ground: false,
          source: grass || strokeLocks,
          water: false,
          scatter: !grass && !strokeLocks,
          ...(!grass && !strokeLocks ? { scatterModels } : {}),
        }
      : {};
    // Frozen now: the creator may start the next stroke before this one is saved.
    const snapshot = field && root !== null ? snapshotSave(parcels, what) : undefined;
    void enqueue(async () => {
      const saved = await saveParcels(parcels, what, snapshot);
      if (modelPreview() && !keepsGround) modelDirty.clear();
      await commit(saved);
      if (liveKeys.length > 0) handOverScatter(liveKeys);
      if (keepsGround) showLists();
      else if (modelPreview()) await endModelPreview();
      else handOver(parcels);
      if (biome) showLists();
      perfMeasure('save', releasedAt);
    });
  };

  /** The models the scatter brush places or erases. */
  const brushModels = () => {
    const mix = state.brush.mix.filter(i => settings.scatter[i]);
    if (mix.length > 0) return mix;
    return settings.scatter[state.brush.model] ? [state.brush.model] : [];
  };

  /** The image of a stamp, or null while a creator's stamp is still being read. */
  const stampImage = (id: string): GreyImage | null =>
    isPresetStamp(id) ? presetStamp(id) : (stampImages.get(id) ?? null);

  /** Press the stamp where the pointer is, at most once a brush width along a drag. */
  const pressStamp = (at: { x: number; z: number }, mask: StrokeMask): Coords[] => {
    if (!field) return [];
    const b = state.brush;
    if (lastStamp && Math.hypot(at.x - lastStamp.x, at.z - lastStamp.z) < b.radius * 2) return [];
    lastStamp = { x: at.x, z: at.z };
    const image = stampImage(b.stamp);
    if (!image) {
      setState({ hint: 'That stamp’s image could not be read.' });
      return [];
    }
    const turn = b.stampRotation + (random() - 0.5) * 2 * b.rotationJitter;
    const size = b.radius * (1 + (random() - 0.5) * 2 * b.sizeJitter);
    let mode = b.stampMode;
    if (modifiers.shift && mode === 'raise') mode = 'lower';
    else if (modifiers.shift && mode === 'lower') mode = 'raise';
    return applyStamp(
      field,
      {
        image,
        center: at,
        radius: Math.max(MIN_BRUSH_RADIUS, size),
        rotation: (turn * Math.PI) / 180,
        height: b.stampHeight,
        mode,
        base: stampBase,
      },
      mask.vertex,
    );
  };

  /** A point kept on the line the axis lock draws through the stroke's start. */
  const onAxis = (point: { x: number; y: number; z: number }) => {
    const axis = state.brush.axis;
    if (!field || !strokeStart || axis === 'free') return point;
    const x = axis === 'x' ? point.x : strokeStart.x;
    const z = axis === 'z' ? point.z : strokeStart.z;
    return { x, y: field.sample(x, z), z };
  };

  /** The axis lock's guide line, through the stroke's start or the pointer. */
  const axisGuide = (): ToolOverlayShape[] => {
    const through = strokeStart ?? hit;
    if (!field || !through) return [];
    const points = [];
    for (let i = -16; i <= 16; i++) {
      const d = (i / 16) * GUIDE_REACH;
      const x = state.brush.axis === 'x' ? through.x + d : through.x;
      const z = state.brush.axis === 'z' ? through.z + d : through.z;
      if (!field.containsPoint(x, z)) continue;
      points.push({ x, y: field.sample(x, z) + 0.06, z });
    }
    return points.length > 1 ? [{ kind: 'polyline', points, color: TARGET_COLOR }] : [];
  };

  /** What the readout says about a point: height, slope and the layer drawn there. */
  const readoutAt = (point: { x: number; y: number; z: number }) => {
    if (!field) return null;
    const col = Math.min(
      field.cellColumns - 1,
      Math.max(0, Math.floor((point.x - field.xOf(0)) / field.cellSize)),
    );
    const row = Math.min(
      field.cellRows - 1,
      Math.max(0, Math.floor((point.z - field.zOf(0)) / field.cellSize)),
    );
    const layer = effectiveLayerAt(field, settings.layers, col, row);
    const hole = field.hasFlagAt(point.x, point.z, CELL_HOLE);
    return {
      height: Math.round(point.y * 100) / 100,
      slope: Math.round(slopeAt(field, point.x, point.z)),
      layer: hole ? 'Hole' : (settings.layers[layer]?.name ?? ''),
    };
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
    touch(parcels);
    if (parcels.length === 0) return;
    if (!modelPreview()) drawPreview(parcels);
    void enqueue(async () => {
      await commit(await saveParcels(parcels));
      if (!modelPreview()) handOver(parcels);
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
        style: state.brush.waterStyle,
      };
      settings = { ...settings, water: [...settings.water, body] };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      const ecs: EcsEdit[] = [];
      await saveWater([body], root, files, ecs);
      await saveAroundWater([body], files, ecs);
      await commit({ files, ecs });
      showLists();
    });
  };

  const isRamp = () => state.mode === 'sculpt' && state.brush.kind === 'ramp';

  /** Where a stroke first meets the ground: its axis lock, stamp and Flatten heights start there. */
  const beginStrokeAt = (point: { x: number; y: number; z: number }) => {
    strokeStart = point;
    stampBase = point.y;
    flattenTarget = state.flattenHeight ?? point.y;
  };

  const onPointer = (event: ToolPointerEvent) => {
    if (!field || state.status !== 'ready') return;
    modifiers = event.modifiers;
    const point = raycastTerrain(field, event.ray);
    if (adjust) {
      if (point && event.phase === 'move') adjustTo(point);
      return;
    }
    if (event.phase === 'leave') {
      hit = null;
      endStroke();
      drawCursor();
      return;
    }
    // A stroke pressed off the ground starts where the pointer first reaches it.
    if (point && stroking && !strokeStart) beginStrokeAt(point);
    hit = point && stroking ? onAxis(point) : point;
    if (state.showReadout) {
      const readout = hit ? readoutAt(hit) : null;
      const same =
        readout && state.readout
          ? readout.height === state.readout.height &&
            readout.slope === state.readout.slope &&
            readout.layer === state.readout.layer
          : readout === state.readout;
      if (!same) setState({ readout });
    }
    drawCursor();
    if (event.phase === 'move') warmWater();
    if (state.mode === 'generate' || state.generating) return;
    if (event.phase === 'down' && event.button === 0) {
      if (state.hint) setState({ hint: null });
      // Picking, water and a ramp's ends need the ground under the press; a stroke doesn't.
      const aimed = event.modifiers.alt || state.mode === 'water' || isRamp();
      if (!point && aimed) return;
      if (point && event.modifiers.alt) {
        pick(point);
        drawCursor();
        return;
      }
      if (point && state.mode === 'water') {
        addWaterAt(point);
        return;
      }
      if (point && isRamp()) {
        rampClick(point);
        drawCursor();
        return;
      }
      const locks = state.brush.lockPaint;
      const grass = state.mode === 'scatter' && state.brush.scatterMode === 'grass';
      if (!locks && !grass && state.mode === 'scatter' && brushModels().length === 0) {
        setState({ hint: 'Add a model to scatter first.' });
        return;
      }
      let biome: typeof strokeBiome = null;
      if (!locks && state.mode === 'biome') {
        biome = biomeSetup(state.brush.biome);
        if (!biome) {
          setState({ hint: 'Getting the biome ready…' });
          void session.perform({ type: 'prepareBiome', biome: state.brush.biome });
          return;
        }
      }
      strokeInstanced = false;
      strokeBiome = biome;
      if (biome && biome.picks.length > 0) {
        const indices = biome.picks.map(p => p.index);
        for (const index of indices) void scatterSource(settings.scatter[index]);
        strokeInstanced = !!ctx.surface?.instancing && !!ctx.surface.setInstances;
        if (strokeInstanced) warmScatterModels(indices);
        scatterCarry = 1;
      }
      if (!locks && !grass && state.mode === 'scatter') {
        for (const index of brushModels()) void scatterSource(settings.scatter[index]);
        strokeInstanced = !!ctx.surface?.instancing && !!ctx.surface.setInstances;
        if (strokeInstanced) warmScatterModels(brushModels());
        // The press itself places a copy at once; holding on fills in.
        scatterCarry = 1;
      }
      stroking = true;
      strokeMode = state.mode;
      strokeLocks = locks;
      strokeStart = null;
      lastStamp = null;
      // Masks follow the ground as the stroke found it, so a stroke can't fight itself.
      const tab = state.mode as MaskTab;
      const mask = locks ? NO_MASK : (state.masks[tab] ?? NO_MASK);
      strokeMasks = strokeMask(field, mask, mask.layers ? bakedNow().paint : field.paint);
      strokeWet = null;
      lastApplied = null;
      flattenTarget = undefined;
      if (point) beginStrokeAt(point);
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

  const adjustTo = (point: { x: number; z: number }) => {
    if (!adjust) return;
    const distance = Math.hypot(point.x - adjust.center.x, point.z - adjust.center.z);
    const next =
      adjust.kind === 'size'
        ? { radius: clampRadius(distance) }
        : { strength: clampStrength(distance / Math.max(state.brush.radius, MIN_BRUSH_RADIUS)) };
    setState({ brush: { ...state.brush, ...next } });
    drawCursor();
  };

  const endAdjust = () => {
    if (!adjust) return false;
    adjust = null;
    setState({ adjusting: null });
    drawCursor();
    return true;
  };

  /**
   * Keys over the viewport: `[` `]` size, Shift+`[` `]` strength, B held size and Shift+B
   * held strength, 1–9 pick, Esc cancels.
   */
  const onKey = (event: ToolKeyEvent) => {
    if (state.status !== 'ready') return false;
    const brushKey = event.key === 'b' || event.key === 'B';
    if (event.phase === 'up') return brushKey ? endAdjust() : false;
    if (brushKey && !event.modifiers.ctrl && !event.modifiers.alt) {
      const brushes =
        state.mode === 'sculpt' ||
        state.mode === 'paint' ||
        state.mode === 'scatter' ||
        state.mode === 'biome';
      if (!brushes || stroking || !hit || adjust) return false;
      const kind = event.modifiers.shift ? 'strength' : 'size';
      adjust = { kind, center: hit };
      setState({ adjusting: kind });
      drawCursor();
      return true;
    }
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
    const plain = !event.modifiers.ctrl && !event.modifiers.alt;
    const key = event.key.toLowerCase();
    if (
      plain &&
      (key === 'x' || key === 'z') &&
      state.mode !== 'water' &&
      state.mode !== 'generate'
    ) {
      setState({ brush: { ...brush, axis: brush.axis === key ? 'free' : key } });
      drawCursor();
      return true;
    }
    if (plain && key === 'l' && state.mode !== 'water' && state.mode !== 'generate') {
      setState({ brush: { ...brush, lockPaint: !brush.lockPaint } });
      drawCursor();
      return true;
    }
    if (plain && event.key === '0' && state.mode === 'paint') {
      setState({ brush: { ...brush, paintMode: 'texture', layer: AUTO_LAYER } });
      drawCursor();
      return true;
    }
    const digit = Number(event.key);
    if (!Number.isInteger(digit) || digit < 1 || !plain) {
      return false;
    }
    if (state.mode === 'sculpt' && digit <= SCULPT_KINDS.length) {
      setState({ brush: { ...brush, kind: SCULPT_KINDS[digit - 1] }, rampStart: null });
    } else if (state.mode === 'paint' && digit <= settings.layers.length) {
      setState({ brush: { ...brush, layer: digit - 1 } });
    } else if (state.mode === 'scatter' && digit <= settings.scatter.length) {
      setState({ brush: { ...brush, model: digit - 1 } });
    } else if (state.mode === 'biome' && digit <= BIOMES.length) {
      void session.perform({ type: 'prepareBiome', biome: BIOMES[digit - 1].id });
    } else {
      return false;
    }
    drawCursor();
    return true;
  };

  const unsubscribePointer = ctx.surface?.onPointer(onPointer);
  const unsubscribeKeys = ctx.surface?.onKey?.(onKey);
  ctx.surface?.capturePointer(true);

  // An undo or redo that changed no model reaches no component: read terrain.json again.
  // A stroke under way saves over it anyway, and the next undo or redo looks again.
  const unsubscribeHistory = ctx.scene.onHistory(() => {
    if (disposed || stroking) return;
    void enqueue(async () => {
      if (disposed || stroking || settingsText === null) return;
      if (textOf(await ctx.files.read(SETTINGS_PATH)) !== settingsText) await loadOrFail();
    });
  });

  const unsubscribeScene = ctx.scene.onChange([GLTF], () => {
    if (stroking || disposed) return;
    void (async () => {
      const current = bakedSignature(await readBaked());
      const unchanged =
        current ===
        bakedSignature({
          ground: chunks,
          scatter: scatterEntities,
          water: waterEntities,
          grass: grassEntities,
        });
      if (!unchanged) await enqueue(loadOrFail); // undo, redo, or an edit from elsewhere
    })().catch(e => setState({ error: e instanceof Error ? e.message : String(e) }));
  });

  /** A scatter model read from its file, with the settings a new one starts with. */
  const newScatterModel = async (
    src: string,
    name: string,
    others: ScatterModel[] = settings.scatter,
  ): Promise<ScatterModel> => {
    scatterSources.delete(src);
    const read = await scatterSource({ src } as ScatterModel);
    return {
      ...NEW_SCATTER_MODEL,
      id: freshId(
        name,
        others.map(m => m.id),
      ),
      name,
      src,
      triangles: read.triangles,
    };
  };

  /**
   * What a biome stroke paints with, from the terrain as it is: the biome's layer, the
   * models of it the terrain has with the biome's weights, and whether it grows grass.
   * Null until its layer is there; `complete` once every model is too.
   */
  const biomeSetup = (id: BiomeId) => {
    const biome = biomeById(id);
    const texture = BUILTIN_TEXTURES.find(b => b.id === biome.texture);
    const layer = settings.layers.findIndex(l => l.texture === texture?.texture);
    if (layer < 0) return null;
    const picks = biome.models
      .map(({ name, weight }) => ({
        index: settings.scatter.findIndex(m => m.name === name),
        weight,
      }))
      .filter(p => p.index >= 0);
    return { layer, picks, grass: biome.grass, complete: picks.length === biome.models.length };
  };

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
        // The island's sea, flooding from the lowest ground around it.
        const shore = made.sea !== undefined ? lowestPoint(field) : null;
        if (made.sea !== undefined && shore) {
          // Coloured by depth, so the shallows by the shore show lighter than the open sea.
          water.push({
            id: 'sea',
            ...shore,
            level: Math.round(made.sea * 100) / 100,
            style: 'tropical',
            shallow: [...WATER_DEPTH_COLOURS.tropical.shallow],
            deep: [...WATER_DEPTH_COLOURS.tropical.deep],
            depthRange: DEFAULT_DEPTH_RANGE,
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
      for (const [key, grown] of grassEntities) {
        if (!wanted.has(key)) ecs.push({ op: 'removeEntity', entity: grown.entity });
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
      touchAll();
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
      const { texture, bytes } = await layerImage(layer.id, image);
      if (texture === layer.texture) return;
      settings = {
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? { ...l, texture } : l)),
      };
      if (bytes) pendingTextures[texture] = bytes;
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
    async addLayer(choice?: LayerTexture) {
      if (!canAddLayer(settings.layers)) return;
      const id = newLayerId(settings.layers);
      let texture: string;
      let name = `Layer ${settings.layers.length + 1}`;
      if (choice && !('builtin' in choice)) {
        const image = await layerImage(id, choice);
        texture = image.texture;
        if (image.bytes) pendingTextures[texture] = image.bytes;
        name = cleanLayerName(image.name.replace(/\.[^.]+$/, '')) ?? name;
      } else {
        // The texture asked for, or a starter texture no layer shows yet.
        const builtin = choice
          ? BUILTIN_TEXTURES.find(b => b.id === choice.builtin)
          : STARTER_LAYERS.find(s => !settings.layers.some(l => l.texture === s.texture));
        const starter = builtin ?? STARTER_LAYERS[0];
        texture = starter.texture;
        if (choice) name = starter.name;
      }
      const added: PaintLayer = { id, name, texture, edge: DEFAULT_LAYER_EDGE };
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
      touchAll();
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
      touch(parcels);
      if (!modelPreview()) drawPreview(parcels);
      await commit(await saveParcels(parcels));
      if (!modelPreview()) handOver(parcels);
    },
    setMode(mode: TerrainMode) {
      if (mode === state.mode) return;
      endStroke();
      adjust = null;
      setState({ mode, rampStart: null, hint: null, adjusting: null });
      drawCursor();
    },
    async previewGenerate(recipe: GenerateRecipe) {
      if (!field) return;
      generateBackup ??= { heights: field.heights.slice(), paint: field.paint.slice() };
      field.heights.set(generateBackup.heights);
      field.paint.set(generateBackup.paint);
      touchAll();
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
      if (modelPreview()) queueModelPreview(parcels);
      else drawPreview(parcels);
    },
    async applyGenerate() {
      if (!field || !generateBackup) return;
      generateBackup = null;
      const parcels = field.layout.parcels.filter(p => chunks.has(parcelKey(p)));
      const saved = await saveParcels(parcels);
      if (modelPreview()) modelDirty.clear();
      await commit(saved);
      hideForGenerate(false);
      setState({ generating: false, generatePicture: null });
      if (modelPreview()) await endModelPreview();
      else handOver(parcels);
      showLists();
    },
    async cancelGenerate() {
      if (!field || !generateBackup) return;
      field.heights.set(generateBackup.heights);
      field.paint.set(generateBackup.paint);
      touchAll();
      generateBackup = null;
      hideForGenerate(false);
      setState({ generating: false, generatePicture: null });
      if (modelPreview()) await endModelPreview();
      else clearPreviews();
    },
    async raiseBase(amount: number, moveItems: boolean) {
      if (!field || root === null || amount === 0) return;
      const parcels = raiseAll(field, amount);
      touch(parcels);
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
      if (!modelPreview()) drawPreview(parcels);
      await commit(saved);
      if (!modelPreview()) handOver(parcels);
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
    async setWater(
      id: string,
      level?: number,
      style?: WaterStyle,
      depth?: Extract<TerrainAction, { type: 'setWater' }>['depth'],
    ) {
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
      // A new style brings its own depth colours; the old style's would make it look the same.
      if (style && style !== body.style && next.shallow && next.deep && depth === undefined) {
        next.shallow = [...WATER_DEPTH_COLOURS[style].shallow];
        next.deep = [...WATER_DEPTH_COLOURS[style].deep];
      }
      if (depth === null) {
        delete next.shallow;
        delete next.deep;
        delete next.depthRange;
      } else if (depth) {
        next.shallow = depth.shallow;
        next.deep = depth.deep;
        next.depthRange =
          Math.round(Math.min(MAX_DEPTH_RANGE, Math.max(0.1, depth.range)) * 10) / 10;
      }
      if (JSON.stringify(next) === JSON.stringify(body)) return;
      settings = { ...settings, water: settings.water.map(w => (w.id === id ? next : w)) };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      const ecs: EcsEdit[] = [];
      await saveWater([next], root, files, ecs);
      if (next.level !== body.level) await saveAroundWater([body, next], files, ecs);
      await commit({ files, ecs });
      showLists();
    },
    async removeWater(id: string) {
      const body = settings.water.find(w => w.id === id);
      if (!body) return;
      settings = { ...settings, water: settings.water.filter(w => w.id !== id) };
      const ecs: EcsEdit[] = [];
      const existing = waterEntities.get(id);
      if (existing) {
        ecs.push({ op: 'removeEntity', entity: existing.entity });
        waterEntities.delete(id);
      }
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      await saveAroundWater([body], files, ecs);
      await commit({ files, ecs });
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
      const model = await newScatterModel(src, name);
      settings = { ...settings, scatter: [...settings.scatter, model] };
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
      setState({ brush: { ...state.brush, model: settings.scatter.length - 1 } });
      showLists();
    },
    /**
     * Bring a biome's texture layer and models into the terrain, once, as one step; the
     * biome brush's strokes then only paint with them.
     */
    async prepareBiome(id: BiomeId) {
      const biome = biomeById(id);
      setState({ brush: { ...state.brush, biome: id } });
      if (biomeSetup(id)?.complete) return;
      const texture = BUILTIN_TEXTURES.find(b => b.id === biome.texture)!;
      let next = settings;
      const notes: string[] = [];
      if (!next.layers.some(l => l.texture === texture.texture)) {
        if (!canAddLayer(next.layers)) {
          throw new Error(
            `This terrain has its most layers. Remove one to paint the ${biome.label.toLowerCase()} biome.`,
          );
        }
        const layer: PaintLayer = {
          id: newLayerId(next.layers),
          name: texture.name,
          texture: texture.texture,
          edge: DEFAULT_LAYER_EDGE,
        };
        next = { ...next, layers: [...next.layers, layer] };
      }
      if (ctx.catalog && !state.catalogModels) {
        try {
          setState({ catalogModels: await ctx.catalog.models('nature') });
        } catch {
          setState({ catalogModels: [] });
        }
      }
      const scatter = [...next.scatter];
      for (const { name } of biome.models) {
        if (scatter.some(m => m.name === name)) continue;
        const item = state.catalogModels?.find(m => m.name === name);
        if (!item || !ctx.catalog) {
          notes.push(name);
          continue;
        }
        if (scatter.length >= MAX_SCATTER_MODELS) {
          notes.push(name);
          continue;
        }
        const src = await ctx.catalog.importModel(item.id);
        const existing = scatter.findIndex(m => m.src === src);
        if (existing >= 0) continue;
        scatter.push(await newScatterModel(src, name, scatter));
      }
      next = { ...next, scatter };
      const layerId = next.layers.find(l => l.texture === texture.texture)!.id;
      if (biome.grass && next.grass.layers.length > 0 && !next.grass.layers.includes(layerId)) {
        next = { ...next, grass: { ...next.grass, layers: [...next.grass.layers, layerId] } };
      }
      settings = next;
      await loadLayers();
      await commit({
        files: { ...takePendingTextures(), [SETTINGS_PATH]: encodeSettings(settings) },
      });
      showLists();
      if (notes.length > 0) {
        setState({
          hint: `The ${biome.label.toLowerCase()} biome paints without ${notes.join(', ')}: ${
            ctx.catalog
              ? 'the terrain has its most models or the asset packs lack them'
              : 'the asset packs are not available here'
          }.`,
        });
      }
    },
    async setScatterModel(index: number, patch: Partial<Pick<ScatterModel, ScatterPatchKey>>) {
      const model = settings.scatter[index];
      if (!model) return;
      const next = { ...model, ...patch };
      next.scaleMax = Math.max(next.scaleMin, next.scaleMax);
      next.turnMax = Math.min(360, Math.max(0, next.turnMax));
      next.tiltMax = Math.min(MAX_SCATTER_TILT, Math.max(0, next.tiltMax));
      next.weight = Math.min(10, Math.max(0.1, next.weight));
      settings = { ...settings, scatter: settings.scatter.map((m, i) => (i === index ? next : m)) };
      const files: Record<string, Uint8Array> = { [SETTINGS_PATH]: encodeSettings(settings) };
      const ecs: EcsEdit[] = [];
      // Leaning changes how the placed copies stand, avoiding water which of them show;
      // density and scale change only the next ones.
      const restands =
        (patch.lean !== undefined && patch.lean !== model.lean) ||
        (patch.water !== undefined && patch.water !== model.water);
      if (restands && field && root !== null) {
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
      setState({
        brush: {
          ...state.brush,
          mix: state.brush.mix.filter(i => i !== index).map(i => (i > index ? i - 1 : i)),
        },
      });
      showLists();
    },
    /** Save new settings and bake every parcel again with them, as one undo step. */
    async rebakeAll(next: TerrainSettings) {
      settings = next;
      showSettings();
      if (!field) {
        await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
        return;
      }
      const saved = await saveParcels(field.layout.parcels);
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
      await loadLayers();
      summarize(await ctx.scene.layout());
      showAnalysis();
    },
    async setLayer(index: number, patch: LayerPatch) {
      const layer = settings.layers[index];
      if (!layer) return;
      const next: PaintLayer = { ...layer };
      if (patch.rule === null) delete next.rule;
      else if (patch.rule) {
        const clamp = (v: number, hi: number) =>
          Math.round(Math.min(hi, Math.max(0, v)) * 100) / 100;
        const rule = {
          slopeMin: clamp(patch.rule.slopeMin, 90),
          slopeMax: clamp(patch.rule.slopeMax, 90),
          heightMin: clamp(patch.rule.heightMin, MAX_RULE_HEIGHT),
          heightMax: clamp(patch.rule.heightMax, MAX_RULE_HEIGHT),
        };
        rule.slopeMax = Math.max(rule.slopeMin, rule.slopeMax);
        rule.heightMax = Math.max(rule.heightMin, rule.heightMax);
        next.rule = rule;
      }
      if (patch.color === null) delete next.color;
      else if (patch.color)
        next.color = patch.color.map(c => Math.min(1, Math.max(0, c))) as [number, number, number];
      if (patch.roughness === null) delete next.roughness;
      else if (patch.roughness !== undefined)
        next.roughness = Math.min(1, Math.max(0, patch.roughness));
      if (patch.cover === null) delete next.cover;
      else if (patch.cover) {
        next.cover = {
          depth: Math.min(MAX_COVER_DEPTH, Math.max(0, patch.cover.depth)),
          maxSlope: Math.min(90, Math.max(0, patch.cover.maxSlope)),
        };
      }
      if (JSON.stringify(next) === JSON.stringify(layer)) return;
      await actions.rebakeAll({
        ...settings,
        layers: settings.layers.map((l, i) => (i === index ? next : l)),
      });
    },
    async addWetCopy(index: number) {
      const layer = settings.layers[index];
      if (!layer || !canAddLayer(settings.layers)) return;
      const color = layer.color ?? [1, 1, 1];
      const wet: PaintLayer = {
        id: newLayerId(settings.layers),
        name: cleanLayerName(`${layer.name} wet`) ?? 'Wet',
        texture: layer.texture,
        edge: layer.edge,
        color: color.map(c => Math.round(c * 0.55 * 100) / 100) as [number, number, number],
        roughness: 0.3,
      };
      settings = { ...settings, layers: [...settings.layers, wet] };
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
      await loadLayers();
      setState({
        brush: { ...state.brush, paintMode: 'texture', layer: settings.layers.length - 1 },
      });
    },
    /**
     * Turn a layer into one of the cover presets (its texture, depth and slope), or take
     * its cover away, in one rebake: one undo step.
     */
    async setLayerCover(index: number, presetId: string | null) {
      const layer = settings.layers[index];
      if (!layer) return;
      const next: PaintLayer = { ...layer };
      if (presetId === null) {
        delete next.cover;
      } else {
        const preset = COVER_PRESETS.find(p => p.id === presetId);
        if (!preset) return;
        const wasPreset = COVER_PRESETS.find(p => p.texture === layer.texture);
        next.cover = { ...preset.cover };
        next.texture = preset.texture;
        if (!layer.rule || wasPreset) next.rule = { ...preset.rule };
        if (!wasPreset || layer.name === wasPreset.name) next.name = preset.name;
      }
      if (JSON.stringify(next) === JSON.stringify(layer)) return;
      settings = { ...settings, layers: settings.layers.map((l, i) => (i === index ? next : l)) };
      await loadLayers(); // reads the preset's texture for the bake to write
      await actions.rebakeAll(settings);
    },
    /** Paint a layer wherever a greyscale image is light enough: one undo step. */
    async paintLayerFromImage(
      index: number,
      image: GreyImage,
      fit: 'stretch' | 'crop',
      threshold: number,
    ) {
      if (!field || !settings.layers[index]) return;
      const changed = paintFromImage(field, index, {
        image,
        fit,
        threshold: Math.min(1, Math.max(0, threshold)),
      });
      if (changed.length === 0) {
        setState({ hint: 'No ground was light enough in the image to paint.' });
        return;
      }
      touchAll();
      const saved = await saveParcels(changed);
      await commit({ files: saved.files, ecs: saved.ecs });
      showAnalysis();
    },
    async addCoverLayer(presetId: string) {
      const preset = COVER_PRESETS.find(p => p.id === presetId);
      if (!preset || !canAddLayer(settings.layers)) return;
      const added: PaintLayer = {
        id: newLayerId(settings.layers),
        name: preset.name,
        texture: preset.texture,
        edge: DEFAULT_LAYER_EDGE,
        rule: preset.rule,
        cover: preset.cover,
      };
      settings = { ...settings, layers: [...settings.layers, added] };
      await loadLayers(); // reads the preset's texture for the bake to write
      await actions.rebakeAll(settings);
    },
    async setLook(
      patch: Partial<
        Pick<TerrainSettings, 'variation' | 'cliffProjection' | 'breakUpRepeats' | 'holeWall'>
      >,
    ) {
      const next = { ...settings, ...patch };
      next.holeWall = Math.round(Math.min(MAX_HOLE_WALL, Math.max(0, next.holeWall)) * 10) / 10;
      next.variation = {
        strength: Math.min(1, Math.max(0, next.variation.strength)),
        size: Math.min(64, Math.max(4, next.variation.size)),
      };
      if (
        next.holeWall === settings.holeWall &&
        next.cliffProjection === settings.cliffProjection &&
        next.breakUpRepeats === settings.breakUpRepeats &&
        next.variation.strength === settings.variation.strength &&
        next.variation.size === settings.variation.size
      )
        return;
      await actions.rebakeAll(next);
    },
    async setGrass(patch: Partial<GrassSettings>) {
      const grass = { ...settings.grass, ...patch };
      grass.budget = Math.round(Math.min(MAX_GRASS_BUDGET, Math.max(0, grass.budget)));
      grass.height = Math.round(Math.min(2, Math.max(0.1, grass.height)) * 100) / 100;
      grass.layers = grass.layers.filter(id => settings.layers.some(l => l.id === id));
      if (grass.layerColors) {
        const kept = Object.entries(grass.layerColors).filter(([id]) =>
          settings.layers.some(l => l.id === id),
        );
        if (kept.length) grass.layerColors = Object.fromEntries(kept);
        else delete grass.layerColors;
      }
      if (JSON.stringify(grass) === JSON.stringify(settings.grass)) return;
      settings = { ...settings, grass };
      showSettings();
      if (!field) {
        await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
        return;
      }
      const saved = await saveParcels(field.layout.parcels, {
        ground: false,
        water: false,
        scatter: false,
      });
      await commit({
        files: { ...saved.files, [SETTINGS_PATH]: encodeSettings(settings) },
        ecs: saved.ecs,
      });
    },
    async addStamp(name: string, bytes: Uint8Array) {
      const image = await readHeightmap(bytes, name);
      if (image.width > MAX_STAMP_SIDE || image.height > MAX_STAMP_SIDE) {
        throw new Error(`A stamp image is at most ${MAX_STAMP_SIDE} pixels a side.`);
      }
      const id = freshId(name, [
        ...STAMP_PRESETS.map(p => p.id),
        ...settings.stamps.map(st => st.id),
      ]);
      const extension = /\.jpe?g$/i.test(name) ? 'jpg' : 'png';
      const src = `${SOURCE_DIR}/stamps/${id}.${extension}`;
      stampImages.set(id, image);
      settings = {
        ...settings,
        stamps: [...settings.stamps, { id, name: name.replace(/\.[a-z0-9]+$/i, ''), src }],
      };
      await commit({ files: { [src]: bytes, [SETTINGS_PATH]: encodeSettings(settings) } });
      showSettings();
      setState({ brush: { ...state.brush, kind: 'stamp', stamp: id } });
    },
    async removeStamp(id: string) {
      if (!settings.stamps.some(st => st.id === id)) return;
      // The image stays in the source folder, so an undo finds it again.
      settings = { ...settings, stamps: settings.stamps.filter(st => st.id !== id) };
      await commit({ files: { [SETTINGS_PATH]: encodeSettings(settings) } });
      showSettings();
      if (state.brush.stamp === id) setState({ brush: { ...state.brush, stamp: 'hill' } });
    },
    async exportHeightmap() {
      if (!field) return;
      const { bytes, high } = await exportHeightmap(field);
      // A copy beside the terrain's sources, in case the editor can't offer a download.
      const path = `${SOURCE_DIR}/heightmap.png`;
      await ctx.files.writeUntracked({ [path]: bytes });
      if (typeof document !== 'undefined') {
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'heightmap.png';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
      setState({
        hint: `Exported heightmap.png: black is 0 m, white ${high} m. A copy is in ${path}.`,
      });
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
      // A hint answers the action before; the creator's next one makes it stale. An action
      // that has something to say sets its own hint after this.
      if (state.hint && !PASSIVE_ACTIONS.has(action.type)) setState({ hint: null });
      switch (action.type) {
        case 'setBrush':
          setState({
            brush: { ...state.brush, ...action.brush },
            rampStart: action.brush.kind ? null : state.rampStart,
          });
          if (action.brush.model !== undefined || action.brush.mix !== undefined) warmBrush();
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
          return enqueue(
            layerEdit(() => actions.setWater(action.id, action.level, action.style, action.depth)),
          );
        case 'removeWater':
          return enqueue(layerEdit(() => actions.removeWater(action.id)));
        case 'listModels':
          return enqueue(actions.listModels);
        case 'addScatterModel':
          return enqueue(layerEdit(() => actions.addScatterModel(action.source)));
        case 'prepareBiome':
          return enqueue(layerEdit(() => actions.prepareBiome(action.biome)));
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
          return enqueue(layerEdit(() => actions.addLayer(action.texture)));
        case 'removeLayer':
          return enqueue(layerEdit(() => actions.removeLayer(action.index)));
        case 'setMask':
          setState({
            masks: { ...state.masks, [action.tab]: { ...state.masks[action.tab], ...action.mask } },
          });
          return;
        case 'setView':
          setState({
            analysis: { ...state.analysis, ...action.analysis },
            showReadout: action.showReadout ?? state.showReadout,
            readout: (action.showReadout ?? state.showReadout) ? state.readout : null,
          });
          if (action.analysis) showAnalysis();
          return;
        case 'setLayer':
          return enqueue(layerEdit(() => actions.setLayer(action.index, action.patch)));
        case 'addWetCopy':
          return enqueue(layerEdit(() => actions.addWetCopy(action.index)));
        case 'addCoverLayer':
          return enqueue(layerEdit(() => actions.addCoverLayer(action.preset)));
        case 'setLayerCover':
          return enqueue(layerEdit(() => actions.setLayerCover(action.index, action.preset)));
        case 'paintLayerFromImage':
          return enqueue(
            layerEdit(() =>
              actions.paintLayerFromImage(action.index, action.image, action.fit, action.threshold),
            ),
          );
        case 'setLook':
          return enqueue(layerEdit(() => actions.setLook(action.patch)));
        case 'setGrass':
          return enqueue(layerEdit(() => actions.setGrass(action.patch)));
        case 'addStamp':
          return enqueue(() => actions.addStamp(action.name, action.bytes));
        case 'removeStamp':
          return enqueue(layerEdit(() => actions.removeStamp(action.id)));
        case 'exportHeightmap':
          return enqueue(actions.exportHeightmap);
      }
    },
    settled: () => queue,
    dispose() {
      if (closing) return closing;
      // A stroke still held is saved like a released one, and saves already queued finish:
      // closing the tool right after a stroke must not drop it.
      endStroke();
      stroking = false;
      cancelAnimationFrame(frame);
      unsubscribePointer?.();
      unsubscribeKeys?.();
      ctx.surface?.capturePointer(false);
      ctx.surface?.setOverlay('terrain:cursor', null);
      ctx.surface?.setOverlay('terrain:locks', null);
      for (const key of analysisShown) ctx.surface?.setPreviewMesh(`terrain-analysis:${key}`, null);
      analysisShown.clear();
      closing = queue.then(async () => {
        // Preview files are written outside the undo history: never leave them for a deploy.
        if (modelShown.size > 0 || previewFiles.size > 0) {
          await endModelPreview().catch(() => undefined);
        }
        disposed = true;
        engine.dispose();
        if (countsTimer) clearTimeout(countsTimer);
        if (wetWarm) clearTimeout(wetWarm);
        unsubscribeScene();
        unsubscribeHistory();
        clearPreviews();
        for (const id of warmModels.keys()) ctx.surface?.setInstances?.(`scatter-warm:${id}`, null);
        warmModels.clear();
        hideForGenerate(false);
        for (const entity of modelShown.values()) ctx.surface?.setPreviewModel?.(entity, null);
        modelShown.clear();
        for (const url of blobUrls.splice(0)) URL.revokeObjectURL(url);
        listeners.clear();
      });
      return closing;
    },
  };

  await enqueue(loadOrFail);
  perfMeasure('open', openedAt);
  void enqueue(sweepOrphans);
  return session;
}
