import type { CellSize, Coords, EdgeSettings } from './field';
import {
  CELL_SIZES,
  DEFAULT_CELL_SIZE,
  DEFAULT_EDGES,
  LEGACY_CELL_SIZE,
  MAX_PAINT_LAYERS,
  TerrainField,
  cellsPerParcel,
} from './field';
import { STARTER_LAYERS } from './layers';
import { CHUNK_DIR, SOURCE_DIR, TEXTURE_DIR } from './paths';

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

export type PaintLayer = {
  id: string;
  name: string;
  /** Scene path of the layer's tiled texture, under `TEXTURE_DIR`. */
  texture: string;
  /** Metres the layer frays into the cells around it; 0 keeps a sharp border. */
  edge: number;
};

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
  /** Turn each copy to a random heading. */
  turn: boolean;
  /** Tilt each copy with the slope under it. */
  lean: boolean;
};

export const WATER_STYLES = ['lake', 'tropical', 'swamp'] as const;
export type WaterStyle = (typeof WATER_STYLES)[number];

/** Water that fills the ground below `level` around a seed point. */
export type WaterBody = { id: string; x: number; z: number; level: number; style: WaterStyle };

export type TerrainSettings = {
  version: 2;
  /** Metres between two height samples. */
  cellSize: CellSize;
  meshDetail: MeshDetail;
  edges: EdgeSettings;
  /** One to `MAX_PAINT_LAYERS` layers; a cell's paint byte indexes this list. */
  layers: PaintLayer[];
  /** The scatter brush's models; a copy's model number indexes this list. */
  scatter: ScatterModel[];
  water: WaterBody[];
};

/** How far a layer's edge may fray, in metres. */
export const MAX_LAYER_EDGE = 2;
export const DEFAULT_LAYER_EDGE = 0.75;

export const DEFAULT_SETTINGS: TerrainSettings = {
  version: 2,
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
};

const ID = /^[a-z0-9][a-z0-9_-]*$/;
const TEXTURE_PATH = new RegExp(`^${TEXTURE_DIR}/[a-z0-9][a-z0-9_-]*\\.(png|jpg)$`);
const MODEL_PATH = /^assets\/[^\0]*\.(glb|gltf)$/i;

/** Whether a path can be a layer's texture in `terrain.json`. */
export const isLayerTexturePath = (path: string) => TEXTURE_PATH.test(path);

/** A layer's texture as its models name it: relative to the chunk folder. */
export const textureUri = (texturePath: string) => texturePath.slice(CHUNK_DIR.length + 1);

const MAGIC = 0x544c4344; // "DCLT", little-endian
/** 1: always a 33 × 33 grid. 2: the grid size is the header's. */
const FORMAT_VERSION = 2;
const HEIGHT_SCALE = 0.01;
/** The scale as the file stores it (a float32), so rounding and decoding give equal values. */
const STORED_SCALE = Math.fround(HEIGHT_SCALE);
const HEADER_BYTES = 16;

export const parcelFileBytes = (verticesPerParcel: number) =>
  HEADER_BYTES + verticesPerParcel * verticesPerParcel * 2 + (verticesPerParcel - 1) ** 2;

export const sourcePath = (p: Coords) => `${SOURCE_DIR}/${p.x}_${p.y}.bin`;
export const scatterPath = (p: Coords) => `${SOURCE_DIR}/${p.x}_${p.y}.scatter.bin`;
export const chunkPath = (p: Coords, hash: string) => `${CHUNK_DIR}/${p.x}_${p.y}.${hash}.glb`;
export const scatterChunkPath = (p: Coords, model: string, hash: string) =>
  `${CHUNK_DIR}/scatter/${p.x}_${p.y}-${model}.${hash}.glb`;
export const waterPath = (id: string, hash: string) => `${CHUNK_DIR}/water-${id}.${hash}.glb`;

const CHUNK_PATTERN = /^assets\/terrain\/chunks\/(-?\d+)_(-?\d+)\.[0-9a-f]{8}\.glb$/;
const SCATTER_PATTERN =
  /^assets\/terrain\/chunks\/scatter\/(-?\d+)_(-?\d+)-([a-z0-9][a-z0-9_-]*)\.[0-9a-f]{8}\.glb$/;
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

/** The water body a baked water file names, or null for any other path. */
export function waterOfPath(path: string): string | null {
  return WATER_PATTERN.exec(path)?.[1] ?? null;
}

/** Any file the terrain bakes: ground, scatter or water. */
export const isBakedPath = (path: string) =>
  !!parcelOfChunkPath(path) || !!scatterOfPath(path) || !!waterOfPath(path);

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

/** A parcel's heights (1 cm steps) and paint layers as a little-endian binary file. */
export function encodeParcel(field: TerrainField, parcel: Coords): Uint8Array {
  const side = field.verticesPerParcel;
  const cells = field.cellsPerParcel;
  const heightBytes = side * side * 2;
  const bytes = new Uint8Array(parcelFileBytes(side));
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint16(4, FORMAT_VERSION, true);
  dv.setUint16(6, side, true);
  dv.setFloat32(8, field.cellSize, true);
  dv.setFloat32(12, HEIGHT_SCALE, true);
  const { col, row } = field.parcelOrigin(parcel);
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const h = field.heightAt(col + i, row + j);
      const quantized = Math.min(0xffff, Math.max(0, Math.round(h / HEIGHT_SCALE)));
      dv.setUint16(HEADER_BYTES + (j * side + i) * 2, quantized, true);
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      bytes[HEADER_BYTES + heightBytes + j * cells + i] =
        field.paint[field.cellIndex(col + i, row + j)];
    }
  }
  return bytes;
}

/**
 * Write a parcel file's heights and paint into the field. A file on another grid spacing
 * is resampled. Throws on a file this version can't read.
 */
export function decodeParcelInto(field: TerrainField, parcel: Coords, bytes: Uint8Array): void {
  if (bytes.byteLength < HEADER_BYTES) throw new Error('Terrain parcel file is truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('Not a terrain parcel file');
  const version = dv.getUint16(4, true);
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported terrain parcel version ${version}`);
  }
  const side = dv.getUint16(6, true);
  const cellSize = CELL_SIZES.find(size => cellsPerParcel(size) + 1 === side);
  if (!cellSize || (version === 1 && cellSize !== LEGACY_CELL_SIZE)) {
    throw new Error('Unsupported terrain grid size');
  }
  if (dv.getFloat32(12, true) !== STORED_SCALE) throw new Error('Unsupported terrain height step');
  if (bytes.byteLength < parcelFileBytes(side)) throw new Error('Terrain parcel file is truncated');

  // The file's own grid, the size of one parcel; copied or resampled into the field.
  const local = side === field.verticesPerParcel ? null : parcelField(cellSize);
  const target = local ?? field;
  const origin = local ? { col: 0, row: 0 } : field.parcelOrigin(parcel);
  const cells = side - 1;
  const heightBytes = side * side * 2;
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const h = dv.getUint16(HEADER_BYTES + (j * side + i) * 2, true) * STORED_SCALE;
      target.heights[target.index(origin.col + i, origin.row + j)] = Math.min(field.maxHeight, h);
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const layer = bytes[HEADER_BYTES + heightBytes + j * cells + i];
      // A layer this version doesn't know shows as the first.
      target.paint[target.cellIndex(origin.col + i, origin.row + j)] =
        layer < MAX_PAINT_LAYERS ? layer : 0;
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
      to.heights[to.index(col + i, row + j)] = from.sample(i * to.cellSize, j * to.cellSize);
    }
  }
  for (let j = 0; j < side - 1; j++) {
    for (let i = 0; i < side - 1; i++) {
      const x = (i + 0.5) * to.cellSize;
      const z = (j + 0.5) * to.cellSize;
      to.paint[to.cellIndex(col + i, row + j)] = from.paintAt(x, z);
    }
  }
}

/** One scattered copy, in its parcel's own space (metres from its south-west corner). */
export type ScatterCopy = { model: number; x: number; z: number; turn: number; scale: number };

const SCATTER_MAGIC = 0x534c4344; // "DCLS"
const SCATTER_VERSION = 1;
const SCATTER_HEADER = 12;
const SCATTER_RECORD = 20;

export function encodeScatter(copies: ScatterCopy[]): Uint8Array {
  const bytes = new Uint8Array(SCATTER_HEADER + copies.length * SCATTER_RECORD);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, SCATTER_MAGIC, true);
  dv.setUint16(4, SCATTER_VERSION, true);
  dv.setUint32(8, copies.length, true);
  copies.forEach((copy, i) => {
    const at = SCATTER_HEADER + i * SCATTER_RECORD;
    dv.setUint16(at, copy.model, true);
    dv.setFloat32(at + 4, copy.x, true);
    dv.setFloat32(at + 8, copy.z, true);
    dv.setFloat32(at + 12, copy.turn, true);
    dv.setFloat32(at + 16, copy.scale, true);
  });
  return bytes;
}

export function decodeScatter(bytes: Uint8Array): ScatterCopy[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < SCATTER_HEADER || dv.getUint32(0, true) !== SCATTER_MAGIC) {
    throw new Error('Not a terrain scatter file');
  }
  if (dv.getUint16(4, true) !== SCATTER_VERSION) throw new Error('Unsupported scatter version');
  const count = dv.getUint32(8, true);
  if (bytes.byteLength < SCATTER_HEADER + count * SCATTER_RECORD) {
    throw new Error('Terrain scatter file is truncated');
  }
  const copies: ScatterCopy[] = [];
  for (let i = 0; i < count; i++) {
    const at = SCATTER_HEADER + i * SCATTER_RECORD;
    copies.push({
      model: dv.getUint16(at, true),
      x: dv.getFloat32(at + 4, true),
      z: dv.getFloat32(at + 8, true),
      turn: dv.getFloat32(at + 12, true),
      scale: dv.getFloat32(at + 16, true),
    });
  }
  return copies;
}

export function encodeSettings(settings: TerrainSettings): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(settings, null, 2) + '\n');
}

const finite = (value: unknown, fallback: number, min = -Infinity, max = Infinity) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;

/**
 * Settings from `terrain.json`, with defaults for anything missing or malformed. A version 1
 * file keeps the 0.5 m grid its parcel files have.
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
    const defaultEdge = raw?.version === 2 ? DEFAULT_LAYER_EDGE : 0;
    return {
      version: 2,
      cellSize,
      meshDetail,
      edges: { lock, falloff },
      layers: decodeLayers(raw?.layers, defaultEdge),
      scatter: decodeScatterModels(raw?.scatter),
      water: decodeWater(raw?.water),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function decodeLayers(raw: unknown, defaultEdge: number): PaintLayer[] {
  const fallback = DEFAULT_SETTINGS.layers.map(layer => ({ ...layer, edge: defaultEdge }));
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PAINT_LAYERS) {
    return fallback;
  }
  const layers: PaintLayer[] = [];
  for (const item of raw) {
    const { id, name, texture, edge } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !ID.test(id)) return fallback;
    if (typeof texture !== 'string' || !TEXTURE_PATH.test(texture)) return fallback;
    if (layers.some(l => l.id === id)) return fallback;
    layers.push({
      id,
      name: typeof name === 'string' ? name : id,
      texture,
      edge: finite(edge, defaultEdge, 0, MAX_LAYER_EDGE),
    });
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
      turn: m.turn !== false,
      lean: m.lean === true,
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
    bodies.push({
      id: w.id,
      x: finite(w.x, 0),
      z: finite(w.z, 0),
      level: finite(w.level, 0, 0),
      style: WATER_STYLES.includes(w.style as WaterStyle) ? (w.style as WaterStyle) : 'lake',
    });
  }
  return bodies;
}
