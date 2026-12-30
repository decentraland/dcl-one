import type { ColorVariation, MeshDetail } from './codec';
import type { Coords, TerrainField } from './field';
import { CELL_HOLE, CELL_OPEN, PARCEL_SIZE } from './field';
import { TEXTURE_TILE_METRES } from './layers';
import { fbm } from './noise';
import type { Side } from './rtin';
import { OPPOSITE, edgeVertices, rtinErrors, rtinTriangles, sideIndex } from './rtin';
import type { ClipMesh, HalfPlane, HoleOutline } from './hole-outline';
import { cellDiagonals, clipTriangles, holeOutline } from './hole-outline';

/**
 * Geometry in a chunk's local space: scene axes (x east, y up, z north), origin at the
 * parcel's south-west corner, where the chunk entity's Transform sits.
 */
export type ChunkMesh = {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** Texture coordinates in tiles, two per vertex. */
  uvs?: Float32Array;
  /** Linear RGBA, four per vertex: a gentle darkening in hollows, and a soft edge's alpha. */
  colors?: Float32Array;
};

/** The ground's triangles drawn with one paint layer. */
export type ChunkPart = { layer: number; indices: Uint32Array };

export type ChunkGeometry = {
  /** The visible ground, raised by `VISIBLE_LIFT`; its triangles split by layer in `parts`. */
  ground: ChunkMesh;
  parts: ChunkPart[];
  /** The invisible collision surface, at the heights themselves. */
  collider: ChunkMesh;
};

export type ChunkOptions = {
  detail: MeshDetail;
  /** How far each layer's border wanders, in metres, by layer number; the length is the layer count. */
  layerEdges: number[];
  /** Metres the walls around holes reach down; 0 or absent for none. */
  holeWall?: number;
  /** Steep faces take their texture coordinates from the side. */
  projection?: boolean;
  /** Large patches of ground turn and shift their texture, so its repeats don't line up. */
  breakUp?: boolean;
  variation?: ColorVariation;
};

/**
 * How far the visible ground sits above its heights. Ground flat at 0 would lie on a
 * viewport's own floor and flicker between the two; the collider stays at the heights.
 */
export const VISIBLE_LIFT = 0.03;
/** Features of the noise a paint border wanders along, in metres, coarsest first. */
const BORDER_NOISE_SIZE = 1.6;
const BORDER_NOISE_OCTAVES = 3;

/** How far the simplified ground may stray from the heights, in metres, per detail setting. */
export const DETAIL_TOLERANCE: Record<MeshDetail, number> = {
  exact: -1,
  balanced: 0.02,
  light: 0.06,
};
/**
 * Spacing, in metres, of the vertices a soft paint border or a tint change keeps per detail
 * setting; 0 keeps every one. A coarser lattice draws a border along larger triangles and
 * blends a tint over them: softer, with far fewer triangles.
 */
export const BORDER_SPACING: Record<MeshDetail, number> = {
  exact: 0,
  balanced: 0.5,
  light: 1,
};
const COLLIDER_TOLERANCE = 0.05;
/** Shortest collider triangle side, in metres: a collider needs no finer steps than a foot. */
const COLLIDER_MIN_SPAN = 1;

/** Least change of a tint channel (0..255) between two vertices that keeps both in the mesh. */
const TINT_STEP = 6;
/** Longest triangle leg, in metres, while colour variation is on: its patches need vertices. */
const VARIATION_SPAN = 4;
/** A face steeper than this (its normal's y below it) takes its texture from the side. */
const SIDE_PROJECTION_Y = 0.6;
/**
 * Half the span, in metres, of ground whose slope decides a face's projection: bumps smaller
 * than this keep the texture from above, so it doesn't flip face by face on rough ground.
 */
const PROJECTION_SLOPE_SPAN = 1.5;
/** A face this close to vertical (a hole wall, a sheer step) always takes its texture from the side. */
const WALL_FACE_Y = 0.2;
/** Walls around holes are a little darker than the ground above them. */
const WALL_SHADE = 0.8;
/**
 * The part of a chunk that closes holes from below: black, so a hole reads as a dark pit
 * instead of showing whatever a viewport draws under the scene. Not a paint layer.
 */
export const HOLE_BACKING_LAYER = 255;
/** Least depth, in metres, of the black floor under a hole when its walls are shallower. */
export const HOLE_BACKING_DEPTH = 1;

/** Shade of the deepest hollow; flat ground and ridges stay at 1. */
const MIN_HOLLOW_SHADE = 0.85;
/** Darkening per unit of curvature (1/m) in hollows. */
const HOLLOW_DARKENING = 0.12;

/** Scene position of a parcel's south-west corner, where its chunk entity sits. */
export function chunkOrigin(field: TerrainField, parcel: Coords): { x: number; z: number } {
  return {
    x: (parcel.x - field.layout.base.x) * PARCEL_SIZE,
    z: (parcel.y - field.layout.base.y) * PARCEL_SIZE,
  };
}

/**
 * A parcel's ground and collider, simplified to `options.detail`. Where two paint layers meet,
 * the border wanders up to the layers' edge widths along a noise line through the ground's
 * own triangles, which are split along it: an opaque, ragged border with no overlay.
 */
export function buildChunkGeometry(
  field: TerrainField,
  parcel: Coords,
  options: ChunkOptions,
  cache: GeometryCache = new Map(),
): ChunkGeometry {
  const memo = <T>(key: string, p: Coords, make: () => T): T => {
    const k = `${key}:${p.x},${p.y}`;
    if (!cache.has(k)) cache.set(k, make());
    return cache.get(k) as T;
  };
  const paintOf = (p: Coords) => memo('paint', p, () => paintWindow(field, p, options, holesOf));
  const holesOf = (p: Coords) => memo('holes', p, () => holeVertices(field, p));
  const paint = paintOf(parcel);

  const tolerance = DETAIL_TOLERANCE[options.detail];
  const groundTriangles = seamlessTriangles(
    field,
    parcel,
    tolerance,
    1,
    p => paintOf(p).forcedVertex,
    (p, make) => memo(`ground${tolerance}`, p, make),
  );
  const nearHoles = holesOf(parcel).includes(1);
  // Near a hole the collider follows the cut outline, which needs its finest cells there.
  const colliderSpan = nearHoles ? 1 : Math.max(1, Math.round(COLLIDER_MIN_SPAN / field.cellSize));
  const colliderTriangles = seamlessTriangles(
    field,
    parcel,
    COLLIDER_TOLERANCE,
    colliderSpan,
    holesOf,
    (p, make) => memo(`collider${colliderSpan}`, p, make),
  );

  let { ground, parts } = paintedGround(field, parcel, groundTriangles, paint, options);
  let collider = meshFromGrid(field, parcel, colliderTriangles, 0, false);
  if (nearHoles) {
    const side = field.verticesPerParcel;
    const groundOutline = outlineOf(
      field,
      parcel,
      cellDiagonals(groundTriangles, side),
      VISIBLE_LIFT,
    );
    const colliderOutline = outlineOf(field, parcel, cellDiagonals(colliderTriangles, side), 0);
    ({ mesh: ground, parts } = clipToOutline(field, ground, parts, groundOutline));
    collider = clipToOutline(field, collider, [], colliderOutline).mesh;
    const wall = options.holeWall ?? 0;
    if (wall > 0) {
      ({ mesh: ground, parts } = withWalls(
        field,
        parcel,
        ground,
        parts,
        groundOutline,
        wall,
        paint,
        options,
      ));
      collider = withWalls(field, parcel, collider, [], colliderOutline, wall, paint, options).mesh;
    }
    ({ mesh: ground, parts } = withHoleBacking(field, parcel, ground, parts, groundOutline, wall));
  }
  if (options.projection) {
    ({ mesh: ground, parts } = projectFaces(field, ground, parts, chunkOrigin(field, parcel)));
  }
  if (options.breakUp) {
    ({ mesh: ground, parts } = breakUpRepeats(ground, parts, chunkOrigin(field, parcel)));
  }
  return { ground, parts, collider };
}

/**
 * Work `buildChunkGeometry` shares between parcels: each parcel's paint borders, hole
 * vertices and simplified triangles, which its neighbours read for their seams. Pass one
 * cache to the parcels of one bake, over one unchanged field and the same options.
 */
export type GeometryCache = Map<string, unknown>;

/** Triangles a chunk draws; the collider isn't drawn. */
export function visibleTriangles(geometry: ChunkGeometry): number {
  return geometry.ground.indices.length / 3;
}

/** A parcel's heights as a row-major grid of its own. */
function parcelHeights(field: TerrainField, parcel: Coords): Float32Array {
  const side = field.verticesPerParcel;
  const { col, row } = field.parcelOrigin(parcel);
  const heights = new Float32Array(side * side);
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) heights[j * side + i] = field.heightAt(col + i, row + j);
  }
  return heights;
}

const SIDE_NEIGHBOUR: Record<Side, Coords> = {
  west: { x: -1, y: 0 },
  east: { x: 1, y: 0 },
  south: { x: 0, y: -1 },
  north: { x: 0, y: 1 },
};

/**
 * A parcel's triangles, with the vertices of each side it shares with another of the
 * scene's parcels forced to what either of the two keeps on its own, so both meet exactly.
 */
function seamlessTriangles(
  field: TerrainField,
  parcel: Coords,
  tolerance: number,
  minSpan: number,
  forcedOf: ((parcel: Coords) => Uint8Array) | undefined,
  memo: (parcel: Coords, make: () => Uint32Array) => Uint32Array = (_p, make) => make(),
): Uint32Array {
  const side = field.verticesPerParcel;
  const own = (p: Coords) =>
    memo(p, () => {
      const base = forcedOf ? forcedOf(p) : null;
      return rtinTriangles(
        rtinErrors(parcelHeights(field, p), side, base ? i => base[i] === 1 : undefined),
        side,
        tolerance,
        minSpan,
      );
    });
  const alone = own(parcel);
  const mine = edgeVertices(alone, side);
  const seam = new Set<number>();
  let shared = false;
  for (const s of Object.keys(SIDE_NEIGHBOUR) as Side[]) {
    const offset = SIDE_NEIGHBOUR[s];
    const neighbour = { x: parcel.x + offset.x, y: parcel.y + offset.y };
    if (!field.isOwned(neighbour)) continue;
    shared = true;
    const theirs = edgeVertices(own(neighbour), side)[OPPOSITE[s]];
    for (const t of mine[s]) seam.add(sideIndex(s, t, side));
    for (const t of theirs) seam.add(sideIndex(s, t, side));
  }
  if (!shared) return alone;
  const forced = forcedOf?.(parcel);
  const withSeam = (i: number) => seam.has(i) || forced?.[i] === 1;
  return rtinTriangles(
    rtinErrors(parcelHeights(field, parcel), side, withSeam),
    side,
    tolerance,
    minSpan,
  );
}

/** Whether a field cell is a hole of the scene; cells off the scene are not. */
const isHole = (field: TerrainField, col: number, row: number) =>
  col >= 0 &&
  row >= 0 &&
  col < field.cellColumns &&
  row < field.cellRows &&
  field.ownsCell(col, row) &&
  (field.flags[field.cellIndex(col, row)] & CELL_HOLE) !== 0;

/**
 * Per parcel vertex, 1 for the corners of every cell that is a hole or touches one, so a
 * hole's border keeps its vertices in both the ground and the collider, and the two
 * parcels on either side of a seam cut it at the same points.
 */
function holeVertices(field: TerrainField, parcel: Coords): Uint8Array {
  const side = field.verticesPerParcel;
  const cells = field.cellsPerParcel;
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const forced = new Uint8Array(side * side);
  // The holes of the parcel's cells and the ring around them, read once.
  const wide = cells + 2;
  const hole = new Uint8Array(wide * wide);
  let any = false;
  for (let j = 0; j < wide; j++) {
    for (let i = 0; i < wide; i++) {
      if (!isHole(field, col0 + i - 1, row0 + j - 1)) continue;
      hole[j * wide + i] = 1;
      any = true;
    }
  }
  if (!any) return forced;
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const at = (j + 1) * wide + i + 1;
      const near =
        hole[at - wide - 1] |
        hole[at - wide] |
        hole[at - wide + 1] |
        hole[at - 1] |
        hole[at] |
        hole[at + 1] |
        hole[at + wide - 1] |
        hole[at + wide] |
        hole[at + wide + 1];
      if (!near) continue;
      forced[j * side + i] = 1;
      forced[j * side + i + 1] = 1;
      forced[(j + 1) * side + i] = 1;
      forced[(j + 1) * side + i + 1] = 1;
    }
  }
  return forced;
}

/** A cell's eight neighbours. */
const AROUND = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
] as const;

/** The paint around a parcel: each cell's layer, the borders and which vertices stay. */
type PaintWindow = {
  /** Per parcel vertex: 1 where the mesh must keep the vertex (a paint border or its band). */
  forcedVertex: Uint8Array;
  /** Per parcel cell: the layer it shows. */
  layerOf: Uint8Array;
  /**
   * Per layer near a wandering border: per parcel vertex, metres to the nearest vertex
   * touching one of its cells; null for a layer with none nearby, or with no border to wander.
   */
  distances: Array<Float32Array | null>;
  /** Per parcel cell: 1 for a hole. */
  hole: Uint8Array;
};

/**
 * Work out each of a parcel's cells' layer and, where layers with an edge width meet, every
 * layer's distance from each vertex. A border wanders up to its layers' widths, so cells
 * that close to another layer keep their vertices.
 */
function paintWindow(
  field: TerrainField,
  parcel: Coords,
  options: ChunkOptions,
  holesOf: (parcel: Coords) => Uint8Array = p => holeVertices(field, p),
): PaintWindow {
  const { layerEdges } = options;
  const side = field.verticesPerParcel;
  const cells = field.cellsPerParcel;
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const layerCount = layerEdges.length;
  const widest = Math.max(0, ...layerEdges);
  const reach = Math.ceil(widest / field.cellSize) + 1;
  // Every cell's layer over the window the borders read, once: -1 off the scene.
  const margin = reach + 1;
  const wide = cells + 2 * margin;
  const layers = new Int16Array(wide * wide);
  for (let j = 0; j < wide; j++) {
    const row = row0 + j - margin;
    for (let i = 0; i < wide; i++) {
      const col = col0 + i - margin;
      let layer = -1;
      if (col >= 0 && row >= 0 && col < field.cellColumns && row < field.cellRows) {
        if (field.ownsCell(col, row)) {
          const painted = field.paint[field.cellIndex(col, row)];
          layer = painted < layerCount ? painted : 0;
        }
      }
      layers[j * wide + i] = layer;
    }
  }
  const layerAt = (col: number, row: number) =>
    layers[(row - row0 + margin) * wide + (col - col0 + margin)];

  const layerOf = new Uint8Array(cells * cells);
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) layerOf[j * cells + i] = layerAt(col0 + i, row0 + j);
  }

  // Each layer's distance from a vertex, over a window wide enough for the widest border.
  const span = side + 2 * reach;
  const distances: Array<Float32Array | null> = new Array(layerCount).fill(null);
  const present = new Set<number>();
  if (widest > 0) {
    for (let j = -reach; j < cells + reach; j++) {
      for (let i = -reach; i < cells + reach; i++) {
        const layer = layerAt(col0 + i, row0 + j);
        if (layer >= 0) present.add(layer);
      }
    }
  }
  if (present.size >= 2) {
    for (const layer of present) {
      const window = vertexDistance(span, reach, layer, layerAt, col0, row0);
      const d = new Float32Array(side * side);
      for (let j = 0; j < side; j++) {
        for (let i = 0; i < side; i++) {
          d[j * side + i] = window[(j + reach) * span + (i + reach)] * field.cellSize;
        }
      }
      distances[layer] = d;
    }
  }

  const forcedVertex = new Uint8Array(side * side);
  const step = Math.max(1, Math.round(BORDER_SPACING[options.detail] / field.cellSize));
  /**
   * Keep a cell's corners near a border that wanders `width` metres: all of them, or for a
   * soft border only those on a lattice `step` cells apart (aligned across the scene, so
   * neighbours agree), where it moves by under half a step. A hard border keeps every vertex,
   * so its paint never spills.
   */
  const onLattice = (i: number, j: number) => (col0 + i) % step === 0 && (row0 + j) % step === 0;
  const force = (i: number, j: number, width: number) => {
    const coarse = step > 1 && width >= field.cellSize;
    for (const [ci, cj] of [
      [i, j],
      [i + 1, j],
      [i, j + 1],
      [i + 1, j + 1],
    ]) {
      if (coarse && !onLattice(ci, cj)) continue;
      forcedVertex[cj * side + ci] = 1;
    }
  };
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const own = layerOf[j * cells + i];
      // A paint border keeps its vertices, so a cell's layer never spills into the next.
      let border = Number.POSITIVE_INFINITY;
      for (const [di, dj] of AROUND) {
        const layer = layerAt(col0 + i + di, row0 + j + dj);
        if (layer < 0 || layer === own) continue;
        border = Math.min(border, Math.max(layerEdges[layer], layerEdges[own]));
      }
      if (border < Number.POSITIVE_INFINITY) {
        force(i, j, border);
        continue;
      }
      // Within reach of a wandering border.
      let near = Number.POSITIVE_INFINITY;
      distances.forEach((d, layer) => {
        if (!d || layer === own) return;
        const edge = Math.max(layerEdges[layer], layerEdges[own]);
        const reached =
          Math.min(
            d[j * side + i],
            d[j * side + i + 1],
            d[(j + 1) * side + i],
            d[(j + 1) * side + i + 1],
          ) <
          edge + field.cellSize;
        if (reached) near = Math.min(near, edge);
      });
      if (near < Number.POSITIVE_INFINITY) force(i, j, near);
    }
  }

  // Hole borders, tint changes and, with colour variation, a lattice its patches show on.
  const holes = holesOf(parcel);
  const hole = new Uint8Array(cells * cells);
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) if (isHole(field, col0 + i, row0 + j)) hole[j * cells + i] = 1;
  }
  const lattice =
    (options.variation?.strength ?? 0) > 0
      ? Math.max(1, Math.round(VARIATION_SPAN / field.cellSize))
      : 0;
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const v = j * side + i;
      if (holes[v] || (lattice && i % lattice === 0 && j % lattice === 0)) forcedVertex[v] = 1;
      // Tint blends between the vertices kept, so lower detail keeps only the lattice's.
      else if (onLattice(i, j) && tintChanges(field, col0 + i, row0 + j)) forcedVertex[v] = 1;
    }
  }
  return { forcedVertex, layerOf, distances, hole };
}

/** Whether a vertex's tint differs from a neighbour's enough to keep it in the mesh. */
function tintChanges(field: TerrainField, col: number, row: number): boolean {
  const { tint } = field;
  const at = field.index(col, row) * 3;
  for (const [dc, dr] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    const c = col + dc;
    const r = row + dr;
    if (c < 0 || r < 0 || c >= field.columns || r >= field.rows) continue;
    const other = field.index(c, r) * 3;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(tint[at + k] - tint[other + k]) >= TINT_STEP) return true;
    }
  }
  return false;
}

/**
 * Distance in cells from each vertex of a window to the nearest vertex touching a cell of
 * `layer`, by a two-pass chamfer transform (sides 1, diagonals √2).
 */
function vertexDistance(
  span: number,
  reach: number,
  layer: number,
  layerAt: (col: number, row: number) => number,
  col0: number,
  row0: number,
): Float32Array {
  const d = new Float32Array(span * span).fill(Number.POSITIVE_INFINITY);
  for (let j = 0; j < span; j++) {
    for (let i = 0; i < span; i++) {
      // Vertex (i, j) of the window touches cells (i-1..i, j-1..j) of the window.
      const ci = col0 + i - reach;
      const cj = row0 + j - reach;
      if (
        layerAt(ci - 1, cj - 1) === layer ||
        layerAt(ci, cj - 1) === layer ||
        layerAt(ci - 1, cj) === layer ||
        layerAt(ci, cj) === layer
      ) {
        d[j * span + i] = 0;
      }
    }
  }
  const diag = Math.SQRT2;
  for (let j = 0; j < span; j++) {
    for (let i = 0; i < span; i++) {
      const k = j * span + i;
      let v = d[k];
      if (i > 0) v = Math.min(v, d[k - 1] + 1);
      if (j > 0) {
        v = Math.min(v, d[k - span] + 1);
        if (i > 0) v = Math.min(v, d[k - span - 1] + diag);
        if (i < span - 1) v = Math.min(v, d[k - span + 1] + diag);
      }
      d[k] = v;
    }
  }
  for (let j = span - 1; j >= 0; j--) {
    for (let i = span - 1; i >= 0; i--) {
      const k = j * span + i;
      let v = d[k];
      if (i < span - 1) v = Math.min(v, d[k + 1] + 1);
      if (j < span - 1) {
        v = Math.min(v, d[k + span] + 1);
        if (i < span - 1) v = Math.min(v, d[k + span + 1] + diag);
        if (i > 0) v = Math.min(v, d[k + span - 1] + diag);
      }
      d[k] = v;
    }
  }
  return d;
}

/**
 * A mesh over the grid vertices the triangles use, raised by `lift`. Normals come from the
 * whole field, so a vertex on a parcel edge gets the same normal in both chunks.
 */
function meshFromGrid(
  field: TerrainField,
  parcel: Coords,
  triangles: Uint32Array,
  lift: number,
  visible: boolean,
): ChunkMesh {
  const side = field.verticesPerParcel;
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const slot = firstUseSlots(triangles, side);
  const grid: number[] = [];
  slot.forEach((s, index) => {
    if (s >= 0) grid[s] = index;
  });
  const count = grid.length;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = visible ? new Float32Array(count * 2) : undefined;
  const colors = visible ? new Float32Array(count * 4) : undefined;
  grid.forEach((index, v) => {
    const i = index % side;
    const j = Math.floor(index / side);
    writeVertex(
      field,
      col0 + i,
      row0 + j,
      i,
      j,
      lift,
      v,
      positions,
      normals,
      uvs,
      colors,
      1,
      undefined,
    );
  });
  const indices = new Uint32Array(triangles.length);
  for (let k = 0; k < triangles.length; k++) indices[k] = slot[triangles[k]];
  return { positions, normals, indices, ...(uvs ? { uvs, colors } : {}) };
}

function writeVertex(
  field: TerrainField,
  col: number,
  row: number,
  i: number,
  j: number,
  lift: number,
  v: number,
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array | undefined,
  colors: Float32Array | undefined,
  alpha: number,
  variation: ColorVariation | undefined,
) {
  positions[v * 3] = i * field.cellSize;
  positions[v * 3 + 1] = field.heightAt(col, row) + lift;
  positions[v * 3 + 2] = j * field.cellSize;
  const n = normalAt(field, col, row);
  normals[v * 3] = n.x;
  normals[v * 3 + 1] = n.y;
  normals[v * 3 + 2] = n.z;
  if (uvs) {
    uvs[v * 2] = (i * field.cellSize) / TEXTURE_TILE_METRES;
    uvs[v * 2 + 1] = (j * field.cellSize) / TEXTURE_TILE_METRES;
  }
  if (colors) {
    const shade = hollowShade(field, col, row);
    const t = field.index(col, row) * 3;
    const varied = variationAt(field.xOf(col), field.zOf(row), variation, steepBoost(n.y));
    colors.set(
      [
        shade * srgbToLinear(field.tint[t]) * varied[0],
        shade * srgbToLinear(field.tint[t + 1]) * varied[1],
        shade * srgbToLinear(field.tint[t + 2]) * varied[2],
        alpha,
      ],
      v * 4,
    );
  }
}

const LINEAR = Array.from({ length: 256 }, (_, i) => Math.pow(i / 255, 2.2));
export const srgbToLinear = (byte: number) => LINEAR[byte];

/** How much more the variation shows on steep ground, where rock is, at its steepest. */
const STEEP_VARIATION = 1.2;

/** The variation's boost for a surface whose normal points up by `ny`: 1 on the flat. */
export function steepBoost(ny: number): number {
  const steep = Math.min(1, Math.max(0, (0.95 - ny) / 0.35));
  return 1 + STEEP_VARIATION * steep;
}

/**
 * The colour multiplier of large-scale variation at a scene position: soft patches up to a
 * third darker (more on steep ground, by `boost`), slightly warmer or cooler, so a texture's
 * repeats break up. 1s when off.
 */
export function variationAt(
  x: number,
  z: number,
  variation: ColorVariation | undefined,
  boost = 1,
): [number, number, number] {
  const strength = variation?.strength ?? 0;
  if (strength <= 0) return [1, 1, 1];
  const size = variation!.size;
  const dark = fbm(x, z, 4111, size, 3);
  const warm = fbm(x, z, 6007, size * 0.7, 2);
  const lum = Math.max(0.25, 1 - strength * 0.35 * boost * dark);
  return [lum * (1 - strength * 0.12 * (1 - warm)), lum, lum * (1 - strength * 0.12 * warm)];
}

/** The cell under a grid triangle's centre, as a parcel cell index. */
function cellOfTriangle(triangles: Uint32Array, t: number, side: number): number {
  let x = 0;
  let y = 0;
  for (let k = 0; k < 3; k++) {
    x += triangles[t + k] % side;
    y += Math.floor(triangles[t + k] / side);
  }
  const cells = side - 1;
  return Math.min(cells - 1, Math.floor(y / 3)) * cells + Math.min(cells - 1, Math.floor(x / 3));
}

/** Each grid vertex's place in a mesh that lists the triangles' vertices in first-use order. */
function firstUseSlots(triangles: Uint32Array, side: number): Int32Array {
  const slot = new Int32Array(side * side).fill(-1);
  let next = 0;
  for (const index of triangles) if (slot[index] < 0) slot[index] = next++;
  return slot;
}

/** A ground vertex: grid vertex `a`, or the point `t` of the way from `a` to grid vertex `b`. */
type GroundVertex = { a: number; b: number; t: number };

/**
 * The ground mesh and its parts by layer. Away from wandering borders a triangle shows the
 * layer of the cell under its centre. Near one, each vertex scores every layer by its
 * distance to that layer's cells plus a noise as strong as the layer's edge width; a
 * triangle whose vertices two layers win is cut where their scores are equal, so the border
 * runs through the triangles as a wavy line. The cut's points depend only on the edge they
 * lie on, so neighbouring triangles and chunks share them.
 */
function paintedGround(
  field: TerrainField,
  parcel: Coords,
  triangles: Uint32Array,
  paint: PaintWindow,
  options: ChunkOptions,
): { ground: ChunkMesh; parts: ChunkPart[] } {
  const { layerEdges } = options;
  const side = field.verticesPerParcel;
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const wanders = paint.distances.some(d => d !== null);

  const scoreCache = new Map<number, Float32Array>();
  const scores = (index: number): Float32Array => {
    let found = scoreCache.get(index);
    if (found) return found;
    found = new Float32Array(layerEdges.length).fill(Number.NEGATIVE_INFINITY);
    const x = (col0 + (index % side)) * field.cellSize;
    const z = (row0 + Math.floor(index / side)) * field.cellSize;
    paint.distances.forEach((d, layer) => {
      if (!d) return;
      const noise = fbm(x, z, 7919 * (layer + 1), BORDER_NOISE_SIZE, BORDER_NOISE_OCTAVES) - 0.5;
      found![layer] = -Math.min(d[index], 1e6) + 2 * layerEdges[layer] * noise;
    });
    scoreCache.set(index, found);
    return found;
  };
  const winner = (index: number) => {
    const s = scores(index);
    let best = 0;
    for (let l = 1; l < s.length; l++) if (s[l] > s[best]) best = l;
    return best;
  };

  const vertices: GroundVertex[] = [];
  const slots = new Map<string, number>();
  const corner = (index: number) => {
    let slot = slots.get(`${index}`);
    if (slot === undefined) {
      slot = vertices.length;
      slots.set(`${index}`, slot);
      vertices.push({ a: index, b: index, t: 0 });
    }
    return slot;
  };
  /** Where the score difference `f` crosses zero on an edge, walked from its lower index. */
  const crossing = (a: number, fa: number, b: number, fb: number) => {
    const [lo, flo, hi, fhi] = a < b ? [a, fa, b, fb] : [b, fb, a, fa];
    const key = `${lo}:${hi}`;
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = vertices.length;
      slots.set(key, slot);
      vertices.push({ a: lo, b: hi, t: flo / (flo - fhi) });
    }
    return slot;
  };
  const groups = new Map<number, number[]>();
  const emit = (layer: number, polygon: number[]) => {
    let group = groups.get(layer);
    if (!group) groups.set(layer, (group = []));
    for (let k = 1; k + 1 < polygon.length; k++) group.push(polygon[0], polygon[k], polygon[k + 1]);
  };

  for (let t = 0; t < triangles.length; t += 3) {
    const corners = [triangles[t], triangles[t + 1], triangles[t + 2]];
    const cell = cellOfTriangle(triangles, t, side);
    const cellLayer = paint.layerOf[cell];
    const band = wanders && corners.every(c => paint.forcedVertex[c] === 1);
    if (!band) {
      emit(cellLayer, corners.map(corner));
      continue;
    }
    const winners = corners.map(winner);
    const distinct = [...new Set(winners)];
    if (distinct.length === 1) {
      emit(distinct[0], corners.map(corner));
      continue;
    }
    if (distinct.length === 3) {
      // Three layers in one half cell: the one scoring best at its centre takes it.
      const mean = (layer: number) => corners.reduce((n, c) => n + scores(c)[layer], 0);
      emit(
        distinct.reduce((a, b) => (mean(b) > mean(a) ? b : a)),
        corners.map(corner),
      );
      continue;
    }
    const [first, second] = distinct;
    const f = corners.map(c => scores(c)[first] - scores(c)[second]);
    for (const [layer, inside] of [
      [first, (v: number) => v >= 0],
      [second, (v: number) => v < 0],
    ] as const) {
      const polygon: number[] = [];
      for (let k = 0; k < 3; k++) {
        const n = (k + 1) % 3;
        if (inside(f[k])) polygon.push(corner(corners[k]));
        if (inside(f[k]) !== inside(f[n])) {
          polygon.push(crossing(corners[k], f[k], corners[n], f[n]));
        }
      }
      if (polygon.length >= 3) emit(layer, polygon);
    }
  }

  const count = vertices.length;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4);
  const scratch = {
    positions: new Float32Array(6),
    normals: new Float32Array(6),
    uvs: new Float32Array(4),
    colors: new Float32Array(8),
  };
  vertices.forEach(({ a, b, t }, v) => {
    for (const [k, index] of [a, b].entries()) {
      const i = index % side;
      const j = Math.floor(index / side);
      writeVertex(
        field,
        col0 + i,
        row0 + j,
        i,
        j,
        VISIBLE_LIFT,
        k,
        scratch.positions,
        scratch.normals,
        scratch.uvs,
        scratch.colors,
        1,
        options.variation,
      );
    }
    const mix = (from: Float32Array, to: Float32Array, size: number) => {
      for (let c = 0; c < size; c++) to[v * size + c] = from[c] + (from[size + c] - from[c]) * t;
    };
    mix(scratch.positions, positions, 3);
    mix(scratch.normals, normals, 3);
    mix(scratch.uvs, uvs, 2);
    mix(scratch.colors, colors, 4);
    if (t > 0) {
      const n = normals.subarray(v * 3, v * 3 + 3);
      const length = Math.hypot(n[0], n[1], n[2]) || 1;
      n[0] /= length;
      n[1] /= length;
      n[2] /= length;
    }
  });

  const parts: ChunkPart[] = [];
  const indices: number[] = [];
  for (const layer of [...groups.keys()].sort((x, y) => x - y)) {
    const group = groups.get(layer)!;
    parts.push({ layer, indices: Uint32Array.from(group) });
    indices.push(...group);
  }
  return {
    ground: { positions, normals, uvs, colors, indices: Uint32Array.from(indices) },
    parts,
  };
}

/** A mesh with more vertices and triangles appended, the triangles grouped by layer. */
type Extra = {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  groups: Map<number, number[]>;
};

function append(
  mesh: ChunkMesh,
  parts: ChunkPart[],
  extra: Extra,
): { mesh: ChunkMesh; parts: ChunkPart[] } {
  const base = mesh.positions.length / 3;
  const join = (a: Float32Array | undefined, b: number[]) => {
    if (!a) return undefined;
    const out = new Float32Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  const byLayer = new Map<number, number[]>();
  for (const part of parts) byLayer.set(part.layer, Array.from(part.indices));
  for (const [layer, indices] of extra.groups) {
    const list = byLayer.get(layer) ?? [];
    for (const i of indices) list.push(base + i);
    byLayer.set(layer, list);
  }
  const nextParts: ChunkPart[] = [...byLayer.keys()]
    .sort((x, y) => x - y)
    .map(layer => ({ layer, indices: Uint32Array.from(byLayer.get(layer)!) }));
  const indices = new Uint32Array(
    mesh.indices.length + [...extra.groups.values()].reduce((n, g) => n + g.length, 0),
  );
  indices.set(mesh.indices);
  let at = mesh.indices.length;
  for (const group of extra.groups.values()) for (const i of group) indices[at++] = base + i;
  return {
    mesh: {
      positions: join(mesh.positions, extra.positions)!,
      normals: join(mesh.normals, extra.normals)!,
      indices:
        parts.length > 0
          ? Uint32Array.from(nextParts.flatMap(p => Array.from(p.indices)))
          : indices,
      ...(mesh.uvs ? { uvs: join(mesh.uvs, extra.uvs) } : {}),
      ...(mesh.colors ? { colors: join(mesh.colors, extra.colors) } : {}),
    },
    parts: nextParts,
  };
}

/** The hole outline of a parcel over a mesh's own cells, heights lifted as the mesh is. */
function outlineOf(
  field: TerrainField,
  parcel: Coords,
  diagonals: Uint8Array,
  lift: number,
): HoleOutline {
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  return holeOutline({
    cells: field.cellsPerParcel,
    cellSize: field.cellSize,
    isHole: (i, j) => isHole(field, col0 + i, row0 + j),
    heightAt: (i, j) => field.heightAt(col0 + i, row0 + j) + lift,
    diagonals,
  });
}

/** A mesh cut to the ground its cells keep along the outline, each part clipped on its own. */
function clipToOutline(
  field: TerrainField,
  mesh: ChunkMesh,
  parts: ChunkPart[],
  outline: HoleOutline,
): { mesh: ChunkMesh; parts: ChunkPart[] } {
  if (outline.cuts.size === 0) return { mesh, parts };
  const cells = field.cellsPerParcel;
  const s = field.cellSize;
  const cellOf = (x: number, z: number) =>
    Math.min(cells - 1, Math.max(0, Math.floor(z / s))) * cells +
    Math.min(cells - 1, Math.max(0, Math.floor(x / s)));
  const work: ClipMesh = {
    positions: Array.from(mesh.positions),
    normals: Array.from(mesh.normals),
    ...(mesh.uvs ? { uvs: Array.from(mesh.uvs) } : {}),
    ...(mesh.colors ? { colors: Array.from(mesh.colors) } : {}),
  };
  const groups =
    parts.length > 0
      ? parts.map(part => ({ layer: part.layer, indices: part.indices as ArrayLike<number> }))
      : [{ layer: -1, indices: mesh.indices as ArrayLike<number> }];
  const clipped = groups.map(group => ({
    layer: group.layer,
    indices: Uint32Array.from(clipTriangles(work, group.indices, outline.cuts, cellOf)),
  }));
  return {
    mesh: {
      positions: Float32Array.from(work.positions),
      normals: Float32Array.from(work.normals),
      indices: Uint32Array.from(clipped.flatMap(group => Array.from(group.indices))),
      ...(work.uvs ? { uvs: Float32Array.from(work.uvs) } : {}),
      ...(work.colors ? { colors: Float32Array.from(work.colors) } : {}),
    },
    parts: parts.length > 0 ? clipped.filter(group => group.indices.length > 0) : [],
  };
}

/** Whether the mesh's front faces wind counterclockwise seen from the side their normal points. */
function frontIsCounterclockwise(mesh: ChunkMesh): boolean {
  const { positions, indices, normals } = mesh;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
    const ab = [0, 1, 2].map(k => positions[b * 3 + k] - positions[a * 3 + k]);
    const ac = [0, 1, 2].map(k => positions[c * 3 + k] - positions[a * 3 + k]);
    const y = ab[2] * ac[0] - ab[0] * ac[2];
    if (Math.abs(y) < 1e-9) continue;
    return y > 0 === normals[a * 3 + 1] > 0;
  }
  return true;
}

/**
 * Walls down from the hole outline, `depth` metres, facing into the hole: each is drawn with
 * the layer of the ground beside it and textured from the side. The collider gets them too,
 * so the hole has sides to stand against. Their top edges are the points the ground is cut
 * at, so wall and ground meet with no gap.
 */
function withWalls(
  field: TerrainField,
  parcel: Coords,
  mesh: ChunkMesh,
  parts: ChunkPart[],
  outline: HoleOutline,
  depth: number,
  paint: PaintWindow,
  options: ChunkOptions,
): { mesh: ChunkMesh; parts: ChunkPart[] } {
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const origin = chunkOrigin(field, parcel);
  const extra: Extra = { positions: [], normals: [], uvs: [], colors: [], groups: new Map() };
  const visible = !!mesh.uvs;
  const ccw = frontIsCounterclockwise(mesh);
  const tint = (x: number, z: number) => {
    const col = Math.min(field.columns - 1, col0 + Math.round(x / field.cellSize));
    const row = Math.min(field.rows - 1, row0 + Math.round(z / field.cellSize));
    const t = field.index(col, row) * 3;
    const varied = variationAt(origin.x + x, origin.z + z, options.variation, steepBoost(0));
    return [0, 1, 2].map(k => WALL_SHADE * srgbToLinear(field.tint[t + k]) * varied[k]);
  };
  for (const segment of outline.segments) {
    const layer = paint.layerOf[segment.cell];
    const [nx, nz] = segment.normal;
    // Along the wall, with the hole on the left when ccw faces look at it.
    const ax = -nz;
    const az = nx;
    const start = extra.positions.length / 3;
    for (const p of segment.points) {
      const colour = tint(p.x, p.z);
      for (const y of [p.y, p.y - depth]) {
        extra.positions.push(p.x, y, p.z);
        extra.normals.push(nx, 0, nz);
        if (visible) {
          const along = ax * (origin.x + p.x) + az * (origin.z + p.z);
          extra.uvs.push(along / TEXTURE_TILE_METRES, y / TEXTURE_TILE_METRES);
          extra.colors.push(colour[0], colour[1], colour[2], 1);
        }
      }
    }
    const group = extra.groups.get(layer) ?? [];
    for (let k = 0; k + 1 < segment.points.length; k++) {
      pushQuad(group, start + k * 2, start + (k + 1) * 2, segmentFlip(segment, ccw));
    }
    extra.groups.set(layer, group);
  }
  if (extra.positions.length === 0) return { mesh, parts };
  return append(mesh, parts, extra);
}

/** Whether a wall along the segment's points must be wound the other way to face its normal. */
function segmentFlip(segment: HoleOutlineSegment, ccw: boolean): boolean {
  const [a, b] = [segment.points[0], segment.points[segment.points.length - 1]];
  // Triangle (top a, bottom a, top b) faces (−(b−a).z, 0, (b−a).x) when wound counterclockwise.
  const facing = -(b.z - a.z) * segment.normal[0] + (b.x - a.x) * segment.normal[1];
  return facing > 0 !== ccw;
}

type HoleOutlineSegment = HoleOutline['segments'][number];

/** Two triangles between the top and bottom vertices of two outline points. */
function pushQuad(group: number[], a: number, b: number, flip: boolean) {
  // a, a+1: top and bottom of the first point; b, b+1 of the second.
  if (flip) group.push(a, b, a + 1, b, b + 1, a + 1);
  else group.push(a, a + 1, b, b, a + 1, b + 1);
}

/** The black floor under a parcel's holes: its height at a cell corner, and at a point of a cell. */
export function holeFloor(field: TerrainField, parcel: Coords, wall: number) {
  const cells = field.cellsPerParcel;
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const depth = Math.max(wall, HOLE_BACKING_DEPTH);
  // On a slope a floor corner outside the outline could rise above the wall's foot and
  // show its square steps through the hole, so each corner sits at the lowest ground
  // around it: then the floor stays under every wall the cells beside it carry.
  const cornerAt = (ci: number, cj: number) => {
    let low = Infinity;
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const c = Math.min(cells, Math.max(0, ci + di));
        const r = Math.min(cells, Math.max(0, cj + dj));
        low = Math.min(low, field.heightAt(col0 + c, row0 + r));
      }
    }
    return low + VISIBLE_LIFT - depth;
  };
  /** At a point in metres from the parcel's corner, on the cell's own two triangles. */
  const at = (cell: number, x: number, z: number) => {
    const i = cell % cells;
    const j = Math.floor(cell / cells);
    const u = Math.min(1, Math.max(0, x / field.cellSize - i));
    const v = Math.min(1, Math.max(0, z / field.cellSize - j));
    const h00 = cornerAt(i, j);
    const h10 = cornerAt(i + 1, j);
    const h01 = cornerAt(i, j + 1);
    const h11 = cornerAt(i + 1, j + 1);
    return u + v <= 1
      ? h00 + u * (h10 - h00) + v * (h01 - h00)
      : h11 + (1 - u) * (h01 - h11) + (1 - v) * (h10 - h11);
  };
  return { cornerAt, at };
}

/**
 * A black floor under every cell the outline cuts, `HOLE_BACKING_DEPTH` below the ground or
 * at the walls' foot if they reach deeper, and black sides along the outline from the walls'
 * foot (or the ground's edge) down to it, so no light gets through a hole. Visible ground
 * only: the collider keeps its opening. Where the floor runs under ground that stays, the
 * sides hide it. A hole cut open (`CELL_OPEN`) gets neither, so what lies below shows through.
 */
function withHoleBacking(
  field: TerrainField,
  parcel: Coords,
  mesh: ChunkMesh,
  parts: ChunkPart[],
  outline: HoleOutline,
  wall: number,
): { mesh: ChunkMesh; parts: ChunkPart[] } {
  const cells = field.cellsPerParcel;
  const { col: col0, row: row0 } = field.parcelOrigin(parcel);
  const extra: Extra = { positions: [], normals: [], uvs: [], colors: [], groups: new Map() };
  const indices: number[] = [];
  const ccw = frontIsCounterclockwise(mesh);
  const vertex = (x: number, y: number, z: number, normal: [number, number, number]) => {
    extra.positions.push(x, y, z);
    extra.normals.push(...normal);
    if (mesh.uvs) extra.uvs.push(0, 0);
    if (mesh.colors) extra.colors.push(0, 0, 0, 1);
  };
  const { cornerAt: floorAt, at: floorIn } = holeFloor(field, parcel, wall);
  // A hole cut open has no floor, so a cave placed under it shows through. A ground cell the
  // outline cuts takes the floor of the holes beside it, open only when none of them is floored.
  const openCell = (cell: number) => {
    const col = col0 + (cell % cells);
    const row = row0 + Math.floor(cell / cells);
    const flagsAt = (c: number, r: number) =>
      isHole(field, c, r) ? field.flags[field.cellIndex(c, r)] : null;
    const own = flagsAt(col, row);
    if (own !== null) return (own & CELL_OPEN) !== 0;
    let open = false;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const flags = flagsAt(col + dc, row + dr);
        if (flags === null) continue;
        if (!(flags & CELL_OPEN)) return false;
        open = true;
      }
    }
    return open;
  };
  // The floor covers only the hole itself: each cut cell's square, clipped to the part of
  // the cell its ground gives up, so its edge follows the outline as the walls do.
  const floor: ClipMesh = { positions: [], normals: [] };
  const floorIndices: number[] = [];
  const floorCuts = new Map<number, HalfPlane[][]>();
  const away = (plane: HalfPlane): HalfPlane => ({ nx: -plane.nx, nz: -plane.nz, d: -plane.d });
  for (const [cell, kept] of outline.cuts) {
    if (openCell(cell)) continue;
    const i = cell % cells;
    const j = Math.floor(cell / cells);
    const start = floor.positions.length / 3;
    for (const [ci, cj] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]) {
      floor.positions.push(
        (i + ci) * field.cellSize,
        floorAt(i + ci, j + cj),
        (j + cj) * field.cellSize,
      );
      floor.normals.push(0, 1, 0);
    }
    if (ccw) floorIndices.push(start, start + 2, start + 1, start + 1, start + 2, start + 3);
    else floorIndices.push(start, start + 1, start + 2, start + 2, start + 1, start + 3);
    // A hole cell keeps corner pieces of ground, so its hole lies beyond all of them; a
    // ground cell keeps one piece inside its chamfers, so its hole lies beyond any one.
    if (isHole(field, col0 + i, row0 + j)) {
      if (kept.length > 0) floorCuts.set(cell, [kept.map(piece => away(piece[0]))]);
    } else {
      floorCuts.set(
        cell,
        kept[0].map(plane => [away(plane)]),
      );
    }
  }
  const s = field.cellSize;
  const floorCell = (x: number, z: number) =>
    Math.min(cells - 1, Math.max(0, Math.floor(z / s))) * cells +
    Math.min(cells - 1, Math.max(0, Math.floor(x / s)));
  const clippedFloor = clipTriangles(floor, floorIndices, floorCuts, floorCell);
  const base = extra.positions.length / 3;
  for (let v = 0; v < floor.positions.length / 3; v++) {
    vertex(
      floor.positions[v * 3],
      floor.positions[v * 3 + 1],
      floor.positions[v * 3 + 2],
      [0, 1, 0],
    );
  }
  for (const v of clippedFloor) indices.push(base + v);
  // Black sides from the foot of each wall down to the floor.
  for (const segment of outline.segments) {
    if (openCell(segment.cell)) continue;
    const bottoms = segment.points.map(p => floorIn(segment.cell, p.x, p.z));
    if (segment.points.every((p, k) => bottoms[k] >= p.y - wall - 1e-4)) continue;
    const start = extra.positions.length / 3;
    const normal: [number, number, number] = [segment.normal[0], 0, segment.normal[1]];
    segment.points.forEach((p, k) => {
      vertex(p.x, p.y - wall, p.z, normal);
      vertex(p.x, Math.min(p.y - wall, bottoms[k]), p.z, normal);
    });
    for (let k = 0; k + 1 < segment.points.length; k++) {
      pushQuad(indices, start + k * 2, start + (k + 1) * 2, segmentFlip(segment, ccw));
    }
  }
  if (indices.length === 0) return { mesh, parts };
  extra.groups.set(HOLE_BACKING_LAYER, indices);
  return append(mesh, parts, extra);
}

/** Metres across one patch whose texture turns and shifts. */
const BREAK_UP_SIZE = 14;
/** Each patch kind's turn (radians) and shift (tiles); the first leaves the texture as it is. */
const BREAK_UP_VARIANTS: { turn: number; shift: [number, number] }[] = [
  { turn: 0, shift: [0, 0] },
  { turn: 1.93, shift: [0.37, 0.71] },
  { turn: 4.12, shift: [0.83, 0.29] },
];

/**
 * Split the ground into large noise patches, each turning and shifting its texture by its
 * own amount, so a texture's repeat doesn't line up across the terrain. A vertex on a
 * patch's edge is copied, one per patch kind that uses it; the texture changes along that edge, which the
 * colour variation softens. No material or image is added.
 */
function breakUpRepeats(
  mesh: ChunkMesh,
  parts: ChunkPart[],
  origin: { x: number; z: number },
): { mesh: ChunkMesh; parts: ChunkPart[] } {
  if (!mesh.uvs) return { mesh, parts };
  const { positions } = mesh;
  const work: ClipMesh = {
    positions: Array.from(positions),
    normals: Array.from(mesh.normals),
    uvs: Array.from(mesh.uvs),
    ...(mesh.colors ? { colors: Array.from(mesh.colors) } : {}),
  };
  const kindAt = (x: number, z: number) =>
    Math.min(
      BREAK_UP_VARIANTS.length - 1,
      Math.floor(
        fbm(origin.x + x, origin.z + z, 9203, BREAK_UP_SIZE, 2) * BREAK_UP_VARIANTS.length,
      ),
    );
  const turned = (u: number, w: number, kind: number): [number, number] => {
    const { turn, shift } = BREAK_UP_VARIANTS[kind];
    return [
      u * Math.cos(turn) - w * Math.sin(turn) + shift[0],
      u * Math.sin(turn) + w * Math.cos(turn) + shift[1],
    ];
  };
  // Each vertex takes its own patch's turn in place; only a vertex a triangle of another
  // patch uses is copied, so the cost stays near the patch edges.
  const vertexCount = positions.length / 3;
  const home = new Uint8Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    home[v] = kindAt(positions[v * 3], positions[v * 3 + 2]);
    [work.uvs![v * 2], work.uvs![v * 2 + 1]] = turned(
      mesh.uvs[v * 2],
      mesh.uvs[v * 2 + 1],
      home[v],
    );
  }
  const copies = new Map<number, number>();
  const copyOf = (v: number, kind: number) => {
    if (home[v] === kind) return v;
    const key = v * BREAK_UP_VARIANTS.length + kind;
    const known = copies.get(key);
    if (known !== undefined) return known;
    const index = work.positions.length / 3;
    work.positions.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    work.normals.push(mesh.normals[v * 3], mesh.normals[v * 3 + 1], mesh.normals[v * 3 + 2]);
    work.uvs!.push(...turned(mesh.uvs![v * 2], mesh.uvs![v * 2 + 1], kind));
    if (mesh.colors) for (let k = 0; k < 4; k++) work.colors!.push(mesh.colors[v * 4 + k]);
    copies.set(key, index);
    return index;
  };
  const nextParts = parts.map(part => {
    const indices = Array.from(part.indices);
    // The hole backing is untextured black: it keeps the first patch's coordinates.
    const fixed = part.layer === HOLE_BACKING_LAYER;
    for (let t = 0; t < indices.length; t += 3) {
      let x = 0;
      let z = 0;
      for (let k = 0; k < 3; k++) {
        x += positions[indices[t + k] * 3] / 3;
        z += positions[indices[t + k] * 3 + 2] / 3;
      }
      const kind = fixed ? 0 : kindAt(x, z);
      for (let k = 0; k < 3; k++) indices[t + k] = copyOf(indices[t + k], kind);
    }
    return { layer: part.layer, indices: Uint32Array.from(indices) };
  });
  return {
    mesh: {
      positions: Float32Array.from(work.positions),
      normals: Float32Array.from(work.normals),
      uvs: Float32Array.from(work.uvs!),
      ...(work.colors ? { colors: Float32Array.from(work.colors) } : {}),
      indices: Uint32Array.from(nextParts.flatMap(part => Array.from(part.indices))),
    },
    parts: nextParts,
  };
}

/** Metres one repeat of the texture covers on a cliff: larger than on the flat, so it repeats less. */
const CLIFF_TILE_METRES = 2 * TEXTURE_TILE_METRES;
/** Turn of the texture on cliffs facing x and facing z, so neither lines up with the grid. */
const CLIFF_TURN = [0, 0.41, -0.53];
/** How much darker the mottling on cliffs gets at most, and the size of its patches. */
const CLIFF_MOTTLE = 0.22;
const CLIFF_MOTTLE_SIZE = 5;

/** Texture coordinates of a cliff point, `along` its face and `y` up, turned per axis. */
export function cliffUv(along: number, y: number, axis: number): [number, number] {
  const turn = CLIFF_TURN[axis];
  const u = along / CLIFF_TILE_METRES;
  const v = y / CLIFF_TILE_METRES;
  return [u * Math.cos(turn) - v * Math.sin(turn), u * Math.sin(turn) + v * Math.cos(turn)];
}

/**
 * Give each steep face texture coordinates from the side it faces most (x or z) instead of
 * from above, so a cliff's texture doesn't stretch down it. A vertex shared by faces that
 * project differently is split; the seam falls on a steep edge.
 */
function projectFaces(
  field: TerrainField,
  mesh: ChunkMesh,
  parts: ChunkPart[],
  origin: { x: number; z: number },
): { mesh: ChunkMesh; parts: ChunkPart[] } {
  if (!mesh.uvs) return { mesh, parts };
  const { positions } = mesh;
  const [minX, maxX] = [field.xOf(0), field.xOf(field.columns - 1)];
  const [minZ, maxZ] = [field.zOf(0), field.zOf(field.rows - 1)];
  const heightAt = (x: number, z: number) =>
    field.sample(Math.min(maxX, Math.max(minX, x)), Math.min(maxZ, Math.max(minZ, z)));
  /** The ground's normal around a scene point, over PROJECTION_SLOPE_SPAN each way. */
  const groundNormal = (x: number, z: number) => {
    const s = PROJECTION_SLOPE_SPAN;
    const nx = -(heightAt(x + s, z) - heightAt(x - s, z)) / (2 * s);
    const nz = -(heightAt(x, z + s) - heightAt(x, z - s)) / (2 * s);
    const length = Math.hypot(nx, 1, nz);
    return [nx / length, 1 / length, nz / length];
  };
  const axisOf = (a: number, b: number, c: number) => {
    const ab = [0, 1, 2].map(k => positions[b * 3 + k] - positions[a * 3 + k]);
    const ac = [0, 1, 2].map(k => positions[c * 3 + k] - positions[a * 3 + k]);
    const n = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const length = Math.hypot(n[0], n[1], n[2]) || 1;
    if (Math.abs(n[1]) / length < WALL_FACE_Y) return Math.abs(n[0]) >= Math.abs(n[2]) ? 1 : 2;
    if (Math.abs(n[1]) / length >= SIDE_PROJECTION_Y) return 0;
    let x = origin.x;
    let z = origin.z;
    for (const v of [a, b, c]) {
      x += positions[v * 3] / 3;
      z += positions[v * 3 + 2] / 3;
    }
    const ground = groundNormal(x, z);
    if (ground[1] >= SIDE_PROJECTION_Y) return 0;
    return Math.abs(ground[0]) >= Math.abs(ground[2]) ? 1 : 2;
  };
  const kept = new Map<string, number>();
  const order: Array<{ v: number; axis: number }> = [];
  const slot = (v: number, axis: number) => {
    const key = `${v}:${axis}`;
    let found = kept.get(key);
    if (found === undefined) {
      found = order.length;
      kept.set(key, found);
      order.push({ v, axis });
    }
    return found;
  };
  const remap = (indices: Uint32Array) => {
    const out = new Uint32Array(indices.length);
    for (let t = 0; t < indices.length; t += 3) {
      const axis = axisOf(indices[t], indices[t + 1], indices[t + 2]);
      for (let k = 0; k < 3; k++) out[t + k] = slot(indices[t + k], axis);
    }
    return out;
  };
  const nextParts = parts.map(part => ({ layer: part.layer, indices: remap(part.indices) }));
  const count = order.length;
  const out: ChunkMesh = {
    positions: new Float32Array(count * 3),
    normals: new Float32Array(count * 3),
    uvs: new Float32Array(count * 2),
    indices: Uint32Array.from(nextParts.flatMap(p => Array.from(p.indices))),
    ...(mesh.colors ? { colors: new Float32Array(count * 4) } : {}),
  };
  order.forEach(({ v, axis }, k) => {
    out.positions.set(positions.subarray(v * 3, v * 3 + 3), k * 3);
    out.normals.set(mesh.normals.subarray(v * 3, v * 3 + 3), k * 3);
    if (mesh.colors) out.colors!.set(mesh.colors.subarray(v * 4, v * 4 + 4), k * 4);
    const [x, y, z] = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    if (axis === 0) {
      out.uvs!.set(mesh.uvs!.subarray(v * 2, v * 2 + 2), k * 2);
      return;
    }
    // Scene coordinates, so the pattern runs on across chunk borders.
    const along = axis === 1 ? origin.z + z : origin.x + x;
    out.uvs!.set(cliffUv(along, y, axis), k * 2);
    if (mesh.colors) {
      const shade =
        1 - CLIFF_MOTTLE * fbm(along, y, axis === 1 ? 7121 : 9157, CLIFF_MOTTLE_SIZE, 2);
      for (let c = 0; c < 3; c++) out.colors![k * 4 + c] *= shade;
    }
  });
  return { mesh: out, parts: nextParts };
}

/** Darker in hollows, a stand-in for the ambient occlusion clients don't draw. */
function hollowShade(field: TerrainField, col: number, row: number): number {
  const h = field.heightAt(col, row);
  const around =
    field.heightAt(Math.max(0, col - 1), row) +
    field.heightAt(Math.min(field.columns - 1, col + 1), row) +
    field.heightAt(col, Math.max(0, row - 1)) +
    field.heightAt(col, Math.min(field.rows - 1, row + 1));
  const curvature = (around - 4 * h) / (field.cellSize * field.cellSize);
  return Math.min(1, Math.max(MIN_HOLLOW_SHADE, 1 - HOLLOW_DARKENING * Math.max(0, curvature)));
}

function normalAt(field: TerrainField, col: number, row: number) {
  const left = field.heightAt(Math.max(0, col - 1), row);
  const right = field.heightAt(Math.min(field.columns - 1, col + 1), row);
  const down = field.heightAt(col, Math.max(0, row - 1));
  const up = field.heightAt(col, Math.min(field.rows - 1, row + 1));
  const spanX = (Math.min(field.columns - 1, col + 1) - Math.max(0, col - 1)) * field.cellSize;
  const spanZ = (Math.min(field.rows - 1, row + 1) - Math.max(0, row - 1)) * field.cellSize;
  const x = -(right - left) / spanX;
  const z = -(up - down) / spanZ;
  const length = Math.hypot(x, 1, z);
  return { x: x / length, y: 1 / length, z: z / length };
}
