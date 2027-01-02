import type { ToolCatalogModel } from '../../types';
import type { CellSize, Coords, EdgeSettings } from '../field';
import { t } from '../../../i18n';
import { parcelKey } from '../field';
import type { FalloffKind, RampEnd } from '../brush';
import type { ChunkMesh } from '../mesh';
import type {
  ColorVariation,
  GrassSettings,
  LayerCover,
  LayerRule,
  MeshDetail,
  ScatterModel,
  TerrainSettings,
  WaterBody,
  WaterStyle,
} from '../codec';
import type { BrushMask } from '../masks';
import type { AnalysisView } from '../analysis';
import type { StampMode } from '../stamps';
import type { GreyImage } from '../generate';
import type { GenerateRecipe, HeightPicture, Preset } from '../generate';
import type { BiomeId } from '../biomes';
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
export const TRIANGLES_PER_PARCEL_BUDGET = 10_000;
/** How long a stroke's preview stays after saving, while the viewport loads the new models. */
export const PREVIEW_HANDOVER_MS = 700;
/** Shortest time between two updates of the panel's counts while a stroke runs. */
export const COUNTS_INTERVAL_MS = 250;
/** Seconds a held scatter brush takes to fill its circle to the models' density. */
export const SCATTER_FILL_SECONDS = 0.5;
/** Most brush applications one frame spreads along the pointer's path. */
export const MAX_SUBSTEPS = 8;
/** Longest brush step: a stall (a tab switch) must not dump seconds of brush at once. */
export const MAX_STEP_SECONDS = 0.25;
export const CURSOR_SEGMENTS = 48;
/** Shortest time between two model previews of a stroke, in a viewport that loads files. */
export const MODEL_PREVIEW_INTERVAL_MS = 150;

export const textOf = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : '');
export const newRevision = () => Math.random().toString(36).slice(2, 10);
export const CURSOR_COLOR: [number, number, number] = [1, 0.85, 0.3];

export type GltfValue = {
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

/**
 * A water body as the panel shows it; `empty` when nothing of it is drawn, because its level is
 * below the ground it was put on or, with `covered`, because other water lies over it.
 */
export type TerrainWaterView = WaterBody & { empty: boolean; covered: boolean };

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
  /**
   * What a click would do under the pointer in Water mode: the level it would fill to, and
   * whether that water is open (no hollow holds it, so it spreads to the scene's edge).
   */
  waterHover: { level: number; open: boolean } | null;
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
export const PASSIVE_ACTIONS = new Set<TerrainAction['type']>([
  'sync',
  'listModels',
  'listImages',
  'reload',
]);

export type ScatterPatchKey =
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

export const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
export const MODEL_FILE = /\.(glb|gltf)$/i;
export const INNER_RING_COLOR: [number, number, number] = [1, 0.85, 0.3].map(c => c * 0.6) as [
  number,
  number,
  number,
];
export const TARGET_COLOR: [number, number, number] = [0.35, 0.85, 1];
export const COPY_COLOR: [number, number, number] = [0.45, 1, 0.45];
export const LOCK_COLOR: [number, number, number] = [1, 0.25, 0.2];
/** Metres an axis guide reaches either way. */
export const GUIDE_REACH = 40;
export const RUNOFF_COLOR: [number, number, number] = [1, 0.4, 0.3];
/** How far over the water the hover outline is drawn, so the ground doesn't hide it. */
export const OUTLINE_LIFT = 0.03;
export const NO_TERRAIN_HINT = t(
  'This parcel has no terrain yet. Fit to the parcels to spread the terrain over it.',
);
/** Most copy markers the cursor draws. */
export const MAX_COPY_MARKERS = 150;
/** Sides of a copy marker: it is 30 cm wide, and there can be many. */
export const COPY_MARKER_SEGMENTS = 8;
/** Size steps of `[` and `]`. */
export const RADIUS_STEP = 1.2;
export const STRENGTH_STEP = 0.1;

/** Water and scatter draw no collider: walking through a bush or into a lake is fine. */
export const looksOnly = (src: string): GltfValue => ({
  src,
  visibleMeshesCollisionMask: 0,
  invisibleMeshesCollisionMask: 0,
});

export const atOrigin = (x: number, y: number, z: number) => ({
  position: { x, y, z },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
});

/** An id in `terrain.json` from a file or model name: `pine-tree`, `pine-tree-2`, … */
/** A quick fingerprint of the heights, to tell when a spill map no longer fits them. */
export function heightsHash(heights: Float32Array): number {
  const bits = new Uint32Array(heights.buffer, heights.byteOffset, heights.length);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bits.length; i++) hash = Math.imul(hash ^ bits[i], 0x01000193);
  return hash >>> 0;
}

export function freshId(name: string, taken: string[]): string {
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

export const scatterKey = (parcel: Coords, model: string) => `${parcelKey(parcel)}|${model}`;

/** Every chunk a terrain saves points its GltfContainer at one of its baked files. */
export const chunkValue = (src: string): GltfValue => ({
  src,
  visibleMeshesCollisionMask: 0,
  invisibleMeshesCollisionMask: 3, // CL_POINTER | CL_PHYSICS
});

export const mimeOf = (path: string) =>
  path.endsWith('.png') ? ('image/png' as const) : ('image/jpeg' as const);

/** A chunk mesh moved from its parcel's corner to scene space, for a viewport preview. */
export function inScene(mesh: ChunkMesh, origin: { x: number; z: number }): Float32Array {
  const positions = mesh.positions.slice();
  for (let v = 0; v < positions.length; v += 3) {
    positions[v] += origin.x;
    positions[v + 2] += origin.z;
  }
  return positions;
}
