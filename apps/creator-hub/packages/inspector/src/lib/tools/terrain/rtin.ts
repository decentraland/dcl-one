/**
 * Mesh simplification for a parcel's height grid: a right-triangulated irregular network
 * (RTIN), the method of Mapbox's Martini. A (2ⁿ + 1)² grid splits into two right triangles,
 * each of those into two at its long side's middle, and so on down to half cells. Each
 * vertex is the middle of exactly one such split; its error is how far the coarser
 * triangle misses its height, raised to the largest error below it. A mesh for a tolerance
 * keeps splitting while the middle's error is over it.
 *
 * Two parcels meet without cracks when the vertices on their shared side are the same. A
 * side's vertices form a one-dimensional halving of their own, the same seen from either
 * parcel, so forcing on both parcels every side vertex that either would keep on its own
 * gives both the same set (see `edgeVertices` and the `forced` argument of `rtinErrors`).
 */

type Hierarchy = { size: number; coords: Uint16Array; parents: number };

const hierarchies = new Map<number, Hierarchy>();

/** The split triangles of a grid of `size` vertices a side, in Martini's order. */
function hierarchy(size: number): Hierarchy {
  let found = hierarchies.get(size);
  if (found) return found;
  const tile = size - 1;
  // untranslated: an error for developers
  if (tile < 1 || (tile & (tile - 1)) !== 0) throw new Error(`Grid size ${size} is not 2ⁿ + 1`);
  const triangles = tile * tile * 2 - 2;
  const coords = new Uint16Array(triangles * 4);
  for (let i = 0; i < triangles; i++) {
    let id = i + 2;
    let ax = 0;
    let ay = 0;
    let bx = 0;
    let by = 0;
    let cx = 0;
    let cy = 0;
    if (id & 1) {
      bx = by = cx = tile;
    } else {
      ax = ay = cy = tile;
    }
    while ((id >>= 1) > 1) {
      const mx = (ax + bx) >> 1;
      const my = (ay + by) >> 1;
      if (id & 1) {
        bx = ax;
        by = ay;
        ax = cx;
        ay = cy;
      } else {
        ax = bx;
        ay = by;
        bx = cx;
        by = cy;
      }
      cx = mx;
      cy = my;
    }
    coords.set([ax, ay, bx, by], i * 4);
  }
  found = { size, coords, parents: triangles - tile * tile };
  hierarchies.set(size, found);
  return found;
}

/**
 * Each vertex's error (see the file comment) over a row-major `size` × `size` grid. A
 * forced vertex's error is infinite, so every mesh keeps it and the splits leading to it.
 */
export function rtinErrors(
  heights: Float32Array,
  size: number,
  forced?: (index: number) => boolean,
): Float32Array {
  const { coords, parents } = hierarchy(size);
  const errors = new Float32Array(size * size);
  if (forced) {
    for (let i = 0; i < errors.length; i++) if (forced(i)) errors[i] = Infinity;
  }
  for (let i = coords.length / 4 - 1; i >= 0; i--) {
    const k = i * 4;
    const ax = coords[k];
    const ay = coords[k + 1];
    const bx = coords[k + 2];
    const by = coords[k + 3];
    const mx = (ax + bx) >> 1;
    const my = (ay + by) >> 1;
    const cx = mx + my - ay;
    const cy = my + ax - mx;
    const middle = my * size + mx;
    const interpolated = (heights[ay * size + ax] + heights[by * size + bx]) / 2;
    let error = Math.max(errors[middle], Math.abs(interpolated - heights[middle]));
    if (i < parents) {
      const left = ((ay + cy) >> 1) * size + ((ax + cx) >> 1);
      const right = ((by + cy) >> 1) * size + ((bx + cx) >> 1);
      error = Math.max(error, errors[left], errors[right]);
    }
    errors[middle] = error;
  }
  return errors;
}

/**
 * The triangles of the mesh for `tolerance` metres, as triples of grid indices. A negative
 * tolerance keeps every vertex. `minSpan` stops splitting once a triangle's legs are that
 * many cells long, for a coarser mesh such as a collider.
 */
export function rtinTriangles(
  errors: Float32Array,
  size: number,
  tolerance: number,
  minSpan = 1,
): Uint32Array {
  const max = size - 1;
  const out: number[] = [];
  const walk = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => {
    const mx = (ax + bx) >> 1;
    const my = (ay + by) >> 1;
    // A leg's length in cells along the grid: 1 is a half cell, the smallest triangle.
    const span = Math.abs(ax - cx) + Math.abs(ay - cy);
    const error = errors[my * size + mx];
    const split =
      span > 1 && ((span > minSpan && error > tolerance) || error === Number.POSITIVE_INFINITY);
    if (split) {
      walk(cx, cy, ax, ay, mx, my);
      walk(bx, by, cx, cy, mx, my);
      return;
    }
    out.push(ay * size + ax, by * size + bx, cy * size + cx);
  };
  walk(0, 0, max, max, max, 0);
  walk(max, max, 0, 0, 0, max);
  return Uint32Array.from(out);
}

export type Side = 'west' | 'east' | 'south' | 'north';

/** The position along a side (0..size-1) of every vertex the triangles use on it. */
export function edgeVertices(triangles: Uint32Array, size: number): Record<Side, Set<number>> {
  const sides: Record<Side, Set<number>> = {
    west: new Set(),
    east: new Set(),
    south: new Set(),
    north: new Set(),
  };
  const max = size - 1;
  for (const index of triangles) {
    const x = index % size;
    const y = Math.floor(index / size);
    if (x === 0) sides.west.add(y);
    if (x === max) sides.east.add(y);
    if (y === 0) sides.south.add(x);
    if (y === max) sides.north.add(x);
  }
  return sides;
}

/** The grid index of position `t` along a side. */
export function sideIndex(side: Side, t: number, size: number): number {
  const max = size - 1;
  switch (side) {
    case 'west':
      return t * size;
    case 'east':
      return t * size + max;
    case 'south':
      return t;
    case 'north':
      return max * size + t;
  }
}

export const OPPOSITE: Record<Side, Side> = {
  west: 'east',
  east: 'west',
  south: 'north',
  north: 'south',
};
