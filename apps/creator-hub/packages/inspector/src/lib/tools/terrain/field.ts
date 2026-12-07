/**
 * The terrain's height data for a whole scene, in memory.
 *
 * Heights live on one vertex grid over the bounding box of the scene's parcels, so the
 * row two neighbouring parcels share is a single value and their edges can never drift
 * apart. Files are split per parcel only on the way to disk (see `codec.ts`).
 *
 * Scene coordinates: the base parcel's south-west corner is the origin, a parcel `(px, py)`
 * covers x in `[(px - base.x) * 16, +16]` and z in `[(py - base.y) * 16, +16]`, as
 * `operations/set-ground.ts` places its tiles.
 */

export const PARCEL_SIZE = 16;
export const CELL_SIZE = 0.5;
export const CELLS_PER_PARCEL = PARCEL_SIZE / CELL_SIZE;
export const VERTICES_PER_PARCEL = CELLS_PER_PARCEL + 1;

export type Coords = { x: number; y: number };

export type SceneLayout = { base: Coords; parcels: Coords[] };

export type EdgeSettings = { lock: boolean; falloff: number };

export const DEFAULT_EDGES: EdgeSettings = { lock: true, falloff: 2 };

/** Paint layers a terrain can hold: each is one textured primitive per chunk. */
export const MAX_PAINT_LAYERS = 4;

export const parcelKey = (p: Coords) => `${p.x},${p.y}`;

/** The highest point a scene may reach: `log2(n + 1) * 20` metres, as the explorers apply it. */
export function sceneHeightLimit(parcelCount: number): number {
  return Math.log2(parcelCount + 1) * 20;
}

export class TerrainField {
  readonly layout: SceneLayout;
  /** Lowest parcel coordinates of the bounding box, in parcel units relative to `base`. */
  readonly minOffset: Coords;
  readonly widthParcels: number;
  readonly depthParcels: number;
  /** Vertices along x and z. */
  readonly columns: number;
  readonly rows: number;
  readonly heights: Float32Array;
  /** Cells along x and z (one fewer than vertices). */
  readonly cellColumns: number;
  readonly cellRows: number;
  /** Per cell, the paint layer it shows (0..MAX_PAINT_LAYERS - 1). */
  readonly paint: Uint8Array;
  readonly maxHeight: number;
  /** Per vertex: 1 inside the scene, falling to 0 on its outer border (see `computeEdgeWeights`). */
  edgeWeights: Float32Array;
  readonly #owned: Set<string>;

  constructor(layout: SceneLayout, edges: EdgeSettings = DEFAULT_EDGES) {
    if (layout.parcels.length === 0) throw new Error('A terrain needs at least one parcel');
    this.layout = layout;
    this.#owned = new Set(layout.parcels.map(parcelKey));
    const offsets = layout.parcels.map(p => ({ x: p.x - layout.base.x, y: p.y - layout.base.y }));
    const minX = Math.min(...offsets.map(o => o.x));
    const minY = Math.min(...offsets.map(o => o.y));
    const maxX = Math.max(...offsets.map(o => o.x));
    const maxY = Math.max(...offsets.map(o => o.y));
    this.minOffset = { x: minX, y: minY };
    this.widthParcels = maxX - minX + 1;
    this.depthParcels = maxY - minY + 1;
    this.columns = this.widthParcels * CELLS_PER_PARCEL + 1;
    this.rows = this.depthParcels * CELLS_PER_PARCEL + 1;
    this.heights = new Float32Array(this.columns * this.rows);
    this.cellColumns = this.columns - 1;
    this.cellRows = this.rows - 1;
    this.paint = new Uint8Array(this.cellColumns * this.cellRows);
    this.maxHeight = sceneHeightLimit(layout.parcels.length);
    this.edgeWeights = this.computeEdgeWeights(edges);
  }

  isOwned(parcel: Coords): boolean {
    return this.#owned.has(parcelKey(parcel));
  }

  index(col: number, row: number): number {
    return row * this.columns + col;
  }

  /** Scene x of a vertex column. */
  xOf(col: number): number {
    return this.minOffset.x * PARCEL_SIZE + col * CELL_SIZE;
  }

  /** Scene z of a vertex row. */
  zOf(row: number): number {
    return this.minOffset.y * PARCEL_SIZE + row * CELL_SIZE;
  }

  /** First vertex column and row of a parcel. */
  parcelOrigin(parcel: Coords): { col: number; row: number } {
    return {
      col: (parcel.x - this.layout.base.x - this.minOffset.x) * CELLS_PER_PARCEL,
      row: (parcel.y - this.layout.base.y - this.minOffset.y) * CELLS_PER_PARCEL,
    };
  }

  cellIndex(cellCol: number, cellRow: number): number {
    return cellRow * this.cellColumns + cellCol;
  }

  /** The parcel a cell lies in; cells never straddle a parcel line. */
  parcelOfCell(cellCol: number, cellRow: number): Coords {
    return {
      x: Math.floor(cellCol / CELLS_PER_PARCEL) + this.minOffset.x + this.layout.base.x,
      y: Math.floor(cellRow / CELLS_PER_PARCEL) + this.minOffset.y + this.layout.base.y,
    };
  }

  /** The parcels whose area contains a vertex (one, two on an edge, up to four on a corner). */
  parcelsOfVertex(col: number, row: number): Coords[] {
    const result: Coords[] = [];
    const cols =
      col % CELLS_PER_PARCEL === 0
        ? [col / CELLS_PER_PARCEL - 1, col / CELLS_PER_PARCEL]
        : [Math.floor(col / CELLS_PER_PARCEL)];
    const rows =
      row % CELLS_PER_PARCEL === 0
        ? [row / CELLS_PER_PARCEL - 1, row / CELLS_PER_PARCEL]
        : [Math.floor(row / CELLS_PER_PARCEL)];
    for (const c of cols) {
      for (const r of rows) {
        if (c < 0 || r < 0 || c >= this.widthParcels || r >= this.depthParcels) continue;
        result.push({
          x: c + this.minOffset.x + this.layout.base.x,
          y: r + this.minOffset.y + this.layout.base.y,
        });
      }
    }
    return result;
  }

  /**
   * The scene's parcels whose meshes a change to the vertices in a range touches. A
   * vertex's normal and shade read its neighbours, so the range grows by one vertex.
   */
  parcelsAffectedBy(colMin: number, colMax: number, rowMin: number, rowMax: number): Coords[] {
    const c0 = Math.max(0, colMin - 1);
    const c1 = Math.min(this.columns - 1, colMax + 1);
    const r0 = Math.max(0, rowMin - 1);
    const r1 = Math.min(this.rows - 1, rowMax + 1);
    const result = new Map<string, Coords>();
    const parcelCol = (col: number) =>
      Math.min(this.widthParcels - 1, Math.floor(col / CELLS_PER_PARCEL));
    const parcelRow = (row: number) =>
      Math.min(this.depthParcels - 1, Math.floor(row / CELLS_PER_PARCEL));
    // A vertex on a parcel line also belongs to the parcel before it.
    const firstCol = Math.max(0, Math.floor((c0 - 1) / CELLS_PER_PARCEL));
    const firstRow = Math.max(0, Math.floor((r0 - 1) / CELLS_PER_PARCEL));
    for (let pr = firstRow; pr <= parcelRow(r1); pr++) {
      for (let pc = firstCol; pc <= parcelCol(c1); pc++) {
        const parcel = {
          x: pc + this.minOffset.x + this.layout.base.x,
          y: pr + this.minOffset.y + this.layout.base.y,
        };
        if (this.isOwned(parcel)) result.set(parcelKey(parcel), parcel);
      }
    }
    return [...result.values()];
  }

  heightAt(col: number, row: number): number {
    return this.heights[this.index(col, row)];
  }

  /** Bilinear height at a scene position; 0 outside the grid. */
  sample(x: number, z: number): number {
    const fx = (x - this.xOf(0)) / CELL_SIZE;
    const fz = (z - this.zOf(0)) / CELL_SIZE;
    if (fx < 0 || fz < 0 || fx > this.columns - 1 || fz > this.rows - 1) return 0;
    const c0 = Math.min(Math.floor(fx), this.columns - 2);
    const r0 = Math.min(Math.floor(fz), this.rows - 2);
    const tx = fx - c0;
    const tz = fz - r0;
    const h00 = this.heightAt(c0, r0);
    const h10 = this.heightAt(c0 + 1, r0);
    const h01 = this.heightAt(c0, r0 + 1);
    const h11 = this.heightAt(c0 + 1, r0 + 1);
    return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
  }

  /** True when a scene position lies on one of the scene's parcels. */
  containsPoint(x: number, z: number): boolean {
    const px = Math.floor(x / PARCEL_SIZE) + this.layout.base.x;
    const py = Math.floor(z / PARCEL_SIZE) + this.layout.base.y;
    return this.isOwned({ x: px, y: py });
  }

  setEdges(edges: EdgeSettings) {
    this.edgeWeights = this.computeEdgeWeights(edges);
  }

  /**
   * How much a brush may move each vertex. With the edge lock on, a vertex on the scene's
   * outer border (one touching a parcel that isn't the scene's) weighs 0, rising linearly
   * to 1 at `falloff` metres inside; borders between the scene's own parcels are not edges.
   * With it off every vertex of the scene weighs 1. Vertices outside the scene always weigh 0.
   */
  computeEdgeWeights({ lock, falloff }: EdgeSettings): Float32Array {
    const { columns, rows } = this;
    const distance = new Float32Array(columns * rows).fill(Number.POSITIVE_INFINITY);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < columns; col++) {
        const touching = this.parcelsOfVertex(col, row);
        const expected =
          (col % CELLS_PER_PARCEL === 0 ? 2 : 1) * (row % CELLS_PER_PARCEL === 0 ? 2 : 1);
        const allOwned = touching.length === expected && touching.every(p => this.isOwned(p));
        if (!allOwned) distance[this.index(col, row)] = 0;
      }
    }
    // Two-pass chamfer distance transform, in cells (orthogonal 1, diagonal √2).
    const d = Math.SQRT2;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < columns; col++) {
        const i = this.index(col, row);
        let v = distance[i];
        if (col > 0) v = Math.min(v, distance[i - 1] + 1);
        if (row > 0) {
          v = Math.min(v, distance[i - columns] + 1);
          if (col > 0) v = Math.min(v, distance[i - columns - 1] + d);
          if (col < columns - 1) v = Math.min(v, distance[i - columns + 1] + d);
        }
        distance[i] = v;
      }
    }
    for (let row = rows - 1; row >= 0; row--) {
      for (let col = columns - 1; col >= 0; col--) {
        const i = this.index(col, row);
        let v = distance[i];
        if (col < columns - 1) v = Math.min(v, distance[i + 1] + 1);
        if (row < rows - 1) {
          v = Math.min(v, distance[i + columns] + 1);
          if (col < columns - 1) v = Math.min(v, distance[i + columns + 1] + d);
          if (col > 0) v = Math.min(v, distance[i + columns - 1] + d);
        }
        distance[i] = v;
      }
    }
    const weights = new Float32Array(columns * rows);
    if (!lock) {
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < columns; col++) {
          const inside = this.parcelsOfVertex(col, row).some(p => this.isOwned(p));
          weights[this.index(col, row)] = inside ? 1 : 0;
        }
      }
      return weights;
    }
    const falloffCells = Math.max(falloff / CELL_SIZE, Number.EPSILON);
    for (let i = 0; i < weights.length; i++) {
      weights[i] = Math.min(1, distance[i] / falloffCells);
    }
    return weights;
  }
}
