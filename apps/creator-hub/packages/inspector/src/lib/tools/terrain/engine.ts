/**
 * The terrain's heavy work, kept off the editor's main thread: the field as the bake reads
 * it, the ground geometry a preview draws and the model files a save writes. It runs in a
 * worker (`worker.ts`) or, where there is none, in the page (`engine-client.ts`).
 *
 * The engine holds its own copy of the field. The session sends it the parcels a brush
 * changed (`ParcelPatch`), in order, so every request reads the field as it was when the
 * request was sent: a save's bake sees its stroke, never the next one.
 */
import type { TerrainSettings, WaterBody } from './codec';
import type { CellSize, Coords, EdgeSettings } from './field';
import { CELL_HOLE, TerrainField, parcelKey } from './field';
import type { BakedGrass } from './grass';
import { bakeGrass, grassDemand } from './grass';
import type { BakedWater } from './water';
import { bakeWater, coveredWater } from './water';
import type { ChunkMesh, ChunkPart, GeometryCache } from './mesh';
import { visibleTriangles } from './mesh';
import type { BakedChunk } from './bake';
import { bakeChunk, chunkGeometry } from './bake';
import { EffectiveField } from './effective';

/** A whole field, to start from or to replace the engine's copy. */
export type FieldData = {
  layout: { base: Coords; parcels: Coords[] };
  edges: EdgeSettings;
  cellSize: CellSize;
  heights: Float32Array;
  paint: Uint8Array;
  flags: Uint8Array;
  tint: Uint8Array;
  grass: Uint8Array;
};

/** One parcel's vertices (heights, tint) and cells (paint, flags, grass). */
export type ParcelPatch = {
  parcel: Coords;
  heights: Float32Array;
  tint: Uint8Array;
  paint: Uint8Array;
  flags: Uint8Array;
  grass: Uint8Array;
};

/** A parcel's ground as a preview draws it, in the chunk's local space. */
export type PreviewChunk = {
  parcel: Coords;
  ground: ChunkMesh;
  parts: ChunkPart[];
  triangles: number;
};

export type EngineRequest =
  | { kind: 'reset'; field: FieldData; settings: TerrainSettings }
  | { kind: 'settings'; settings: TerrainSettings }
  | { kind: 'patch'; patches: ParcelPatch[] }
  | { kind: 'preview'; parcels: Coords[] }
  | { kind: 'bake'; parcels: Coords[]; ground: boolean; grass: boolean; water: WaterBody[] }
  | { kind: 'triangles'; parcels: Coords[] }
  | { kind: 'usage'; parcels: Coords[] }
  | { kind: 'sample'; points: Array<{ x: number; z: number }> };

/** What a save writes: ground chunks, each parcel's grass (null: none grows), water. */
export type EngineBake = {
  ground: BakedChunk[];
  grass: Array<{ parcel: Coords; baked: BakedGrass | null }>;
  water: Array<{ body: WaterBody; baked: BakedWater | null }>;
};

/** What the baked field uses: its layers drawn (holes aside), highest ground, grass wanted. */
export type EngineUsage = {
  layers: number[];
  highest: number;
  grass: Array<{ parcel: Coords; triangles: number }>;
};

export type EngineReply = {
  reset: null;
  settings: null;
  patch: null;
  preview: PreviewChunk[];
  bake: EngineBake;
  triangles: Array<{ parcel: Coords; triangles: number }>;
  usage: EngineUsage;
  /** The visible ground's height at each point, or null off the scene or over a hole. */
  sample: Array<number | null>;
};

/** The typed arrays a value holds, to transfer them instead of copying. */
export function buffersOf(value: unknown, into: Set<ArrayBuffer> = new Set()): ArrayBuffer[] {
  if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof ArrayBuffer) into.add(value.buffer);
  } else if (Array.isArray(value)) {
    for (const item of value) buffersOf(item, into);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) buffersOf(item, into);
  }
  return [...into];
}

/** A whole field's data, copied. */
export function fieldData(field: TerrainField, edges: EdgeSettings): FieldData {
  return {
    layout: field.layout,
    edges,
    cellSize: field.cellSize as CellSize,
    heights: field.heights.slice(),
    paint: field.paint.slice(),
    flags: field.flags.slice(),
    tint: field.tint.slice(),
    grass: field.grass.slice(),
  };
}

/** A parcel's data, copied from a field. */
export function parcelPatch(field: TerrainField, parcel: Coords): ParcelPatch {
  const side = field.verticesPerParcel;
  const cells = field.cellsPerParcel;
  const { col, row } = field.parcelOrigin(parcel);
  const heights = new Float32Array(side * side);
  const tint = new Uint8Array(side * side * 3);
  for (let j = 0; j < side; j++) {
    const at = field.index(col, row + j);
    heights.set(field.heights.subarray(at, at + side), j * side);
    tint.set(field.tint.subarray(at * 3, (at + side) * 3), j * side * 3);
  }
  const paint = new Uint8Array(cells * cells);
  const flags = new Uint8Array(cells * cells);
  const grass = new Uint8Array(cells * cells);
  for (let j = 0; j < cells; j++) {
    const at = field.cellIndex(col, row + j);
    paint.set(field.paint.subarray(at, at + cells), j * cells);
    flags.set(field.flags.subarray(at, at + cells), j * cells);
    grass.set(field.grass.subarray(at, at + cells), j * cells);
  }
  return { parcel, heights, tint, paint, flags, grass };
}

/** Write a parcel's data into a field. */
export function applyParcelPatch(field: TerrainField, patch: ParcelPatch): void {
  const side = field.verticesPerParcel;
  const cells = field.cellsPerParcel;
  const { col, row } = field.parcelOrigin(patch.parcel);
  for (let j = 0; j < side; j++) {
    const at = field.index(col, row + j);
    field.heights.set(patch.heights.subarray(j * side, (j + 1) * side), at);
    field.tint.set(patch.tint.subarray(j * side * 3, (j + 1) * side * 3), at * 3);
  }
  for (let j = 0; j < cells; j++) {
    const at = field.cellIndex(col, row + j);
    field.paint.set(patch.paint.subarray(j * cells, (j + 1) * cells), at);
    field.flags.set(patch.flags.subarray(j * cells, (j + 1) * cells), at);
    field.grass.set(patch.grass.subarray(j * cells, (j + 1) * cells), at);
  }
}

export class TerrainEngine {
  private field: TerrainField | null = null;
  private settings: TerrainSettings | null = null;
  private effective: EffectiveField | null = null;
  /** Geometry shared by parcels until the field or the settings change. */
  private cache: GeometryCache = new Map();

  handle<K extends EngineRequest['kind']>(
    request: Extract<EngineRequest, { kind: K }>,
  ): EngineReply[K] {
    const r = request as EngineRequest;
    switch (r.kind) {
      case 'reset':
        this.reset(r.field, r.settings);
        return null as EngineReply[K];
      case 'settings':
        this.settings = r.settings;
        this.effective = null;
        this.cache = new Map();
        return null as EngineReply[K];
      case 'patch':
        this.patch(r.patches);
        return null as EngineReply[K];
      case 'preview':
        return this.preview(r.parcels) as EngineReply[K];
      case 'bake':
        return this.bake(r) as EngineReply[K];
      case 'triangles':
        return this.triangles(r.parcels) as EngineReply[K];
      case 'usage':
        return this.usage(r.parcels) as EngineReply[K];
      case 'sample':
        return this.sample(r.points) as EngineReply[K];
    }
  }

  reset(data: FieldData, settings: TerrainSettings): void {
    const field = new TerrainField(data.layout, data.edges, data.cellSize);
    field.heights.set(data.heights);
    field.paint.set(data.paint);
    field.flags.set(data.flags);
    field.tint.set(data.tint);
    field.grass.set(data.grass);
    this.field = field;
    this.settings = settings;
    this.effective = null;
    this.cache = new Map();
  }

  patch(patches: ParcelPatch[]): void {
    const field = this.field;
    if (!field) return;
    for (const patch of patches) {
      if (!field.isOwned(patch.parcel)) continue;
      applyParcelPatch(field, patch);
      if (this.effective) {
        const { col, row } = field.parcelOrigin(patch.parcel);
        const n = field.cellsPerParcel;
        this.effective.update(col, row, col + n, row + n);
      }
    }
    if (patches.length > 0) this.cache = new Map();
  }

  private baked(): TerrainField {
    this.effective ??= new EffectiveField(this.field!, this.settings!.layers);
    return this.effective.field;
  }

  preview(parcels: Coords[]): PreviewChunk[] {
    const { field, settings } = this;
    if (!field || !settings) return [];
    const baked = this.baked();
    return unique(parcels)
      .filter(p => field.isOwned(p))
      .map(parcel => {
        const geometry = chunkGeometry(field, parcel, settings, baked, this.cache);
        return {
          parcel,
          ground: geometry.ground,
          parts: geometry.parts,
          triangles: visibleTriangles(geometry),
        };
      });
  }

  bake(request: Extract<EngineRequest, { kind: 'bake' }>): EngineBake {
    const { field, settings } = this;
    if (!field || !settings) return { ground: [], grass: [], water: [] };
    const baked = this.baked();
    const parcels = unique(request.parcels).filter(p => field.isOwned(p));
    const covered = coveredWater(baked, request.water);
    return {
      ground: request.ground
        ? parcels.map(parcel => bakeChunk(field, parcel, settings, baked, [], this.cache))
        : [],
      grass: request.grass
        ? parcels.map(parcel => ({ parcel, baked: bakeGrass(baked, parcel, settings) }))
        : [],
      water: request.water.map(body => ({
        body,
        baked: covered.has(body.id) ? null : bakeWater(baked, body),
      })),
    };
  }

  usage(parcels: Coords[]): EngineUsage {
    const { field, settings } = this;
    if (!field || !settings) return { layers: [], highest: 0, grass: [] };
    const baked = this.baked();
    const used = new Set<number>();
    for (let i = 0; i < baked.paint.length; i++) {
      if (!(baked.flags[i] & CELL_HOLE)) used.add(baked.paint[i]);
    }
    let highest = 0;
    for (const h of baked.heights) highest = Math.max(highest, h);
    const budget = Math.floor(settings.grass.budget / 4) * 4;
    return {
      layers: [...used],
      highest,
      grass: unique(parcels)
        .filter(p => field.isOwned(p))
        .map(parcel => ({
          parcel,
          triangles: Math.min(budget, Math.round(grassDemand(baked, parcel, settings))),
        })),
    };
  }

  sample(points: Array<{ x: number; z: number }>): Array<number | null> {
    if (!this.field || !this.settings) return points.map(() => null);
    const baked = this.baked();
    return points.map(({ x, z }) =>
      !baked.containsPoint(x, z) || baked.hasFlagAt(x, z, CELL_HOLE) ? null : baked.sample(x, z),
    );
  }

  triangles(parcels: Coords[]): Array<{ parcel: Coords; triangles: number }> {
    const { field, settings } = this;
    if (!field || !settings) return [];
    const baked = this.baked();
    return unique(parcels)
      .filter(p => field.isOwned(p))
      .map(parcel => ({
        parcel,
        triangles: visibleTriangles(chunkGeometry(field, parcel, settings, baked, this.cache)),
      }));
  }
}

const unique = (parcels: Coords[]) => [
  ...new Map(parcels.map(p => [parcelKey(p), p] as const)).values(),
];
