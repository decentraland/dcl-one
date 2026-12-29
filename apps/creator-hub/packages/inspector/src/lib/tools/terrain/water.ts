import type { Coords, TerrainField } from './field';
import { CELL_HOLE, parcelKey } from './field';
import type { ScatterWater, WaterBody, WaterStyle } from './codec';
import { TEXTURE_DIR, textureUri, waterPath } from './codec';
import type { GlbAnimation, GlbMaterial } from './glb';
import { contentHash, writeGlb } from './glb';
import type { ChunkMesh } from './mesh';
import { VISIBLE_LIFT } from './mesh';
import { fetchBytes } from './fetch-bytes';
import { encodeSmallPngRgba } from './png-write';
import waterNormal from './textures/water-waves.png';

/** The water's normal map in the scene, and the editor's copy of it. */
export const WATER_NORMAL_PATH = `${TEXTURE_DIR}/water-waves.png`;
export const WATER_NORMAL_URL: string = waterNormal;

/**
 * The ripple layers, which slide across each other so the surface never looks like one sheet
 * moving: metres one repeat covers, and the repeats each drifts along x and z in a cycle.
 */
const RIPPLE_LAYERS = [
  { tile: 8.5, drift: [1, 0] },
  { tile: 6, drift: [0, -1] },
] as const;
/**
 * Copies of each layer the model takes turns showing; each adds its blocks' triangles. With
 * nine, no slide goes further than half a metre from the middle.
 */
const RIPPLE_COPIES = 9;
/** Seconds the ripples take to be back where they started. */
const RIPPLE_CYCLE = 18;
/** Metres a side of a ripple block. */
const RIPPLE_BLOCK_METRES = 2;
/** How much of what is under it a ripple layer hides. */
const RIPPLE_ALPHA = 0.6;
/** Between the water and each layer over it, so the surfaces don't fight. */
const RIPPLE_LIFT = 0.01;
/** How far over the water the still surface along the scene's border lies, over every layer. */
const BORDER_LIFT = 0.05;
/**
 * How much lower each surface sorts than the next one over it, metres. Clients draw see-through
 * meshes farthest first, and a slide moves the ripples: sorted at the same height, the still
 * water would often draw over them. The Bevy client measures to the node, so the node sits this
 * much lower and its mesh is raised to match; the Unity client measures to the middle of the
 * mesh's bounds, so {@link lowerBounds} pulls that down as far.
 */
const DRAW_ORDER_DROP = 20;
/** A hidden copy's scale: zero would leave no inverse for its normals. */
const RIPPLE_HIDDEN = 0.0001;
/** How far under the rim the water settles by default, metres. */
const RIM_MARGIN = 0.05;
/** How deep water stands over the clicked ground where no hollow holds it, metres. */
export const OPEN_WATER_DEPTH = 0.5;
/** Steps the level of such water moves in, so hovering uneven ground redraws it seldom. */
const OPEN_WATER_STEP = 0.25;
/** Most vertices one body may cover: a whole 6 × 6 scene at 0.25 m is ~600,000. */
const MAX_REGION = 1_000_000;

/** Colour (linear RGBA) of each style; the alpha is how much of the ground it hides. */
export const WATER_COLOURS: Record<WaterStyle, [number, number, number, number]> = {
  // Deep blue, half clear.
  lake: [0.03, 0.13, 0.32, 0.72],
  // Bright turquoise, clear: the bed shows through.
  tropical: [0.02, 0.6, 0.58, 0.45],
  // Murky olive brown, almost opaque.
  swamp: [0.14, 0.15, 0.04, 0.93],
};

/** The field vertex nearest a scene point, or -1 outside the field. */
export function vertexAt(field: TerrainField, x: number, z: number): number {
  const col = Math.round((x - field.xOf(0)) / field.cellSize);
  const row = Math.round((z - field.zOf(0)) / field.cellSize);
  if (col < 0 || row < 0 || col >= field.columns || row >= field.rows) return -1;
  return field.index(col, row);
}

/** The scene point of the lowest vertex on the scene's own parcels, or null if it has none. */
export function lowestPoint(field: TerrainField): { x: number; z: number } | null {
  let best = -1;
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.columns; col++) {
      const index = field.index(col, row);
      if (best >= 0 && field.heights[index] >= field.heights[best]) continue;
      if (field.ownsVertex(col, row)) best = index;
    }
  }
  if (best < 0) return null;
  return { x: field.xOf(best % field.columns), z: field.zOf(Math.floor(best / field.columns)) };
}

const onSceneEdge = (field: TerrainField, index: number) => {
  const col = index % field.columns;
  const row = Math.floor(index / field.columns);
  if (col === 0 || row === 0 || col === field.columns - 1 || row === field.rows - 1) return true;
  return field.parcelsOfVertex(col, row).some(p => !field.isOwned(p));
};

function neighbours(field: TerrainField, index: number): number[] {
  const col = index % field.columns;
  const row = Math.floor(index / field.columns);
  const out: number[] = [];
  if (col > 0) out.push(index - 1);
  if (col < field.columns - 1) out.push(index + 1);
  if (row > 0) out.push(index - field.columns);
  if (row < field.rows - 1) out.push(index + field.columns);
  return out;
}

/**
 * The level a hollow holds before it spills: flood outward from the clicked point, lowest
 * ground first, until the flood reaches the scene's edge. Null where nothing would hold
 * water (the point is on a slope that runs off the scene, or outside it).
 */
export function spillLevel(field: TerrainField, x: number, z: number): number | null {
  const seed = vertexAt(field, x, z);
  if (seed < 0) return null;
  const seen = new Uint8Array(field.heights.length);
  const heap = new MinHeap();
  heap.push(seed, field.heights[seed]);
  seen[seed] = 1;
  let level = field.heights[seed];
  let visited = 0;
  while (heap.size > 0 && visited++ < MAX_REGION) {
    const [index, height] = heap.pop();
    level = Math.max(level, height);
    if (onSceneEdge(field, index)) {
      const rim = level - RIM_MARGIN;
      return rim > field.heights[seed] + 0.02 ? rim : null;
    }
    for (const n of neighbours(field, index)) {
      if (seen[n]) continue;
      seen[n] = 1;
      heap.push(n, field.heights[n]);
    }
  }
  return null;
}

/**
 * Every vertex's spill height at once: the lowest height a flood from it must rise to before
 * it reaches the scene's edge (the same answer {@link spillLevel} gives one point). Flooding
 * inward from the edge, lowest first, costs one pass, so hovering can look a point up.
 */
export function spillMap(field: TerrainField): Float32Array {
  const spill = new Float32Array(field.heights.length);
  const seen = new Uint8Array(field.heights.length);
  const heap = new MinHeap();
  for (let i = 0; i < field.heights.length; i++) {
    if (!onSceneEdge(field, i)) continue;
    seen[i] = 1;
    spill[i] = field.heights[i];
    heap.push(i, field.heights[i]);
  }
  while (heap.size > 0) {
    const [index, level] = heap.pop();
    for (const n of neighbours(field, index)) {
      if (seen[n]) continue;
      seen[n] = 1;
      spill[n] = Math.max(level, field.heights[n]);
      heap.push(n, spill[n]);
    }
  }
  return spill;
}

/** The level water put at a vertex would settle at, from its spill height; null if it runs off. */
export function levelFromSpill(field: TerrainField, spill: Float32Array, index: number) {
  const rim = spill[index] - RIM_MARGIN;
  return rim > field.heights[index] + 0.02 ? rim : null;
}

/**
 * The level of water put at a vertex no hollow holds: a little over the ground there, so it
 * floods all the lower ground around it and stops at the scene's edge. Null outside the
 * scene's parcels and where the height limit leaves no room above the ground.
 */
export function openWaterLevel(field: TerrainField, index: number): number | null {
  if (!field.ownsVertex(index % field.columns, Math.floor(index / field.columns))) return null;
  const ground = field.heights[index];
  const steps = Math.round((ground + OPEN_WATER_DEPTH) / OPEN_WATER_STEP);
  const level = Math.min(field.maxHeight, steps * OPEN_WATER_STEP);
  return level > ground + 0.02 ? level : null;
}

type Point2 = { x: number; z: number };

/** Most points an outline may have in all, so the Bevy viewport's line boxes stay few. */
const MAX_OUTLINE_POINTS = 1500;

/**
 * The shoreline of a flooded region: where the ground rises through `level` around it, as
 * closed or open polylines (open where it meets the scene's edge). Each crossing sits where
 * the ground meets the water between a wet vertex and its dry neighbour.
 */
export function waterOutline(field: TerrainField, region: Uint8Array, level: number): Point2[][] {
  const { columns, heights } = field;
  const cross = (a: number, b: number): Point2 => {
    // `a` is wet (below the level), `b` dry (at or above it, or only out of reach).
    const span = heights[b] - heights[a];
    const t = span > 1e-6 ? Math.min(1, Math.max(0, (level - heights[a]) / span)) : 0.5;
    const ax = field.xOf(a % columns);
    const az = field.zOf(Math.floor(a / columns));
    const bx = field.xOf(b % columns);
    const bz = field.zOf(Math.floor(b / columns));
    return { x: ax + (bx - ax) * t, z: az + (bz - az) * t };
  };
  const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  // Segments between edge crossings, each end named by its edge, from marching squares.
  const ends = new Map<string, string[]>();
  const points = new Map<string, Point2>();
  const link = (a: [number, number], b: [number, number]) => {
    const ka = edgeKey(...a);
    const kb = edgeKey(...b);
    if (!points.has(ka)) points.set(ka, region[a[0]] ? cross(a[0], a[1]) : cross(a[1], a[0]));
    if (!points.has(kb)) points.set(kb, region[b[0]] ? cross(b[0], b[1]) : cross(b[1], b[0]));
    ends.set(ka, [...(ends.get(ka) ?? []), kb]);
    ends.set(kb, [...(ends.get(kb) ?? []), ka]);
  };
  for (let row = 0; row < field.cellRows; row++) {
    for (let col = 0; col < field.cellColumns; col++) {
      // Corners counter-clockwise from the low corner; sides between consecutive ones.
      const c = [
        field.index(col, row),
        field.index(col + 1, row),
        field.index(col + 1, row + 1),
        field.index(col, row + 1),
      ];
      const wet = c.map(i => region[i] === 1);
      const sides: [number, number][] = [];
      for (let k = 0; k < 4; k++) {
        if (wet[k] !== wet[(k + 1) % 4]) sides.push([c[k], c[(k + 1) % 4]]);
      }
      if (sides.length === 2) link(sides[0], sides[1]);
      else if (sides.length === 4) {
        // A saddle: keep the wet corners apart, so ponds that only touch at a corner stay two.
        if (wet[0]) {
          link(sides[0], sides[3]);
          link(sides[1], sides[2]);
        } else {
          link(sides[0], sides[1]);
          link(sides[2], sides[3]);
        }
      }
    }
  }
  const used = new Set<string>();
  const walk = (start: string) => {
    const line = [start];
    used.add(start);
    for (;;) {
      const next = (ends.get(line[line.length - 1]) ?? []).find(k => !used.has(k));
      if (!next) break;
      used.add(next);
      line.push(next);
    }
    return line;
  };
  const lines: Point2[][] = [];
  // Open lines first, from an end that has one neighbour; then the closed loops.
  for (const [key, linked] of ends) {
    if (linked.length === 1 && !used.has(key)) lines.push(walk(key).map(k => points.get(k)!));
  }
  for (const key of ends.keys()) {
    if (used.has(key)) continue;
    const loop = walk(key);
    loop.push(key);
    lines.push(loop.map(k => points.get(k)!));
  }
  const simple = lines.map(simplify);
  const total = simple.reduce((n, l) => n + l.length, 0);
  if (total <= MAX_OUTLINE_POINTS) return simple;
  const every = Math.ceil(total / MAX_OUTLINE_POINTS);
  return simple.map(l => l.filter((_, i) => i % every === 0 || i === l.length - 1));
}

/**
 * Where a flooded region stops at the scene's border: a straight line for each stretch of
 * water along the outer side of a parcel. {@link waterOutline} leaves those sides open.
 */
export function waterBorder(field: TerrainField, region: Uint8Array): Point2[][] {
  const n = field.cellsPerParcel;
  const lines: Point2[][] = [];
  const side = (col: number, row: number, dc: number, dr: number) => {
    const point = (k: number) => ({ x: field.xOf(col + dc * k), z: field.zOf(row + dr * k) });
    let start = -1;
    for (let k = 0; k <= n + 1; k++) {
      const wet = k <= n && region[field.index(col + dc * k, row + dr * k)] === 1;
      if (wet && start < 0) start = k;
      if (!wet && start >= 0) {
        if (k - 1 > start) lines.push([point(start), point(k - 1)]);
        start = -1;
      }
    }
  };
  for (let r = 0; r < field.depthParcels; r++) {
    for (let c = 0; c < field.widthParcels; c++) {
      if (!field.ownsParcelAt(c, r)) continue;
      if (!field.ownsParcelAt(c, r - 1)) side(c * n, r * n, 1, 0);
      if (!field.ownsParcelAt(c, r + 1)) side(c * n, (r + 1) * n, 1, 0);
      if (!field.ownsParcelAt(c - 1, r)) side(c * n, r * n, 0, 1);
      if (!field.ownsParcelAt(c + 1, r)) side((c + 1) * n, r * n, 0, 1);
    }
  }
  return lines;
}

/** Drops points that lie within a centimetre of the straight line through their neighbours. */
function simplify(line: Point2[]): Point2[] {
  if (line.length < 3) return line;
  const out = [line[0]];
  for (let i = 1; i < line.length - 1; i++) {
    const a = out[out.length - 1];
    const b = line[i];
    const c = line[i + 1];
    const cross = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
    const length = Math.hypot(c.x - a.x, c.z - a.z);
    if (length === 0 || Math.abs(cross) / length > 0.01) out.push(b);
  }
  out.push(line[line.length - 1]);
  return out;
}

/**
 * The vertices under `level` connected to the body's point; empty if that point is above it.
 * The flood stays on the scene's parcels: a parcel the scene doesn't own never holds water,
 * whatever the level (a level raised later, or a rim sculpted down after the first click).
 */
export function floodRegion(
  field: TerrainField,
  body: Pick<WaterBody, 'x' | 'z' | 'level'>,
): Uint8Array {
  const region = new Uint8Array(field.heights.length);
  const owned = (index: number) =>
    field.ownsVertex(index % field.columns, Math.floor(index / field.columns));
  const seed = vertexAt(field, body.x, body.z);
  if (seed < 0 || field.heights[seed] >= body.level || !owned(seed)) return region;
  const stack = [seed];
  region[seed] = 1;
  while (stack.length > 0) {
    const index = stack.pop()!;
    for (const n of neighbours(field, index)) {
      if (region[n] || field.heights[n] >= body.level || !owned(n)) continue;
      region[n] = 1;
      stack.push(n);
    }
  }
  return region;
}

/**
 * The body, with its point moved when the ground has risen over it or the scene lost the
 * parcel under it. A body fills from its point, so an island raised there would take away
 * all of the water around it. The point goes to the deepest spot of the largest part of
 * `region` that is still under water, so the body never moves to ground it did not cover.
 * `region` is what the body filled before, over the vertices of `grid`. Pass the ground as
 * the bake reads it (`bakeField`): a layer's cover can lift it over the water. A body that
 * holds no water any more is returned as it was.
 */
export function keepWet<Body extends Pick<WaterBody, 'x' | 'z' | 'level'>>(
  field: TerrainField,
  body: Body,
  grid: TerrainField,
  region: () => Uint8Array = () => floodRegion(grid, body),
): Body {
  const wet = (index: number) =>
    index >= 0 &&
    field.heights[index] < body.level &&
    field.ownsVertex(index % field.columns, Math.floor(index / field.columns));
  if (wet(vertexAt(field, body.x, body.z))) return body;
  const was = region();
  const seen = new Uint8Array(field.heights.length);
  let best = { size: 0, lowest: -1 };
  for (let i = 0; i < seen.length; i++) {
    if (seen[i] || !wet(i)) continue;
    const x = field.xOf(i % field.columns);
    const z = field.zOf(Math.floor(i / field.columns));
    const before = vertexAt(grid, x, z);
    if (before < 0 || !was[before]) continue;
    const part = floodRegion(field, { x, z, level: body.level });
    let size = 0;
    let lowest = -1;
    for (let j = 0; j < part.length; j++) {
      if (!part[j]) continue;
      seen[j] = 1;
      size++;
      if (lowest < 0 || field.heights[j] < field.heights[lowest]) lowest = j;
    }
    if (size > best.size) best = { size, lowest };
  }
  if (best.lowest < 0) return body;
  return {
    ...body,
    x: field.xOf(best.lowest % field.columns),
    z: field.zOf(Math.floor(best.lowest / field.columns)),
  };
}

export type WaterMesh = ChunkMesh & {
  tangents: Float32Array;
  /** Scene position of the mesh's origin: the middle of the water at its level. */
  origin: { x: number; y: number; z: number };
  triangles: number;
  /** Where the moving ripples lie. */
  rippleRects: RippleRect[];
  /** Water along the scene's border that the ripples' moving edge can uncover. */
  borderRects: RippleRect[];
};

/** Default depth colours of each style, shallow then deep (linear RGBA). */
export const WATER_DEPTH_COLOURS: Record<
  WaterStyle,
  { shallow: [number, number, number, number]; deep: [number, number, number, number] }
> = {
  lake: { shallow: [0.16, 0.34, 0.45, 0.4], deep: [0.01, 0.06, 0.2, 0.92] },
  tropical: { shallow: [0.45, 0.92, 0.78, 0.12], deep: [0.0, 0.32, 0.5, 0.72] },
  swamp: { shallow: [0.24, 0.22, 0.07, 0.8], deep: [0.06, 0.07, 0.02, 0.98] },
};
export const DEFAULT_DEPTH_RANGE = 2;

/** Metres a side of a shore block: where the colour follows the depth, a quad this size. */
const SHORE_BLOCK_METRES = 1;

/** Whether a body colours itself by depth, and its two colours and range if so. */
export function depthColours(body: WaterBody) {
  if (!body.shallow || !body.deep) return null;
  return { shallow: body.shallow, deep: body.deep, range: body.depthRange ?? DEFAULT_DEPTH_RANGE };
}

/**
 * A flat surface at the body's level over every cell with a corner under water (holes
 * aside), merged into as few rectangles as rows of equal runs allow. With depth colours,
 * the ground under it is read in blocks of about a metre: blocks at least `depthRange`
 * deep merge as before in the deep colour, and the rest are drawn block by block, each
 * corner's texture coordinate picking the colour of the depth under it from
 * {@link depthGradient}. Null when the body holds no water.
 */
export function waterMesh(field: TerrainField, body: WaterBody): WaterMesh | null {
  const region = floodRegion(field, body);
  const wet = (col: number, row: number) =>
    field.ownsCell(col, row) &&
    !(field.flags[field.cellIndex(col, row)] & CELL_HOLE) &&
    (region[field.index(col, row)] === 1 ||
      region[field.index(col + 1, row)] === 1 ||
      region[field.index(col, row + 1)] === 1 ||
      region[field.index(col + 1, row + 1)] === 1);
  const depth = depthColours(body);
  // Cells a block holds a side; one cell when the colour is flat, so nothing changes.
  const step = depth ? Math.max(1, Math.round(SHORE_BLOCK_METRES / field.cellSize)) : 1;
  const blockColumns = Math.ceil(field.cellColumns / step);
  const blockRows = Math.ceil(field.cellRows / step);
  const depthAt = (col: number, row: number) => body.level - field.heightAt(col, row);

  type Rect = { col0: number; col1: number; row0: number; row1: number };
  const rects: Rect[] = [];
  const shore: Rect[] = [];
  // 0 dry, 1 deep (or every wet block, without depth colours), 2 shore.
  const blockKind = (bc: number, br: number) => {
    const c0 = bc * step;
    const r0 = br * step;
    const c1 = Math.min(field.cellColumns, c0 + step);
    const r1 = Math.min(field.cellRows, r0 + step);
    let any = false;
    let all = true;
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        if (wet(c, r)) any = true;
        else all = false;
      }
    }
    if (!any) return 0;
    if (!depth) return 1;
    if (!all) return 2;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) if (depthAt(c, r) < depth.range) return 2;
    }
    return 1;
  };

  let open = new Map<string, Rect>();
  for (let br = 0; br < blockRows; br++) {
    const next = new Map<string, Rect>();
    const row0 = br * step;
    const row1 = Math.min(field.cellRows, row0 + step);
    let bc = 0;
    while (bc < blockColumns) {
      const kind = blockKind(bc, br);
      if (kind === 2) {
        const c0 = bc * step;
        const c1 = Math.min(field.cellColumns, c0 + step);
        let all = true;
        for (let r = row0; r < row1 && all; r++)
          for (let c = c0; c < c1; c++) if (!wet(c, r)) all = false;
        if (all) shore.push({ col0: c0, col1: c1, row0, row1 });
        else
          for (let r = row0; r < row1; r++)
            for (let c = c0; c < c1; c++)
              if (wet(c, r)) shore.push({ col0: c, col1: c + 1, row0: r, row1: r + 1 });
      }
      if (kind !== 1) {
        bc++;
        continue;
      }
      const start = bc;
      while (bc < blockColumns && blockKind(bc, br) === 1) bc++;
      const key = `${start}:${bc}`;
      const col0 = start * step;
      const col1 = Math.min(field.cellColumns, bc * step);
      const rect = open.get(key);
      if (rect && rect.row1 === row0) {
        rect.row1 = row1;
        next.set(key, rect);
      } else {
        const created = { col0, col1, row0, row1 };
        rects.push(created);
        next.set(key, created);
      }
    }
    open = next;
  }
  const all = [...rects, ...shore];
  if (all.length === 0) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const r of all) {
    minX = Math.min(minX, field.xOf(r.col0));
    maxX = Math.max(maxX, field.xOf(r.col1));
    minZ = Math.min(minZ, field.zOf(r.row0));
    maxZ = Math.max(maxZ, field.zOf(r.row1));
  }
  const origin = { x: (minX + maxX) / 2, y: body.level + VISIBLE_LIFT, z: (minZ + maxZ) / 2 };
  const count = all.length * 4;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const tangents = new Float32Array(count * 4);
  const uvs = new Float32Array(count * 2);
  const indices = new Uint32Array(all.length * 6);
  all.forEach((r, k) => {
    const corners = [
      [r.col0, r.row0],
      [r.col1, r.row0],
      [r.col1, r.row1],
      [r.col0, r.row1],
    ];
    corners.forEach(([col, row], c) => {
      const x = field.xOf(col);
      const z = field.zOf(row);
      const v = k * 4 + c;
      positions.set([x - origin.x, 0, z - origin.z], v * 3);
      normals.set([0, 1, 0], v * 3);
      tangents.set([1, 0, 0, 1], v * 4);
      uvs.set([x, z], v * 2);
      if (depth) {
        const t = k < rects.length ? 1 : Math.min(1, Math.max(0, depthAt(col, row) / depth.range));
        // Ease in, so the shallow colour holds only right at the shore.
        const e = Math.sqrt(t);
        uvs.set([(0.5 + e * (GRADIENT_WIDTH - 1)) / GRADIENT_WIDTH, 0.5], v * 2);
      }
    });
    indices.set([k * 4, k * 4 + 2, k * 4 + 1, k * 4, k * 4 + 3, k * 4 + 2], k * 6);
  });
  const { sliding, border } = rippleRects(field, body, wet);
  return {
    positions,
    normals,
    tangents,
    uvs,
    indices,
    origin,
    triangles: all.length * 2,
    rippleRects: sliding,
    borderRects: border,
  };
}

/**
 * Where the ripple layers lie: the blocks of RIPPLE_BLOCK_METRES holding water and the ones
 * around them, merged into row runs. A layer slides and then jumps back, so its edge must stay
 * out of sight. Past the shore the ground hides it, and no film may slide over a lower dry
 * hollow: a block near one is cut to the cells that stay clear of it and those the water needs,
 * which come first where the two are a slide apart. A block with a hole is left out.
 *
 * The layers also never slide out of the scene, where the Bevy client draws a red warning. Their
 * edge then moves over open water along the border, so `border` has the water it can uncover,
 * for a still surface that hides it.
 */
function rippleRects(
  field: TerrainField,
  body: WaterBody,
  wet: (col: number, row: number) => boolean,
): { sliding: RippleRect[]; border: RippleRect[] } {
  const { cellColumns, cellRows } = field;
  const inScene = (col: number, row: number) =>
    row >= 0 && col >= 0 && row < cellRows && col < cellColumns && field.ownsCell(col, row);
  const isWet = (col: number, row: number) => inScene(col, row) && wet(col, row);
  const showsFilm = (col: number, row: number) =>
    inScene(col, row) &&
    !wet(col, row) &&
    [
      field.index(col, row),
      field.index(col + 1, row),
      field.index(col, row + 1),
      field.index(col + 1, row + 1),
    ].some(v => field.heights[v] < body.level);

  // Cells the layers slide over from the middle, along x and along z.
  const slides = RIPPLE_LAYERS.map((_, layer) => slideStart(layer));
  const cellsAcross = (metres: number[]) =>
    Math.ceil(Math.max(...metres.map(Math.abs)) / field.cellSize - 1e-6);
  const reachX = cellsAcross(slides.map(({ x }) => x));
  const reachZ = cellsAcross(slides.map(({ z }) => z));
  const slidesOver = (
    col: number,
    row: number,
    test: (col: number, row: number) => boolean,
  ): boolean => {
    for (let c = col - reachX; c <= col + reachX; c++) if (test(c, row)) return true;
    for (let r = row - reachZ; r <= row + reachZ; r++) if (test(col, r)) return true;
    return false;
  };
  const leavesScene = new Uint8Array(cellColumns * cellRows);
  for (let row = 0; row < cellRows; row++) {
    for (let col = 0; col < cellColumns; col++) {
      if (slidesOver(col, row, (c, r) => !inScene(c, r))) leavesScene[row * cellColumns + col] = 1;
    }
  }
  const leaveOut = (col: number, row: number) =>
    leavesScene[row * cellColumns + col] === 1 ||
    (slidesOver(col, row, showsFilm) && !slidesOver(col, row, isWet));

  const step = Math.max(1, Math.round(RIPPLE_BLOCK_METRES / field.cellSize));
  const columns = Math.ceil(cellColumns / step);
  const rows = Math.ceil(cellRows / step);
  const NONE = 0;
  const WATER = 1;
  const CLOSED = 2;
  const blocks = new Uint8Array(columns * rows);
  for (let row = 0; row < cellRows; row++) {
    for (let col = 0; col < cellColumns; col++) {
      const block = Math.floor(row / step) * columns + Math.floor(col / step);
      if (blocks[block] === CLOSED) continue;
      if (field.flags[field.cellIndex(col, row)] & CELL_HOLE) blocks[block] = CLOSED;
      else if (wet(col, row)) blocks[block] = WATER;
    }
  }
  const besideWater = (bc: number, br: number) => {
    for (let r = Math.max(0, br - 1); r <= Math.min(rows - 1, br + 1); r++) {
      for (let c = Math.max(0, bc - 1); c <= Math.min(columns - 1, bc + 1); c++) {
        if (blocks[r * columns + c] === WATER) return true;
      }
    }
    return false;
  };
  const cells = (col0: number, row0: number, col1: number, row1: number): RippleRect => ({
    x0: field.xOf(col0),
    z0: field.zOf(row0),
    x1: field.xOf(col1),
    z1: field.zOf(row1),
  });
  const sliding: RippleRect[] = [];
  for (let br = 0; br < rows; br++) {
    const row0 = br * step;
    const row1 = Math.min(cellRows, row0 + step);
    let open: RippleRect | null = null;
    for (let bc = 0; bc < columns; bc++) {
      const kind = blocks[br * columns + bc];
      if (kind === CLOSED || (kind === NONE && !besideWater(bc, br))) {
        open = null;
        continue;
      }
      const col0 = bc * step;
      const col1 = Math.min(cellColumns, col0 + step);
      const cut: RippleRect[] = [];
      let whole = true;
      for (let row = row0; row < row1; row++) {
        let start = col0;
        for (let col = col0; col <= col1; col++) {
          const gap = col < col1 && leaveOut(col, row);
          if (gap) whole = false;
          if (!gap && col < col1) continue;
          if (col > start) cut.push(cells(start, row, col, row + 1));
          start = col + 1;
        }
      }
      if (!whole) {
        sliding.push(...cut);
        open = null;
      } else if (open) open.x1 = field.xOf(col1);
      else {
        open = cells(col0, row0, col1, row1);
        sliding.push(open);
      }
    }
  }

  const uncovered = (col: number, row: number) =>
    wet(col, row) &&
    slidesOver(col, row, (c, r) => !inScene(c, r) || leavesScene[r * cellColumns + c] === 1);
  const border: RippleRect[] = [];
  // Runs of the row before, by where they start, so equal ones join into one.
  let above = new Map<number, RippleRect>();
  for (let row = 0; row < cellRows; row++) {
    const here = new Map<number, RippleRect>();
    for (let col = 0; col < cellColumns; col++) {
      if (!uncovered(col, row)) continue;
      const start = col;
      while (col < cellColumns && uncovered(col, row)) col++;
      const run = cells(start, row, col, row + 1);
      const over = above.get(start);
      if (over && over.x1 === run.x1) {
        over.z1 = run.z1;
        here.set(start, over);
      } else {
        border.push(run);
        here.set(start, run);
      }
    }
    above = here;
  }
  return { sliding, border };
}

/** How far under its surface a ripple layer's node sits; the top layer's is on it. */
const rippleDrop = (layer: number) => (RIPPLE_LAYERS.length - 1 - layer) * DRAW_ORDER_DROP;

/**
 * The mesh with the middle of its bounds `drop` metres lower, by a triangle with no area under
 * it that draws nothing.
 */
function lowerBounds<M extends ChunkMesh & { tangents: Float32Array }>(mesh: M, drop: number): M {
  if (drop === 0) return mesh;
  const { positions, normals, tangents, uvs, indices } = mesh;
  const vertex = positions.length / 3;
  const add = (values: Float32Array, extra: number[]) => Float32Array.from([...values, ...extra]);
  return {
    ...mesh,
    positions: add(positions, [positions[0], positions[1] - 2 * drop, positions[2]]),
    normals: add(normals, [0, 1, 0]),
    tangents: add(tangents, [1, 0, 0, 1]),
    ...(uvs ? { uvs: add(uvs, [uvs[0], uvs[1]]) } : {}),
    indices: Uint32Array.from([...indices, vertex, vertex, vertex]),
  };
}

type RippleRect = {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
};

/**
 * One copy of a ripple layer, its texture shifted `shift` of the layer's drift: the model
 * shows one copy at a time and slides it, so the ripples drift (see `rippleAnimation`).
 */
function rippleCopy(mesh: WaterMesh, layer: number, shift: number) {
  const drop = rippleDrop(layer);
  return lowerBounds(ripplePlane(mesh.rippleRects, mesh.origin, layer, drop, shift), drop);
}

/** The rects as one flat mesh `y` over `origin`, with a layer's waves `shift` cycles on. */
function ripplePlane(
  rects: readonly RippleRect[],
  origin: WaterMesh['origin'],
  layer: number,
  y: number,
  shift = 0,
) {
  const { tile, drift } = RIPPLE_LAYERS[layer];
  const count = rects.length * 4;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const tangents = new Float32Array(count * 4);
  const uvs = new Float32Array(count * 2);
  const indices = new Uint32Array(rects.length * 6);
  rects.forEach((r, k) => {
    [
      [r.x0, r.z0],
      [r.x1, r.z0],
      [r.x1, r.z1],
      [r.x0, r.z1],
    ].forEach(([x, z], c) => {
      const v = k * 4 + c;
      positions.set([x - origin.x, y, z - origin.z], v * 3);
      normals.set([0, 1, 0], v * 3);
      tangents.set([1, 0, 0, 1], v * 4);
      uvs.set([x / tile - shift * drift[0], z / tile - shift * drift[1]], v * 2);
    });
    indices.set([k * 4, k * 4 + 2, k * 4 + 1, k * 4, k * 4 + 3, k * 4 + 2], k * 6);
  });
  return { positions, normals, tangents, uvs, indices };
}

/**
 * Where a ripple layer's slide starts; it ends at the opposite point. Centred on the water, so
 * the layer strays from it as little as it can.
 */
function slideStart(layer: number): { x: number; y: number; z: number } {
  const { tile, drift } = RIPPLE_LAYERS[layer];
  const [x, z] = drift.map(repeats => -(repeats * tile) / RIPPLE_COPIES / 2);
  return { x, y: RIPPLE_LIFT * (layer + 1) - rippleDrop(layer), z };
}

/**
 * The loop that moves the ripples, with nothing but the model: copy k shows during the k-th
 * slot of the cycle and slides one slot's share of a repeat; its texture starts that share
 * further on than copy k - 1's, so each hand-over matches and the last one meets the first.
 * Moving a texture with a `Tween` needs a `Material` on the entity, which a model's meshes
 * don't take, so this is the way that reaches every client.
 */
function rippleAnimation(first: number): GlbAnimation {
  const slot = RIPPLE_CYCLE / RIPPLE_COPIES;
  const hidden = [RIPPLE_HIDDEN, RIPPLE_HIDDEN, RIPPLE_HIDDEN];
  const shown = [1, 1, 1];
  const channels: GlbAnimation['channels'] = [];
  RIPPLE_LAYERS.forEach((_, layer) => {
    const { x, y, z } = slideStart(layer);
    for (let k = 0; k < RIPPLE_COPIES; k++) {
      const node = first + layer * RIPPLE_COPIES + k;
      const start = k * slot;
      const end = start + slot;
      channels.push({
        node,
        path: 'scale',
        interpolation: 'STEP',
        times: k === 0 ? [0, end, RIPPLE_CYCLE] : [0, start, end],
        values: k === 0 ? [...shown, ...hidden, ...hidden] : [...hidden, ...shown, ...hidden],
      });
      channels.push({
        node,
        path: 'translation',
        interpolation: 'LINEAR',
        times: [start, end],
        values: [x, y, z, -x, y, -z],
      });
    }
  });
  return { name: 'ripples', channels };
}

/** A mirror tinted with the water's colour: what moves is the sky it reflects. */
const rippleMaterial = (body: WaterBody): GlbMaterial => {
  const [r, g, b] = depthColours(body)?.deep ?? WATER_COLOURS[body.style];
  return {
    name: `ripples_${body.style}`,
    baseColor: [r, g, b, RIPPLE_ALPHA],
    roughness: body.style === 'swamp' ? 0.12 : 0,
    metallic: 0.8,
    normalTexture: { uri: textureUri(WATER_NORMAL_PATH), mimeType: 'image/png' },
    alphaMode: 'BLEND',
  };
};

const GRADIENT_WIDTH = 64;
const GRADIENT_HEIGHT = 4;

/**
 * The depth colours as an image, shallow on its left to deep on its right. The Unity client
 * ignores a model's vertex colours, so the colour has to come from a texture.
 */
function depthGradient(depth: NonNullable<ReturnType<typeof depthColours>>): Uint8Array {
  const toSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
  const pixels = new Uint8Array(GRADIENT_WIDTH * GRADIENT_HEIGHT * 4);
  for (let i = 0; i < pixels.length; i++) {
    const channel = i % 4;
    const t = (Math.floor(i / 4) % GRADIENT_WIDTH) / (GRADIENT_WIDTH - 1);
    const value = depth.shallow[channel] + (depth.deep[channel] - depth.shallow[channel]) * t;
    pixels[i] = Math.round(Math.min(1, channel === 3 ? value : toSrgb(value)) * 255);
  }
  return encodeSmallPngRgba(GRADIENT_WIDTH, GRADIENT_HEIGHT, pixels);
}

const waterMaterial = (body: WaterBody, depth = depthColours(body)): GlbMaterial => ({
  name: `water_${body.style}`,
  baseColor: depth ? [1, 1, 1, 1] : WATER_COLOURS[body.style],
  ...(depth && {
    texture: { uri: 'water-depth.png', mimeType: 'image/png', bytes: depthGradient(depth) },
  }),
  // Dull: a still reflection here would hide the moving ones in the ripples over it.
  roughness: 1,
  metallic: 0,
  // No waves of its own: still ones would hide that the ripples over it move.
  alphaMode: 'BLEND',
});

export type BakedWater = {
  body: WaterBody;
  path: string;
  bytes: Uint8Array;
  origin: { x: number; y: number; z: number };
  triangles: number;
};

/**
 * The bodies that lie under another one, by id. Water fills all the ground it reaches, so where
 * two bodies meet, the lower one is wholly inside the higher one. Drawing both shows a second
 * sheet through the first, and clients swap which one they draw on top as the ripples slide.
 * Of bodies at one level, the first stays.
 */
export function coveredWater(field: TerrainField, bodies: readonly WaterBody[]): Set<string> {
  const covered = new Set<string>();
  if (bodies.length < 2) return covered;
  const spots = bodies.map(body => vertexAt(field, body.x, body.z));
  bodies.forEach((over, i) => {
    const region = floodRegion(field, over);
    bodies.forEach((under, k) => {
      if (k === i || spots[k] < 0 || !region[spots[k]]) return;
      if (over.level > under.level || (over.level === under.level && i < k)) covered.add(under.id);
    });
  });
  return covered;
}

/** A body's model: see-through water with ripples, no collider. Null when it holds none. */
export function bakeWater(field: TerrainField, body: WaterBody): BakedWater | null {
  const mesh = waterMesh(field, body);
  if (!mesh) return null;
  const material = rippleMaterial(body);
  const ripples = RIPPLE_LAYERS.flatMap((_, layer) =>
    Array.from({ length: RIPPLE_COPIES }, (_copy, k) => ({
      name: `ripples_${layer}_${k}`,
      mesh: rippleCopy(mesh, layer, k / RIPPLE_COPIES),
      material,
      // At rest, as in the editor's stopped scene, only the first copy shows.
      translation: slideStart(layer),
      scale: k === 0 ? 1 : RIPPLE_HIDDEN,
    })),
  );
  const drop = RIPPLE_LAYERS.length * DRAW_ORDER_DROP;
  const nodes = [
    {
      name: 'water',
      mesh: lowerBounds(
        { ...mesh, positions: mesh.positions.map((p, i) => (i % 3 === 1 ? p + drop : p)) },
        drop,
      ),
      material: waterMaterial(body),
      translation: { x: 0, y: -drop, z: 0 },
    },
    ...(mesh.borderRects.length > 0
      ? [
          {
            name: 'border',
            mesh: ripplePlane(mesh.borderRects, mesh.origin, 0, BORDER_LIFT),
            // Solid, so it hides the ripples' edge under it whatever is drawn first.
            material: {
              ...material,
              name: `${material.name}_border`,
              baseColor: [...material.baseColor.slice(0, 3), 1] as GlbMaterial['baseColor'],
              alphaMode: 'OPAQUE' as const,
            },
          },
        ]
      : []),
  ];
  const bytes =
    mesh.rippleRects.length > 0
      ? writeGlb([...nodes, ...ripples], undefined, rippleAnimation(nodes.length))
      : writeGlb(nodes);
  return {
    body,
    path: waterPath(body.id, contentHash(bytes)),
    bytes,
    origin: mesh.origin,
    triangles:
      mesh.triangles + (ripples.length * mesh.rippleRects.length + mesh.borderRects.length) * 2,
  };
}

/** The water normal map's bytes, to copy into the scene. */
export async function waterNormalBytes(): Promise<Uint8Array> {
  return fetchBytes(WATER_NORMAL_URL);
}

class MinHeap {
  #items: Array<[number, number]> = [];
  get size() {
    return this.#items.length;
  }
  push(value: number, key: number) {
    const items = this.#items;
    items.push([value, key]);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent][1] <= items[i][1]) break;
      [items[parent], items[i]] = [items[i], items[parent]];
      i = parent;
    }
  }
  pop(): [number, number] {
    const items = this.#items;
    const top = items[0];
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < items.length && items[l][1] < items[m][1]) m = l;
        if (r < items.length && items[r][1] < items[m][1]) m = r;
        if (m === i) break;
        [items[m], items[i]] = [items[i], items[m]];
        i = m;
      }
    }
    return top;
  }
}

/** Per vertex, the level of the highest body over it; -Infinity where no water is. */
export type WaterLevels = Float32Array;

const levelsCache = new WeakMap<TerrainField, { key: string; levels: WaterLevels }>();

/** Where the bodies fill, as the level over each vertex of `field`; kept per field. */
export function waterLevels(field: TerrainField, bodies: readonly WaterBody[]): WaterLevels {
  const key = JSON.stringify(bodies.map(b => [b.x, b.z, b.level]));
  const cached = levelsCache.get(field);
  if (cached && cached.key === key) return cached.levels;
  const levels = new Float32Array(field.heights.length).fill(-Infinity);
  for (const body of bodies) {
    const region = floodRegion(field, body);
    for (let i = 0; i < region.length; i++) {
      if (region[i] && body.level > levels[i]) levels[i] = body.level;
    }
  }
  levelsCache.set(field, { key, levels });
  return levels;
}

/** Metres of water over a scene point, and its level; depth is -Infinity where no body is. */
export type WaterHere = { depth: number; level: number };

/**
 * The water at a scene point: the highest level of a body that fills one of the corners of
 * its cell, and how far that lies above the ground (0 or less on the dry rim of the cell).
 */
export function waterAt(field: TerrainField, levels: WaterLevels, x: number, z: number): WaterHere {
  const none = { depth: -Infinity, level: -Infinity };
  const fx = (x - field.xOf(0)) / field.cellSize;
  const fz = (z - field.zOf(0)) / field.cellSize;
  const col = Math.min(field.columns - 2, Math.max(0, Math.floor(fx)));
  const row = Math.min(field.rows - 2, Math.max(0, Math.floor(fz)));
  if (fx < 0 || fz < 0 || fx > field.columns - 1 || fz > field.rows - 1) return none;
  let level = -Infinity;
  for (const [c, r] of [
    [col, row],
    [col + 1, row],
    [col, row + 1],
    [col + 1, row + 1],
  ]) {
    level = Math.max(level, levels[field.index(c, r)]);
  }
  return level > -Infinity ? { depth: level - field.sample(x, z), level } : none;
}

/** Whether the ground at a scene point lies under water. */
export function isUnderWater(
  field: TerrainField,
  levels: WaterLevels,
  x: number,
  z: number,
): boolean {
  return waterAt(field, levels, x, z).depth > 0;
}

/** Deepest water, in metres, that counts as shallow. */
export const SHALLOW_DEPTH = 0.8;
/** How far up the bank, in metres, the shore reaches from the waterline. */
export const SHORE_REACH = 1.5;
/** Deepest water, in metres, that still counts as the shore. */
export const SHORE_DEPTH = 0.3;

/** The water at any scene point of a terrain; `none` for one without water. */
export type WaterProbe = (x: number, z: number) => WaterHere;
export const noWater: WaterProbe = () => ({ depth: -Infinity, level: -Infinity });

export function waterProbe(field: TerrainField, bodies: readonly WaterBody[]): WaterProbe {
  if (bodies.length === 0) return noWater;
  const levels = waterLevels(field, bodies);
  return (x, z) => waterAt(field, levels, x, z);
}

const SHORE_DIRECTIONS = Array.from({ length: 8 }, (_, i) => [
  Math.cos((i * Math.PI) / 4),
  Math.sin((i * Math.PI) / 4),
]);

/** Whether a scatter model set to `place` may stand at a scene point. */
export function fitsWater(probe: WaterProbe, place: ScatterWater, x: number, z: number): boolean {
  if (place === 'anywhere') return true;
  const { depth } = probe(x, z);
  switch (place) {
    case 'dry':
      return !(depth > 0);
    case 'shallow':
      return depth > 0 && depth <= SHALLOW_DEPTH;
    case 'floating':
      return depth > 0;
    case 'shore':
      if (depth > SHORE_DEPTH) return false;
      if (depth > 0) return true;
      for (const reach of [SHORE_REACH / 3, (2 * SHORE_REACH) / 3, SHORE_REACH]) {
        for (const [dx, dz] of SHORE_DIRECTIONS) {
          if (probe(x + dx * reach, z + dz * reach).depth > 0) return true;
        }
      }
      return false;
  }
}

/** Height a copy stands at: on the ground, or on the water's surface when it floats. */
export function standingHeight(
  field: TerrainField,
  probe: WaterProbe,
  place: ScatterWater,
  x: number,
  z: number,
): number {
  const ground = field.sample(x, z);
  if (place !== 'floating') return ground;
  const { level } = probe(x, z);
  return Math.max(ground, level + FLOAT_LIFT);
}

/** Metres a floating copy sits above the water surface, so the surface doesn't cut it. */
const FLOAT_LIFT = 0.02;

/** The parcels any of the bodies fill. */
export function wetParcels(field: TerrainField, bodies: readonly WaterBody[]): Coords[] {
  const found = new Map<string, Coords>();
  for (const body of bodies) {
    const region = floodRegion(field, body);
    for (let i = 0; i < region.length; i++) {
      if (!region[i]) continue;
      const col = i % field.columns;
      const row = Math.floor(i / field.columns);
      for (const p of field.parcelsOfVertex(col, row)) {
        if (field.isOwned(p)) found.set(parcelKey(p), p);
      }
    }
  }
  return [...found.values()];
}
