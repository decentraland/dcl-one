import type { Coords, TerrainField } from './field';
import { CELL_HOLE, parcelKey } from './field';
import type { ScatterWater, WaterBody, WaterStyle } from './codec';
import { TEXTURE_DIR, textureUri, waterPath } from './codec';
import type { GlbAnimation, GlbMaterial } from './glb';
import { contentHash, writeGlb } from './glb';
import type { ChunkMesh } from './mesh';
import { VISIBLE_LIFT } from './mesh';
import { fetchBytes } from './fetch-bytes';
import waterNormal from './textures/water-normal.png';

/** The water's normal map in the scene, and the editor's copy of it. */
export const WATER_NORMAL_PATH = `${TEXTURE_DIR}/water-normal.png`;
export const WATER_NORMAL_URL: string = waterNormal;

/** Metres one repeat of the water's ripples covers. */
const RIPPLE_TILE_METRES = 6;
/** Copies of the ripple layer the model takes turns showing; each adds its blocks' triangles. */
const RIPPLE_COPIES = 6;
/** Metres a second the ripples drift along each axis. */
const RIPPLE_SPEED = 0.12;
/** Metres a side of a ripple block. */
const RIPPLE_BLOCK_METRES = 2;
/** Water this deep or more shows the ripples fully; they fade out towards the shore. */
const RIPPLE_FADE_METRES = 0.3;
/** How much of what is under it the ripple layer hides. */
const RIPPLE_ALPHA = 0.35;
/** Above the water, so the two surfaces don't fight. */
const RIPPLE_LIFT = 0.01;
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
  /** Where the moving ripples lie, and how opaque at each corner. */
  rippleRects: RippleRect[];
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
 * corner coloured by the depth under it. Null when the body holds no water.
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
  const colors = depth ? new Float32Array(count * 4) : undefined;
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
      uvs.set([x / RIPPLE_TILE_METRES, z / RIPPLE_TILE_METRES], v * 2);
      if (colors && depth) {
        const t = k < rects.length ? 1 : Math.min(1, Math.max(0, depthAt(col, row) / depth.range));
        // Ease in, so the shallow colour holds only right at the shore.
        const e = Math.sqrt(t);
        for (let i = 0; i < 4; i++)
          colors[v * 4 + i] = depth.shallow[i] + (depth.deep[i] - depth.shallow[i]) * e;
      }
    });
    indices.set([k * 4, k * 4 + 2, k * 4 + 1, k * 4, k * 4 + 3, k * 4 + 2], k * 6);
  });
  return {
    positions,
    normals,
    tangents,
    uvs,
    colors,
    indices,
    origin,
    triangles: all.length * 2,
    rippleRects: rippleRects(field, body, wet),
  };
}

/**
 * The ripple layer: blocks of RIPPLE_BLOCK_METRES holding water, each corner as opaque as the
 * water there is deep up to RIPPLE_FADE_METRES, so the layer fades out at the shore and its
 * slide doesn't show a hard edge. Fully opaque blocks merge into row runs. Blocks with a hole
 * are left out, so no film shows over one.
 */
function rippleRects(
  field: TerrainField,
  body: WaterBody,
  wet: (col: number, row: number) => boolean,
): RippleRect[] {
  const step = Math.max(1, Math.round(RIPPLE_BLOCK_METRES / field.cellSize));
  const columns = Math.ceil(field.cellColumns / step);
  const rows = Math.ceil(field.cellRows / step);
  const blocks = new Uint8Array(columns * rows);
  for (let row = 0; row < field.cellRows; row++) {
    for (let col = 0; col < field.cellColumns; col++) {
      const block = Math.floor(row / step) * columns + Math.floor(col / step);
      if (field.flags[field.cellIndex(col, row)] & CELL_HOLE) blocks[block] = 2;
      else if (wet(col, row) && blocks[block] === 0) blocks[block] = 1;
    }
  }
  const col = (bc: number) => Math.min(field.cellColumns, bc * step);
  const row = (br: number) => Math.min(field.cellRows, br * step);
  const alpha = (c: number, r: number) =>
    Math.min(1, Math.max(0, (body.level - field.heightAt(c, r)) / RIPPLE_FADE_METRES));
  const out: RippleRect[] = [];
  for (let br = 0; br < rows; br++) {
    let open: RippleRect | null = null;
    for (let bc = 0; bc < columns; bc++) {
      if (blocks[br * columns + bc] !== 1) {
        open = null;
        continue;
      }
      const c0 = col(bc);
      const c1 = col(bc + 1);
      const r0 = row(br);
      const r1 = row(br + 1);
      const corners: RippleRect['alpha'] = [
        alpha(c0, r0),
        alpha(c1, r0),
        alpha(c1, r1),
        alpha(c0, r1),
      ];
      const full = corners.every(a => a === 1);
      if (full && open) {
        open.x1 = field.xOf(c1);
        continue;
      }
      const rect: RippleRect = {
        x0: field.xOf(c0),
        z0: field.zOf(r0),
        x1: field.xOf(c1),
        z1: field.zOf(r1),
        alpha: corners,
      };
      out.push(rect);
      open = full ? rect : null;
    }
  }
  return out;
}

type RippleRect = {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** Corners' opacity: (x0, z0), (x1, z0), (x1, z1), (x0, z1). */
  alpha: [number, number, number, number];
};

/**
 * One copy of the ripple layer, its texture shifted `shift` repeats along both axes: the
 * model shows one copy at a time and slides it, so the ripples drift (see `rippleAnimation`).
 */
function rippleCopy(mesh: WaterMesh, shift: number) {
  const count = mesh.rippleRects.length * 4;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const tangents = new Float32Array(count * 4);
  const uvs = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4);
  const indices = new Uint32Array(mesh.rippleRects.length * 6);
  mesh.rippleRects.forEach((r, k) => {
    [
      [r.x0, r.z0],
      [r.x1, r.z0],
      [r.x1, r.z1],
      [r.x0, r.z1],
    ].forEach(([x, z], c) => {
      const v = k * 4 + c;
      positions.set([x - mesh.origin.x, 0, z - mesh.origin.z], v * 3);
      normals.set([0, 1, 0], v * 3);
      tangents.set([1, 0, 0, 1], v * 4);
      uvs.set([x / RIPPLE_TILE_METRES - shift, z / RIPPLE_TILE_METRES - shift], v * 2);
      colors.set([1, 1, 1, r.alpha[c]], v * 4);
    });
    indices.set([k * 4, k * 4 + 2, k * 4 + 1, k * 4, k * 4 + 3, k * 4 + 2], k * 6);
  });
  return { positions, normals, tangents, uvs, colors, indices };
}

/**
 * The loop that moves the ripples, with nothing but the model: copy k shows during the k-th
 * slot of the cycle and slides one slot's share of a repeat; its texture starts that share
 * further on than copy k - 1's, so each hand-over matches and the last one meets the first.
 * Moving a texture with a `Tween` needs a `Material` on the entity, which a model's meshes
 * don't take, so this is the way that reaches every client.
 */
function rippleAnimation(first: number): GlbAnimation {
  const slot = RIPPLE_TILE_METRES / RIPPLE_SPEED / RIPPLE_COPIES;
  const share = RIPPLE_TILE_METRES / RIPPLE_COPIES;
  const hidden = [RIPPLE_HIDDEN, RIPPLE_HIDDEN, RIPPLE_HIDDEN];
  const shown = [1, 1, 1];
  const channels: GlbAnimation['channels'] = [];
  for (let k = 0; k < RIPPLE_COPIES; k++) {
    const start = k * slot;
    const end = start + slot;
    channels.push({
      node: first + k,
      path: 'scale',
      interpolation: 'STEP',
      times: k === 0 ? [0, end, RIPPLE_COPIES * slot] : [0, start, end],
      values: k === 0 ? [...shown, ...hidden, ...hidden] : [...hidden, ...shown, ...hidden],
    });
    channels.push({
      node: first + k,
      path: 'translation',
      interpolation: 'LINEAR',
      times: [start, end],
      values: [0, RIPPLE_LIFT, 0, share, RIPPLE_LIFT, share],
    });
  }
  return { name: 'ripples', channels };
}

const rippleMaterial = (body: WaterBody): GlbMaterial => {
  const [r, g, b] = depthColours(body)?.shallow ?? WATER_COLOURS[body.style];
  return {
    name: `ripples_${body.style}`,
    baseColor: [r, g, b, RIPPLE_ALPHA],
    roughness: 0.05,
    metallic: 0,
    normalTexture: { uri: textureUri(WATER_NORMAL_PATH), mimeType: 'image/png' },
    alphaMode: 'BLEND',
  };
};

const waterMaterial = (body: WaterBody): GlbMaterial => ({
  name: `water_${body.style}`,
  // With depth colours, the vertices carry the colour and how see-through it is.
  baseColor: depthColours(body) ? [1, 1, 1, 1] : WATER_COLOURS[body.style],
  // A swamp's surface is dull; clear water shines.
  roughness: body.style === 'swamp' ? 0.4 : 0.08,
  metallic: 0,
  normalTexture: { uri: textureUri(WATER_NORMAL_PATH), mimeType: 'image/png' },
  alphaMode: 'BLEND',
});

export type BakedWater = {
  body: WaterBody;
  path: string;
  bytes: Uint8Array;
  origin: { x: number; y: number; z: number };
  triangles: number;
};

/** A body's model: see-through water with ripples, no collider. Null when it holds none. */
export function bakeWater(field: TerrainField, body: WaterBody): BakedWater | null {
  const mesh = waterMesh(field, body);
  if (!mesh) return null;
  const ripples = Array.from({ length: RIPPLE_COPIES }, (_, k) => ({
    name: `ripples_${k}`,
    mesh: rippleCopy(mesh, k / RIPPLE_COPIES),
    material: rippleMaterial(body),
  }));
  const nodes = [{ name: 'water', mesh, material: waterMaterial(body) }];
  const bytes =
    mesh.rippleRects.length > 0
      ? writeGlb([...nodes, ...ripples], undefined, rippleAnimation(nodes.length))
      : writeGlb(nodes);
  return {
    body,
    path: waterPath(body.id, contentHash(bytes)),
    bytes,
    origin: mesh.origin,
    triangles: mesh.triangles + RIPPLE_COPIES * mesh.rippleRects.length * 2,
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
