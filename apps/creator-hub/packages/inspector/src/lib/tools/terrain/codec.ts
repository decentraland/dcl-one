import type { CellSize, Coords, EdgeSettings } from './field';
import {
  CELL_FLAGS,
  CELL_HAND,
  CELL_SIZES,
  NO_TINT,
  DEFAULT_CELL_SIZE,
  DEFAULT_EDGES,
  LEGACY_CELL_SIZE,
  MAX_PAINT_LAYERS,
  TerrainField,
  cellsPerParcel,
} from './field';
import { STARTER_LAYERS } from './layers';
import { CHUNK_DIR, SETTINGS_PATH, SOURCE_DIR, TEXTURE_DIR } from './paths';

/**
 * The terrain's files in the scene folder:
 *  - `assets/terrain/terrain.json`: the settings (`TerrainSettings`).
 *  - `assets/terrain/src/<x>_<y>.bin`: one parcel's heights and paint (`encodeParcel`).
 *  - `assets/terrain/src/<x>_<y>.scatter.bin`: the copies scattered on it (`encodeScatter`).
 *  - `assets/terrain/chunks/<x>_<y>.<hash>.glb`: the ground baked from them.
 *  - `assets/terrain/chunks/scatter/<x>_<y>-<model>.<hash>.glb`: a parcel's copies of one model.
 *  - `assets/terrain/chunks/water-<id>.<hash>.glb`: a water body.
 *  - `assets/terrain/chunks/textures/<id>.<ext>`: the paint layers' tiled textures, and
 *    under `edges/` the copies their soft edges draw with. They sit beside the chunks so a
 *    model names them without `..`, which older Bevy builds can't resolve.
 *
 * Settings live in a file rather than an `inspector::` component because the data-layer
 * host bundled in older `sdk-commands` (the Bevy viewport's) keeps only the components it
 * knows when it saves the composite, and would drop a new one.
 */

export { TERRAIN_DIR, SETTINGS_PATH, SOURCE_DIR, CHUNK_DIR, TEXTURE_DIR } from './paths';

/** Where a layer lays itself down on cells nobody painted by hand. */
export type LayerRule = {
  /** Degrees; the cell's slope must lie between them. */
  slopeMin: number;
  slopeMax: number;
  /** Metres; the cell's height must lie between them. */
  heightMin: number;
  heightMax: number;
};

/** A layer that lies on the ground as a blanket, such as snow or sand. */
export type LayerCover = {
  /** Metres the ground rises where the layer lies on flat ground. */
  depth: number;
  /** Degrees; the blanket thins out to nothing at this slope. */
  maxSlope: number;
};

export type PaintLayer = {
  id: string;
  name: string;
  /** Scene path of the layer's tiled texture, under `TEXTURE_DIR`. */
  texture: string;
  /** Metres the layer frays into the cells around it; 0 keeps a sharp border. */
  edge: number;
  rule?: LayerRule;
  /** Linear RGB that multiplies the texture, e.g. darker for a wet look. */
  color?: [number, number, number];
  /** 0 (glossy) to 1 (matt, the default). */
  roughness?: number;
  cover?: LayerCover;
};

/** Large, soft patches of lighter and darker ground, so a texture's repeats don't show. */
export type ColorVariation = {
  /** 0 (off) to 1. */
  strength: number;
  /** Metres across one patch. */
  size: number;
};

/** Grass blades grown where the grass brush painted, on the chosen layers. */
export type GrassSettings = {
  /** Ids of the layers grass grows on; empty for every layer. */
  layers: string[];
  /** Metres. */
  height: number;
  /** Most triangles of grass on one parcel. */
  budget: number;
  /** Linear RGB of the blades, when they don't match the ground. */
  color: [number, number, number];
  /**
   * Blades take the colour of the ground they grow from (its texture and tint), so grass
   * on sand reads as dry grass rather than bright green. Off, every blade has `color`.
   */
  matchGround: boolean;
  /**
   * Linear RGB of the blades on one layer, by layer id, in place of `color`: grass on
   * different layers keeps its own colour.
   */
  layerColors?: Record<string, [number, number, number]>;
  /** Grow none under the water bodies. */
  avoidWater: boolean;
};

/** A creator's stamp image, kept with the source files. */
export type StampRef = { id: string; name: string; src: string };

/** How closely the baked ground follows the heights, which sets its triangle count. */
export type MeshDetail = 'exact' | 'balanced' | 'light';
export const MESH_DETAILS: MeshDetail[] = ['exact', 'balanced', 'light'];

/** A model the scatter brush places, and how. */
export type ScatterModel = {
  id: string;
  name: string;
  /** Scene path of the model, a `.glb` or `.gltf`. */
  src: string;
  /** Triangles in one copy. */
  triangles: number;
  /** Copies per 10 m² at full strength. */
  density: number;
  /** Random scale range, 1 = the model's own size. */
  scaleMin: number;
  scaleMax: number;
  /** Degrees: each copy turns to a random heading within ± half of this; 360 for any. */
  turnMax: number;
  /** Degrees: each copy leans a random way by up to this. */
  tiltMax: number;
  /** Tilt each copy with the slope under it. */
  lean: boolean;
  /** How often the brush picks this model among the ones it mixes. */
  weight: number;
  /** Where the copies may stand around the water bodies; others are placed and shown nowhere. */
  water: ScatterWater;
};

/**
 * Where a scatter model's copies go around water: `dry` ground only, `anywhere`, `shallow`
 * water only (on its bed), the `shore` (the waterline and the dry strip beside it), or
 * `floating` on the surface.
 */
export const SCATTER_WATER = ['dry', 'anywhere', 'shallow', 'shore', 'floating'] as const;
export type ScatterWater = (typeof SCATTER_WATER)[number];

export const WATER_STYLES = ['lake', 'tropical', 'swamp'] as const;
export type WaterStyle = (typeof WATER_STYLES)[number];

/** Water that fills the ground below `level` around a seed point. */
export type WaterBody = {
  id: string;
  x: number;
  z: number;
  level: number;
  style: WaterStyle;
  /** Linear RGBA at the shore and where the water is `depthRange` deep or more. */
  shallow?: [number, number, number, number];
  deep?: [number, number, number, number];
  /** Metres of depth over which the colour goes from shallow to deep. */
  depthRange?: number;
};

export type TerrainSettings = {
  version: 3;
  /** Metres between two height samples. */
  cellSize: CellSize;
  meshDetail: MeshDetail;
  edges: EdgeSettings;
  /** One to `MAX_PAINT_LAYERS` layers; a cell's paint byte indexes this list. */
  layers: PaintLayer[];
  /** The scatter brush's models; a copy's model number indexes this list. */
  scatter: ScatterModel[];
  water: WaterBody[];
  variation: ColorVariation;
  /** Steep faces take their texture from the side instead of from above, so it doesn't stretch. */
  cliffProjection: boolean;
  /** Large patches turn and shift their texture, so its repeats don't line up. */
  breakUpRepeats: boolean;
  /** Metres the walls around holes reach down; 0 for none. */
  holeWall: number;
  grass: GrassSettings;
  stamps: StampRef[];
};

/** Highest a layer rule's height range reaches; the scene's own limit is lower. */
export const MAX_RULE_HEIGHT = 200;
export const MAX_COVER_DEPTH = 0.5;
export const MAX_SCATTER_TILT = 45;
export const MAX_DEPTH_RANGE = 10;

/** How far a layer's edge may fray, in metres. */
export const MAX_LAYER_EDGE = 2;
export const DEFAULT_LAYER_EDGE = 0.75;

export const DEFAULT_VARIATION: ColorVariation = { strength: 0, size: 24 };
/** A new terrain's colour variation: on, so the textures' repeats don't show from the start. */
export const NEW_TERRAIN_VARIATION: ColorVariation = { strength: 0.4, size: 24 };
export const DEFAULT_HOLE_WALL = 1;
export const MAX_HOLE_WALL = 4;
export const DEFAULT_GRASS: GrassSettings = {
  layers: ['grass'],
  height: 0.45,
  budget: 1000,
  color: [0.32, 0.5, 0.16],
  matchGround: true,
  avoidWater: true,
};
export const MAX_GRASS_BUDGET = 5000;

export const DEFAULT_SETTINGS: TerrainSettings = {
  version: 3,
  cellSize: DEFAULT_CELL_SIZE,
  meshDetail: 'balanced',
  edges: DEFAULT_EDGES,
  layers: STARTER_LAYERS.map(({ id, name, texture }) => ({
    id,
    name,
    texture,
    edge: DEFAULT_LAYER_EDGE,
  })),
  scatter: [],
  water: [],
  variation: NEW_TERRAIN_VARIATION,
  cliffProjection: true,
  breakUpRepeats: true,
  holeWall: DEFAULT_HOLE_WALL,
  grass: DEFAULT_GRASS,
  stamps: [],
};

const ID = /^[a-z0-9][a-z0-9_-]*$/;
const TEXTURE_PATH = new RegExp(`^${TEXTURE_DIR}/[a-z0-9][a-z0-9_-]*\\.(png|jpg)$`);
const MODEL_PATH = /^assets\/[^\0]*\.(glb|gltf)$/i;

/** Whether a path can be a layer's texture in `terrain.json`. */
export const isLayerTexturePath = (path: string) => TEXTURE_PATH.test(path);

/** A layer's texture as its models name it: relative to the chunk folder. */
export const textureUri = (texturePath: string) => texturePath.slice(CHUNK_DIR.length + 1);

const MAGIC = 0x544c4344; // "DCLT", little-endian
/**
 * 1: always a 33 × 33 grid. 2: the grid size is the header's. 3: a cell byte also holds
 * `CELL_*` flags above its layer, and the header lists the optional planes after it.
 */
const FORMAT_VERSION = 3;
const HEIGHT_SCALE = 0.01;
/** The scale as the file stores it (a float32), so rounding and decoding give equal values. */
const STORED_SCALE = Math.fround(HEIGHT_SCALE);
const HEADER_BYTES = 16;
const HEADER_BYTES_V3 = 20;
/** Bits of a version 3 header's plane list. */
const PLANE_TINT = 1;
const PLANE_GRASS = 2;
const LAYER_BITS = 0b111;
const FLAG_SHIFT = 3;

/** A parcel file's size with no tint or grass: its header, heights and cells. */
export const parcelFileBytes = (verticesPerParcel: number) =>
  HEADER_BYTES_V3 + verticesPerParcel * verticesPerParcel * 2 + (verticesPerParcel - 1) ** 2;

export const sourcePath = (p: Coords) => `${SOURCE_DIR}/${p.x}_${p.y}.bin`;
export const scatterPath = (p: Coords) => `${SOURCE_DIR}/${p.x}_${p.y}.scatter.bin`;
export const chunkPath = (p: Coords, hash: string) => `${CHUNK_DIR}/${p.x}_${p.y}.${hash}.glb`;
export const scatterChunkPath = (p: Coords, model: string, hash: string) =>
  `${CHUNK_DIR}/scatter/${p.x}_${p.y}-${model}.${hash}.glb`;
export const grassChunkPath = (p: Coords, hash: string) =>
  `${CHUNK_DIR}/grass/${p.x}_${p.y}.${hash}.glb`;
export const waterPath = (id: string, hash: string) => `${CHUNK_DIR}/water-${id}.${hash}.glb`;

const CHUNK_PATTERN = /^assets\/terrain\/chunks\/(-?\d+)_(-?\d+)\.[0-9a-f]{8}\.glb$/;
const SCATTER_PATTERN =
  /^assets\/terrain\/chunks\/scatter\/(-?\d+)_(-?\d+)-([a-z0-9][a-z0-9_-]*)\.[0-9a-f]{8}\.glb$/;
const GRASS_PATTERN = /^assets\/terrain\/chunks\/grass\/(-?\d+)_(-?\d+)\.[0-9a-f]{8}\.glb$/;
const WATER_PATTERN = /^assets\/terrain\/chunks\/water-([a-z0-9][a-z0-9_-]*)\.[0-9a-f]{8}\.glb$/;

/** The parcel a baked chunk's path names, or null for any other path. */
export function parcelOfChunkPath(path: string): Coords | null {
  const match = CHUNK_PATTERN.exec(path);
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
}

/** The parcel and model a baked scatter file names, or null for any other path. */
export function scatterOfPath(path: string): { parcel: Coords; model: string } | null {
  const match = SCATTER_PATTERN.exec(path);
  return match ? { parcel: { x: Number(match[1]), y: Number(match[2]) }, model: match[3] } : null;
}

/** The parcel a baked grass file names, or null for any other path. */
export function grassOfPath(path: string): Coords | null {
  const match = GRASS_PATTERN.exec(path);
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
}

/** The water body a baked water file names, or null for any other path. */
export function waterOfPath(path: string): string | null {
  return WATER_PATTERN.exec(path)?.[1] ?? null;
}

/** Any file the terrain bakes: ground, scatter, grass or water. */
export const isBakedPath = (path: string) =>
  !!parcelOfChunkPath(path) || !!scatterOfPath(path) || !!grassOfPath(path) || !!waterOfPath(path);

const PARCEL_SOURCE_PATTERN = /^assets\/terrain\/src\/-?\d+_-?\d+(\.scatter)?\.bin$/;

/**
 * Whether the terrain tool reads a file to edit the terrain. The scene shows only the baked
 * models, so no component names these files: the settings, the parcels' sources, and the layer
 * textures, stamp images and scatter models the settings list.
 */
export function isEditingFile(path: string, settings: TerrainSettings): boolean {
  return (
    path === SETTINGS_PATH ||
    PARCEL_SOURCE_PATTERN.test(path) ||
    settings.layers.some(layer => layer.texture === path) ||
    settings.stamps.some(stamp => stamp.src === path) ||
    settings.scatter.some(model => model.src === path)
  );
}

/**
 * A height rounded to the 1 cm step a parcel file keeps, exactly as decoding gives it back.
 * Rounding before baking keeps a baked model equal to the one a reload would bake.
 */
export function quantizeHeight(height: number, maxHeight: number): number {
  const steps = Math.min(0xffff, Math.max(0, Math.round(height / HEIGHT_SCALE)));
  return Math.min(maxHeight, steps * STORED_SCALE);
}

/** Round every height of the given parcels to what their files will hold. */
export function quantizeParcels(field: TerrainField, parcels: Coords[]): void {
  const side = field.verticesPerParcel;
  for (const parcel of parcels) {
    const { col, row } = field.parcelOrigin(parcel);
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) {
        const index = field.index(col + i, row + j);
        field.heights[index] = quantizeHeight(field.heights[index], field.maxHeight);
      }
    }
  }
}

/**
 * A parcel as a little-endian binary file: its heights (1 cm steps), each cell's layer and
 * flags, and when used its vertices' tint and its cells' grass.
 */
export function encodeParcel(field: TerrainField, parcel: Coords): Uint8Array {
  const side = field.verticesPerParcel;
  const cells = field.cellsPerParcel;
  const { col, row } = field.parcelOrigin(parcel);
  const vertexOf = (i: number, j: number) => field.index(col + i, row + j);
  const cellOf = (i: number, j: number) => field.cellIndex(col + i, row + j);

  let planes = 0;
  for (let j = 0; j < side && !(planes & PLANE_TINT); j++) {
    for (let i = 0; i < side; i++) {
      const v = vertexOf(i, j) * 3;
      if (
        field.tint[v] !== NO_TINT ||
        field.tint[v + 1] !== NO_TINT ||
        field.tint[v + 2] !== NO_TINT
      ) {
        planes |= PLANE_TINT;
        break;
      }
    }
  }
  for (let j = 0; j < cells && !(planes & PLANE_GRASS); j++) {
    for (let i = 0; i < cells; i++) {
      if (field.grass[cellOf(i, j)] > 0) {
        planes |= PLANE_GRASS;
        break;
      }
    }
  }

  const heightBytes = side * side * 2;
  const cellBytes = cells * cells;
  const tintBytes = planes & PLANE_TINT ? side * side * 3 : 0;
  const grassBytes = planes & PLANE_GRASS ? cellBytes : 0;
  const bytes = new Uint8Array(HEADER_BYTES_V3 + heightBytes + cellBytes + tintBytes + grassBytes);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint16(4, FORMAT_VERSION, true);
  dv.setUint16(6, side, true);
  dv.setFloat32(8, field.cellSize, true);
  dv.setFloat32(12, HEIGHT_SCALE, true);
  dv.setUint32(16, planes, true);
  let at = HEADER_BYTES_V3;
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const h = field.heights[vertexOf(i, j)];
      const quantized = Math.min(0xffff, Math.max(0, Math.round(h / HEIGHT_SCALE)));
      dv.setUint16(at, quantized, true);
      at += 2;
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const cell = cellOf(i, j);
      bytes[at++] =
        (field.paint[cell] & LAYER_BITS) | ((field.flags[cell] & CELL_FLAGS) << FLAG_SHIFT);
    }
  }
  if (tintBytes) {
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) {
        bytes.set(field.tint.subarray(vertexOf(i, j) * 3, vertexOf(i, j) * 3 + 3), at);
        at += 3;
      }
    }
  }
  if (grassBytes) {
    for (let j = 0; j < cells; j++) {
      for (let i = 0; i < cells; i++) bytes[at++] = field.grass[cellOf(i, j)];
    }
  }
  return bytes;
}

/**
 * Write a parcel file's heights, paint, flags, tint and grass into the field. A file on
 * another grid spacing is resampled. Throws on a file this version can't read. Before
 * version 3 a file had no flags: its cells with a layer other than the first count as
 * painted by hand, so slope rules added later leave them as they were.
 */
export function decodeParcelInto(field: TerrainField, parcel: Coords, bytes: Uint8Array): void {
  if (bytes.byteLength < HEADER_BYTES) throw new Error('Terrain parcel file is truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('Not a terrain parcel file');
  const version = dv.getUint16(4, true);
  if (version < 1 || version > FORMAT_VERSION) {
    throw new Error(`Unsupported terrain parcel version ${version}`);
  }
  const side = dv.getUint16(6, true);
  const cellSize = CELL_SIZES.find(size => cellsPerParcel(size) + 1 === side);
  if (!cellSize || (version === 1 && cellSize !== LEGACY_CELL_SIZE)) {
    throw new Error('Unsupported terrain grid size');
  }
  if (dv.getFloat32(12, true) !== STORED_SCALE) throw new Error('Unsupported terrain height step');
  const header = version >= 3 ? HEADER_BYTES_V3 : HEADER_BYTES;
  const planes = version >= 3 && bytes.byteLength >= header ? dv.getUint32(16, true) : 0;
  const cells = side - 1;
  const heightBytes = side * side * 2;
  const tintBytes = planes & PLANE_TINT ? side * side * 3 : 0;
  const grassBytes = planes & PLANE_GRASS ? cells * cells : 0;
  if (bytes.byteLength < header + heightBytes + cells * cells + tintBytes + grassBytes) {
    throw new Error('Terrain parcel file is truncated');
  }

  // The file's own grid, the size of one parcel; copied or resampled into the field.
  const local = side === field.verticesPerParcel ? null : parcelField(cellSize);
  const target = local ?? field;
  const origin = local ? { col: 0, row: 0 } : field.parcelOrigin(parcel);
  let at = header;
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const h = dv.getUint16(at, true) * STORED_SCALE;
      at += 2;
      target.heights[target.index(origin.col + i, origin.row + j)] = Math.min(field.maxHeight, h);
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const byte = bytes[at++];
      const cell = target.cellIndex(origin.col + i, origin.row + j);
      if (version >= 3) {
        target.paint[cell] = byte & LAYER_BITS;
        target.flags[cell] = (byte >> FLAG_SHIFT) & CELL_FLAGS;
      } else {
        // A layer this version doesn't know shows as the first.
        const layer = byte < MAX_PAINT_LAYERS ? byte : 0;
        target.paint[cell] = layer;
        target.flags[cell] = layer === 0 ? 0 : CELL_HAND;
      }
    }
  }
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const v = target.index(origin.col + i, origin.row + j) * 3;
      if (tintBytes) {
        target.tint.set(bytes.subarray(at, at + 3), v);
        at += 3;
      } else {
        target.tint.fill(NO_TINT, v, v + 3);
      }
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      target.grass[target.cellIndex(origin.col + i, origin.row + j)] = grassBytes ? bytes[at++] : 0;
    }
  }
  if (local) copyParcel(local, field, parcel);
}

/** A one-parcel field at the origin, to hold a file on another grid spacing. */
const parcelField = (cellSize: number) =>
  new TerrainField(
    { base: { x: 0, y: 0 }, parcels: [{ x: 0, y: 0 }] },
    { lock: false, falloff: 0 },
    cellSize,
  );

/** Resample a one-parcel field into `parcel` of another field. */
function copyParcel(from: TerrainField, to: TerrainField, parcel: Coords) {
  const { col, row } = to.parcelOrigin(parcel);
  const side = to.verticesPerParcel;
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const x = i * to.cellSize;
      const z = j * to.cellSize;
      const index = to.index(col + i, row + j);
      to.heights[index] = from.sample(x, z);
      const v = from.vertexNear(x, z);
      to.tint.set(from.tint.subarray(v * 3, v * 3 + 3), index * 3);
    }
  }
  for (let j = 0; j < side - 1; j++) {
    for (let i = 0; i < side - 1; i++) {
      const cell = from.cellAt((i + 0.5) * to.cellSize, (j + 0.5) * to.cellSize);
      const index = to.cellIndex(col + i, row + j);
      to.paint[index] = from.paint[cell];
      to.flags[index] = from.flags[cell];
      to.grass[index] = from.grass[cell];
    }
  }
}

/**
 * One scattered copy, in its parcel's own space (metres from its south-west corner). `turn`
 * is its heading; it leans by `tilt` toward `tiltDir`, both in radians.
 */
export type ScatterCopy = {
  model: number;
  x: number;
  z: number;
  turn: number;
  scale: number;
  tilt: number;
  tiltDir: number;
};

const SCATTER_MAGIC = 0x534c4344; // "DCLS"
/** 1: no tilt. 2: each copy also keeps its tilt and the way it leans. */
const SCATTER_VERSION = 2;
const SCATTER_HEADER = 12;
const SCATTER_RECORD: Record<number, number> = { 1: 20, 2: 28 };

export function encodeScatter(copies: ScatterCopy[]): Uint8Array {
  const record = SCATTER_RECORD[SCATTER_VERSION];
  const bytes = new Uint8Array(SCATTER_HEADER + copies.length * record);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, SCATTER_MAGIC, true);
  dv.setUint16(4, SCATTER_VERSION, true);
  dv.setUint32(8, copies.length, true);
  copies.forEach((copy, i) => {
    const at = SCATTER_HEADER + i * record;
    dv.setUint16(at, copy.model, true);
    dv.setFloat32(at + 4, copy.x, true);
    dv.setFloat32(at + 8, copy.z, true);
    dv.setFloat32(at + 12, copy.turn, true);
    dv.setFloat32(at + 16, copy.scale, true);
    dv.setFloat32(at + 20, copy.tilt, true);
    dv.setFloat32(at + 24, copy.tiltDir, true);
  });
  return bytes;
}

export function decodeScatter(bytes: Uint8Array): ScatterCopy[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < SCATTER_HEADER || dv.getUint32(0, true) !== SCATTER_MAGIC) {
    throw new Error('Not a terrain scatter file');
  }
  const version = dv.getUint16(4, true);
  const record = SCATTER_RECORD[version];
  if (!record) throw new Error('Unsupported scatter version');
  const count = dv.getUint32(8, true);
  if (bytes.byteLength < SCATTER_HEADER + count * record) {
    throw new Error('Terrain scatter file is truncated');
  }
  const copies: ScatterCopy[] = [];
  for (let i = 0; i < count; i++) {
    const at = SCATTER_HEADER + i * record;
    const tilt = version >= 2 ? dv.getFloat32(at + 20, true) : 0;
    const tiltDir = version >= 2 ? dv.getFloat32(at + 24, true) : 0;
    const copy: ScatterCopy = {
      model: dv.getUint16(at, true),
      x: dv.getFloat32(at + 4, true),
      z: dv.getFloat32(at + 8, true),
      turn: dv.getFloat32(at + 12, true),
      scale: dv.getFloat32(at + 16, true),
      tilt: Number.isFinite(tilt) ? tilt : 0,
      tiltDir: Number.isFinite(tiltDir) ? tiltDir : 0,
    };
    // A copy with no place or size is damaged: baked, it would reach the model as null.
    if (![copy.x, copy.z, copy.turn, copy.scale].every(Number.isFinite)) continue;
    copies.push(copy);
  }
  return copies;
}

/**
 * `terrain.json`'s bytes. A revision, when given, marks the edit that wrote them: undoing or
 * redoing any terrain edit then changes the file, which tells an open session to read it again.
 */
export function encodeSettings(settings: TerrainSettings, revision?: string): Uint8Array {
  const value = revision ? { ...settings, revision } : settings;
  return new TextEncoder().encode(JSON.stringify(value, null, 2) + '\n');
}

const finite = (value: unknown, fallback: number, min = -Infinity, max = Infinity) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;

/**
 * Settings from `terrain.json`, with defaults for anything missing or malformed. A version 1
 * file keeps the 0.5 m grid its parcel files have; files before version 3 keep the textures
 * of steep faces as they were (from above) until the creator turns cliff texturing on.
 */
export function decodeSettings(bytes: Uint8Array | null): TerrainSettings {
  if (!bytes) return DEFAULT_SETTINGS;
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes));
    const lock = typeof raw?.edges?.lock === 'boolean' ? raw.edges.lock : DEFAULT_EDGES.lock;
    const falloff = finite(raw?.edges?.falloff, DEFAULT_EDGES.falloff, 0);
    const cellSize =
      CELL_SIZES.find(size => size === raw?.cellSize) ??
      (raw?.version === 1 || raw?.version === undefined ? LEGACY_CELL_SIZE : DEFAULT_CELL_SIZE);
    const meshDetail = MESH_DETAILS.includes(raw?.meshDetail) ? raw.meshDetail : 'balanced';
    // A version 1 terrain had hard borders; it keeps them until the creator sets an edge.
    const defaultEdge = raw?.version === 1 || raw?.version === undefined ? 0 : DEFAULT_LAYER_EDGE;
    const current = raw?.version === 3;
    const layers = decodeLayers(raw?.layers, defaultEdge);
    return {
      version: 3,
      cellSize,
      meshDetail,
      edges: { lock, falloff },
      layers,
      scatter: decodeScatterModels(raw?.scatter),
      water: decodeWater(raw?.water),
      variation: {
        strength: finite(raw?.variation?.strength, DEFAULT_VARIATION.strength, 0, 1),
        size: finite(raw?.variation?.size, DEFAULT_VARIATION.size, 4, 128),
      },
      cliffProjection: current ? raw?.cliffProjection !== false : raw?.cliffProjection === true,
      // Terrain saved before the option keeps its look until the creator turns it on.
      breakUpRepeats: raw?.breakUpRepeats === true,
      holeWall: finite(raw?.holeWall, DEFAULT_HOLE_WALL, 0, MAX_HOLE_WALL),
      grass: decodeGrass(raw?.grass, layers),
      stamps: decodeStamps(raw?.stamps),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

const rgb = (value: unknown): [number, number, number] | undefined =>
  Array.isArray(value) && value.length === 3 && value.every(v => typeof v === 'number')
    ? (value.map(v => Math.min(1, Math.max(0, v))) as [number, number, number])
    : undefined;

const rgba = (value: unknown): [number, number, number, number] | undefined =>
  Array.isArray(value) && value.length === 4 && value.every(v => typeof v === 'number')
    ? (value.map(v => Math.min(1, Math.max(0, v))) as [number, number, number, number])
    : undefined;

function decodeRule(raw: unknown): LayerRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const slopeMin = finite(r.slopeMin, 0, 0, 90);
  const heightMin = finite(r.heightMin, 0, 0);
  return {
    slopeMin,
    slopeMax: finite(r.slopeMax, 90, slopeMin, 90),
    heightMin,
    heightMax: finite(r.heightMax, MAX_RULE_HEIGHT, heightMin, MAX_RULE_HEIGHT),
  };
}

function decodeCover(raw: unknown): LayerCover | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  const depth = finite(c.depth, 0, 0, MAX_COVER_DEPTH);
  if (depth === 0) return undefined;
  return { depth, maxSlope: finite(c.maxSlope, 40, 1, 90) };
}

function decodeLayers(raw: unknown, defaultEdge: number): PaintLayer[] {
  const fallback = DEFAULT_SETTINGS.layers.map(layer => ({ ...layer, edge: defaultEdge }));
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PAINT_LAYERS) {
    return fallback;
  }
  const layers: PaintLayer[] = [];
  for (const item of raw) {
    const { id, name, texture, edge, rule, color, roughness, cover } = (item ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof id !== 'string' || !ID.test(id)) return fallback;
    if (typeof texture !== 'string' || !TEXTURE_PATH.test(texture)) return fallback;
    if (layers.some(l => l.id === id)) return fallback;
    const layer: PaintLayer = {
      id,
      name: typeof name === 'string' ? name : id,
      texture,
      edge: finite(edge, defaultEdge, 0, MAX_LAYER_EDGE),
    };
    const decodedRule = decodeRule(rule);
    if (decodedRule) layer.rule = decodedRule;
    const decodedColor = rgb(color);
    if (decodedColor) layer.color = decodedColor;
    if (typeof roughness === 'number') layer.roughness = finite(roughness, 1, 0.05, 1);
    const decodedCover = decodeCover(cover);
    if (decodedCover) layer.cover = decodedCover;
    layers.push(layer);
  }
  return layers;
}

function decodeScatterModels(raw: unknown): ScatterModel[] {
  if (!Array.isArray(raw)) return [];
  const models: ScatterModel[] = [];
  for (const item of raw) {
    const m = (item ?? {}) as Record<string, unknown>;
    if (typeof m.id !== 'string' || !ID.test(m.id) || models.some(x => x.id === m.id)) continue;
    if (typeof m.src !== 'string' || !MODEL_PATH.test(m.src)) continue;
    const scaleMin = finite(m.scaleMin, 1, 0.05, 20);
    models.push({
      id: m.id,
      name: typeof m.name === 'string' ? m.name : m.id,
      src: m.src,
      triangles: finite(m.triangles, 0, 0),
      density: finite(m.density, 2, 0.01, 100),
      scaleMin,
      scaleMax: finite(m.scaleMax, scaleMin, scaleMin, 20),
      // Before version 3 a model turned to any heading or kept its own.
      turnMax: finite(m.turnMax, m.turn === false ? 0 : 360, 0, 360),
      tiltMax: finite(m.tiltMax, 0, 0, MAX_SCATTER_TILT),
      lean: m.lean === true,
      weight: finite(m.weight, 1, 0.05, 10),
      // Before the water choice, a model avoided water unless told not to.
      water: (SCATTER_WATER as readonly unknown[]).includes(m.water)
        ? (m.water as ScatterWater)
        : m.avoidWater === false
          ? 'anywhere'
          : 'dry',
    });
  }
  return models;
}

function decodeWater(raw: unknown): WaterBody[] {
  if (!Array.isArray(raw)) return [];
  const bodies: WaterBody[] = [];
  for (const item of raw) {
    const w = (item ?? {}) as Record<string, unknown>;
    if (typeof w.id !== 'string' || !ID.test(w.id) || bodies.some(b => b.id === w.id)) continue;
    const body: WaterBody = {
      id: w.id,
      x: finite(w.x, 0),
      z: finite(w.z, 0),
      level: finite(w.level, 0, 0),
      style: WATER_STYLES.includes(w.style as WaterStyle) ? (w.style as WaterStyle) : 'lake',
    };
    const shallow = rgba(w.shallow);
    const deep = rgba(w.deep);
    if (shallow) body.shallow = shallow;
    if (deep) body.deep = deep;
    if (typeof w.depthRange === 'number') {
      body.depthRange = finite(w.depthRange, 2, 0.1, MAX_DEPTH_RANGE);
    }
    bodies.push(body);
  }
  return bodies;
}

function decodeGrass(raw: unknown, layers: PaintLayer[]): GrassSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_GRASS,
      layers: DEFAULT_GRASS.layers.filter(id => layers.some(l => l.id === id)),
    };
  }
  const g = raw as Record<string, unknown>;
  return {
    layers: Array.isArray(g.layers)
      ? g.layers.filter((id): id is string => typeof id === 'string' && ID.test(id))
      : DEFAULT_GRASS.layers,
    height: finite(g.height, DEFAULT_GRASS.height, 0.1, 2),
    budget: Math.round(finite(g.budget, DEFAULT_GRASS.budget, 0, MAX_GRASS_BUDGET)),
    color: rgb(g.color) ?? DEFAULT_GRASS.color,
    // A terrain saved before the choice existed matches the ground unless its creator picked a
    // grass colour of their own, which it keeps.
    matchGround:
      typeof g.matchGround === 'boolean' ? g.matchGround : isDefaultGrassColor(rgb(g.color)),
    ...decodeLayerColors(g.layerColors, layers),
    avoidWater: g.avoidWater !== false,
  };
}

function isDefaultGrassColor(color: [number, number, number] | undefined): boolean {
  return !color || color.every((c, i) => Math.abs(c - DEFAULT_GRASS.color[i]) < 1e-3);
}

function decodeLayerColors(
  raw: unknown,
  layers: PaintLayer[],
): { layerColors?: Record<string, [number, number, number]> } {
  if (!raw || typeof raw !== 'object') return {};
  const colors: Record<string, [number, number, number]> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const color = rgb(value);
    if (color && layers.some(l => l.id === id)) colors[id] = color;
  }
  return Object.keys(colors).length ? { layerColors: colors } : {};
}

const STAMP_PATH = /^assets\/terrain\/src\/stamps\/[a-z0-9][a-z0-9_-]*\.(png|jpg)$/;

/** Whether a path can be a creator's stamp image in `terrain.json`. */
export const isStampPath = (path: string) => STAMP_PATH.test(path);

function decodeStamps(raw: unknown): StampRef[] {
  if (!Array.isArray(raw)) return [];
  const stamps: StampRef[] = [];
  for (const item of raw) {
    const s = (item ?? {}) as Record<string, unknown>;
    if (typeof s.id !== 'string' || !ID.test(s.id) || stamps.some(x => x.id === s.id)) continue;
    if (typeof s.src !== 'string' || !STAMP_PATH.test(s.src)) continue;
    stamps.push({ id: s.id, name: typeof s.name === 'string' ? s.name : s.id, src: s.src });
  }
  return stamps;
}
