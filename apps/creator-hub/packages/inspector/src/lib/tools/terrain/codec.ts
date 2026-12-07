import type { Coords, EdgeSettings, TerrainField } from './field';
import { CELL_SIZE, CELLS_PER_PARCEL, DEFAULT_EDGES, VERTICES_PER_PARCEL } from './field';

/**
 * The terrain's files in the scene folder:
 *  - `assets/terrain/terrain.json`: the settings (`TerrainSettings`).
 *  - `assets/terrain/src/<x>_<y>.bin`: one parcel's heights and paint (`encodeParcel`).
 *  - `assets/terrain/chunks/<x>_<y>.<hash>.glb`: the model baked from them.
 *
 * Settings live in a file rather than an `inspector::` component because the data-layer
 * host bundled in older `sdk-commands` (the Bevy viewport's) keeps only the components it
 * knows when it saves the composite, and would drop a new one.
 */

export const TERRAIN_DIR = 'assets/terrain';
export const SETTINGS_PATH = `${TERRAIN_DIR}/terrain.json`;
export const SOURCE_DIR = `${TERRAIN_DIR}/src`;
export const CHUNK_DIR = `${TERRAIN_DIR}/chunks`;

export type TerrainSettings = {
  version: 1;
  edges: EdgeSettings;
  /** Linear RGBA of the ground material until paint layers arrive. */
  color: [number, number, number, number];
};

export const DEFAULT_SETTINGS: TerrainSettings = {
  version: 1,
  edges: DEFAULT_EDGES,
  color: [0.29, 0.38, 0.2, 1],
};

const MAGIC = 0x544c4344; // "DCLT", little-endian
const FORMAT_VERSION = 1;
const HEIGHT_SCALE = 0.01;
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
  // Paint bytes stay 0 (the first layer) until painting lands.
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
  const scale = dv.getFloat32(12, true);
  const { col, row } = field.parcelOrigin(parcel);
  for (let j = 0; j < VERTICES_PER_PARCEL; j++) {
    for (let i = 0; i < VERTICES_PER_PARCEL; i++) {
      const h = dv.getUint16(HEADER_BYTES + (j * VERTICES_PER_PARCEL + i) * 2, true) * scale;
      field.heights[field.index(col + i, row + j)] = Math.min(field.maxHeight, h);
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
    const color =
      Array.isArray(raw?.color) && raw.color.length === 4 && raw.color.every(Number.isFinite)
        ? (raw.color as TerrainSettings['color'])
        : DEFAULT_SETTINGS.color;
    return { version: 1, edges: { lock, falloff }, color };
  } catch {
    return DEFAULT_SETTINGS;
  }
}
