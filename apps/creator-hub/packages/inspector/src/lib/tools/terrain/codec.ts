import type { Coords, EdgeSettings, TerrainField } from './field';
import { STARTER_LAYERS } from './layers';
import { CHUNK_DIR, SOURCE_DIR, TEXTURE_DIR } from './paths';
import {
  CELL_SIZE,
  CELLS_PER_PARCEL,
  DEFAULT_EDGES,
  MAX_PAINT_LAYERS,
  VERTICES_PER_PARCEL,
} from './field';

/**
 * The terrain's files in the scene folder:
 *  - `assets/terrain/terrain.json`: the settings (`TerrainSettings`).
 *  - `assets/terrain/src/<x>_<y>.bin`: one parcel's heights and paint (`encodeParcel`).
 *  - `assets/terrain/chunks/<x>_<y>.<hash>.glb`: the model baked from them.
 *  - `assets/terrain/chunks/textures/<id>.<ext>`: the paint layers' tiled textures. They sit
 *    beside the chunks so a model names them without `..`, which older Bevy builds can't
 *    resolve.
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
};

export type TerrainSettings = {
  version: 1;
  edges: EdgeSettings;
  /** One to `MAX_PAINT_LAYERS` layers; a cell's paint byte indexes this list. */
  layers: PaintLayer[];
};

export const DEFAULT_SETTINGS: TerrainSettings = {
  version: 1,
  edges: DEFAULT_EDGES,
  layers: STARTER_LAYERS.map(({ id, name, texture }) => ({ id, name, texture })),
};

const LAYER_ID = /^[a-z0-9][a-z0-9_-]*$/;
const TEXTURE_PATH = new RegExp(`^${TEXTURE_DIR}/[a-z0-9][a-z0-9_-]*\\.(png|jpg)$`);

/** Whether a path can be a layer's texture in `terrain.json`. */
export const isLayerTexturePath = (path: string) => TEXTURE_PATH.test(path);

/** A layer's texture as its models name it: relative to the chunk folder. */
export const textureUri = (texturePath: string) => texturePath.slice(CHUNK_DIR.length + 1);

const MAGIC = 0x544c4344; // "DCLT", little-endian
const FORMAT_VERSION = 1;
const HEIGHT_SCALE = 0.01;
/** The scale as the file stores it (a float32), so rounding and decoding give equal values. */
const STORED_SCALE = Math.fround(HEIGHT_SCALE);
const HEADER_BYTES = 16;
const HEIGHT_BYTES = VERTICES_PER_PARCEL * VERTICES_PER_PARCEL * 2;
const PAINT_BYTES = CELLS_PER_PARCEL * CELLS_PER_PARCEL;
export const PARCEL_FILE_BYTES = HEADER_BYTES + HEIGHT_BYTES + PAINT_BYTES;

export const sourcePath = (p: Coords) => `${SOURCE_DIR}/${p.x}_${p.y}.bin`;
export const chunkPath = (p: Coords, hash: string) => `${CHUNK_DIR}/${p.x}_${p.y}.${hash}.glb`;

const CHUNK_PATTERN = /^assets\/terrain\/chunks\/(-?\d+)_(-?\d+)\.[0-9a-f]{8}\.glb$/;

/** The parcel a baked chunk's path names, or null for any other path. */
export function parcelOfChunkPath(path: string): Coords | null {
  const match = CHUNK_PATTERN.exec(path);
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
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
  for (const parcel of parcels) {
    const { col, row } = field.parcelOrigin(parcel);
    for (let j = 0; j < VERTICES_PER_PARCEL; j++) {
      for (let i = 0; i < VERTICES_PER_PARCEL; i++) {
        const index = field.index(col + i, row + j);
        field.heights[index] = quantizeHeight(field.heights[index], field.maxHeight);
      }
    }
  }
}

/** A parcel's heights (1 cm steps) and paint layers as a little-endian binary file. */
export function encodeParcel(field: TerrainField, parcel: Coords): Uint8Array {
  const bytes = new Uint8Array(PARCEL_FILE_BYTES);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint16(4, FORMAT_VERSION, true);
  dv.setUint16(6, VERTICES_PER_PARCEL, true);
  dv.setFloat32(8, CELL_SIZE, true);
  dv.setFloat32(12, HEIGHT_SCALE, true);
  const { col, row } = field.parcelOrigin(parcel);
  for (let j = 0; j < VERTICES_PER_PARCEL; j++) {
    for (let i = 0; i < VERTICES_PER_PARCEL; i++) {
      const h = field.heightAt(col + i, row + j);
      const quantized = Math.min(0xffff, Math.max(0, Math.round(h / HEIGHT_SCALE)));
      dv.setUint16(HEADER_BYTES + (j * VERTICES_PER_PARCEL + i) * 2, quantized, true);
    }
  }
  for (let j = 0; j < CELLS_PER_PARCEL; j++) {
    for (let i = 0; i < CELLS_PER_PARCEL; i++) {
      bytes[HEADER_BYTES + HEIGHT_BYTES + j * CELLS_PER_PARCEL + i] =
        field.paint[field.cellIndex(col + i, row + j)];
    }
  }
  return bytes;
}

/** Write a parcel file's heights into the field. Throws on a file this version can't read. */
export function decodeParcelInto(field: TerrainField, parcel: Coords, bytes: Uint8Array): void {
  if (bytes.byteLength < PARCEL_FILE_BYTES) throw new Error('Terrain parcel file is truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('Not a terrain parcel file');
  const version = dv.getUint16(4, true);
  if (version !== FORMAT_VERSION) throw new Error(`Unsupported terrain parcel version ${version}`);
  if (dv.getUint16(6, true) !== VERTICES_PER_PARCEL)
    throw new Error('Unsupported terrain grid size');
  if (dv.getFloat32(12, true) !== STORED_SCALE) throw new Error('Unsupported terrain height step');
  const { col, row } = field.parcelOrigin(parcel);
  for (let j = 0; j < VERTICES_PER_PARCEL; j++) {
    for (let i = 0; i < VERTICES_PER_PARCEL; i++) {
      const h = dv.getUint16(HEADER_BYTES + (j * VERTICES_PER_PARCEL + i) * 2, true) * STORED_SCALE;
      field.heights[field.index(col + i, row + j)] = Math.min(field.maxHeight, h);
    }
  }
  for (let j = 0; j < CELLS_PER_PARCEL; j++) {
    for (let i = 0; i < CELLS_PER_PARCEL; i++) {
      const layer = bytes[HEADER_BYTES + HEIGHT_BYTES + j * CELLS_PER_PARCEL + i];
      // A layer this version doesn't know shows as the first.
      field.paint[field.cellIndex(col + i, row + j)] = layer < MAX_PAINT_LAYERS ? layer : 0;
    }
  }
}

export function encodeSettings(settings: TerrainSettings): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(settings, null, 2) + '\n');
}

/** Settings from `terrain.json`, with defaults for anything missing or malformed. */
export function decodeSettings(bytes: Uint8Array | null): TerrainSettings {
  if (!bytes) return DEFAULT_SETTINGS;
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes));
    const lock = typeof raw?.edges?.lock === 'boolean' ? raw.edges.lock : DEFAULT_EDGES.lock;
    const falloff = Number.isFinite(raw?.edges?.falloff)
      ? Math.max(0, raw.edges.falloff)
      : DEFAULT_EDGES.falloff;
    return { version: 1, edges: { lock, falloff }, layers: decodeLayers(raw?.layers) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function decodeLayers(raw: unknown): PaintLayer[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PAINT_LAYERS) {
    return DEFAULT_SETTINGS.layers;
  }
  const layers: PaintLayer[] = [];
  for (const item of raw) {
    const { id, name, texture } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !LAYER_ID.test(id)) return DEFAULT_SETTINGS.layers;
    if (typeof texture !== 'string' || !TEXTURE_PATH.test(texture)) return DEFAULT_SETTINGS.layers;
    if (layers.some(l => l.id === id)) return DEFAULT_SETTINGS.layers;
    layers.push({ id, name: typeof name === 'string' ? name : id, texture });
  }
  return layers;
}
