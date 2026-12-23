/**
 * The outline holes are cut along. A hole is painted in whole cells, but its edge follows
 * marching squares over those cells: where a cell's corner meets one hole cell, or three,
 * the corner is cut along the diagonal between the midpoints of its two sides, so a
 * staircase of cells reads as a slope and a lone cell as a diamond. Where two hole cells
 * meet diagonally, the ground between them stays whole, so two holes never join at a point.
 *
 * Cell-local coordinates run 0..1 across a cell; parcel-local ones are metres from the
 * parcel's south-west corner, as a chunk's mesh is.
 */

/** Keep the points where `nx·x + nz·z ≥ d`, in parcel-local metres. */
export type HalfPlane = { nx: number; nz: number; d: number };

/**
 * The ground a cell keeps: convex pieces, each the cell cut by its half-planes. A cell
 * that keeps all of itself has no entry; one that keeps none has no pieces.
 */
export type CellCut = HalfPlane[][];

/** A point along the outline, in parcel-local metres, at the height of the ground. */
export type OutlinePoint = { x: number; z: number; y: number };

/** A stretch of the outline, the ground on one side and the hole on the other. */
export type OutlineSegment = {
  points: OutlinePoint[];
  /** Horizontal unit vector from the ground into the hole. */
  normal: [number, number];
  /** The parcel cell whose ground borders it, for its layer and colour. */
  cell: number;
};

export type HoleOutline = {
  /** By parcel cell index. */
  cuts: Map<number, CellCut>;
  segments: OutlineSegment[];
};

/** How a mesh splits each cell in two: 1 along (0,0)–(1,1), 2 along (1,0)–(0,1), 0 unknown. */
export type CellDiagonals = Uint8Array;

export type OutlineInput = {
  cells: number;
  cellSize: number;
  /** Whether a cell is a hole, by its column and row relative to the parcel (may be outside). */
  isHole(i: number, j: number): boolean;
  /** Height at a grid point relative to the parcel, already lifted as the mesh is. */
  heightAt(i: number, j: number): number;
  diagonals: CellDiagonals;
};

/** The cell's corners, counterclockwise from the south-west, as offsets. */
const CORNERS: [number, number][] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

/** Each cell's diagonal in a triangle list over a parcel's grid of `side` vertices a row. */
export function cellDiagonals(triangles: Uint32Array, side: number): CellDiagonals {
  const cells = side - 1;
  const out = new Uint8Array(cells * cells);
  for (let t = 0; t < triangles.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = triangles[t + k];
      const b = triangles[t + ((k + 1) % 3)];
      const ax = a % side;
      const ay = Math.floor(a / side);
      const dx = (b % side) - ax;
      const dy = Math.floor(b / side) - ay;
      if (Math.abs(dx) !== 1 || Math.abs(dy) !== 1) continue;
      const i = Math.min(ax, ax + dx);
      const j = Math.min(ay, ay + dy);
      out[j * cells + i] = dx * dy > 0 ? 1 : 2;
    }
  }
  return out;
}

/** The parcel's hole outline: which ground each cell near a hole keeps, and the edge between. */
export function holeOutline(input: OutlineInput): HoleOutline {
  const { cells, cellSize: s, isHole, heightAt, diagonals } = input;
  const cuts = new Map<number, CellCut>();
  const segments: OutlineSegment[] = [];

  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const cell = j * cells + i;
      const hole = isHole(i, j);
      const pieces: HalfPlane[][] = [];
      const chamfers: HalfPlane[] = [];
      let touched = hole;
      for (const [cx, cz] of CORNERS) {
        const dx = cx === 1 ? 1 : -1;
        const dz = cz === 1 ? 1 : -1;
        // The other cells at this corner: across the side at x = cx, across z = cz, diagonal.
        const across = isHole(i + dx, j);
        const above = isHole(i, j + dz);
        const diagonal = isHole(i + dx, j + dz);
        const corner = { x: (i + cx) * s, z: (j + cz) * s };
        const onX = { x: (i + cx) * s, z: (j + 0.5) * s };
        const onZ = { x: (i + 0.5) * s, z: (j + cz) * s };
        // The diagonal cut, facing the corner: d·(p − midpoint) ≥ 0 holds at the corner.
        const towardCorner: HalfPlane = {
          nx: dx,
          nz: dz,
          d: dx * onX.x + dz * onX.z,
        };
        const cutPoints = (): OutlinePoint[] => {
          const a = { ...onX, y: midHeight(heightAt, i + cx, j, i + cx, j + 1) };
          const b = { ...onZ, y: midHeight(heightAt, i, j + cz, i + 1, j + cz) };
          // The mesh bends where the cut crosses the cell's diagonal through this corner.
          const through = diagonals[cell] === (cx === cz ? 1 : 2);
          if (!through) return [a, b];
          const far = heightAt(i + 1 - cx, j + 1 - cz);
          const near = heightAt(i + cx, j + cz);
          const mid = {
            x: corner.x - dx * 0.25 * s,
            z: corner.z - dz * 0.25 * s,
            y: 0.75 * near + 0.25 * far,
          };
          return [a, mid, b];
        };
        if (hole) {
          // A hole cell keeps its corner where both cells beside that corner are ground.
          if (across || above) continue;
          pieces.push([towardCorner]);
          segments.push({ points: cutPoints(), normal: unit(-dx, -dz), cell });
        } else if (across && above && diagonal) {
          touched = true;
          chamfers.push({ nx: -dx, nz: -dz, d: -towardCorner.d });
          segments.push({ points: cutPoints(), normal: unit(dx, dz), cell });
        }
      }
      if (!hole) {
        // Straight edges: each half of a side against a hole cell that neither cut takes.
        for (const [cx, cz] of CORNERS) {
          const dx = cx === 1 ? 1 : -1;
          const dz = cz === 1 ? 1 : -1;
          const across = isHole(i + dx, j);
          const above = isHole(i, j + dz);
          const diagonal = isHole(i + dx, j + dz);
          const chamfered = across && above && diagonal;
          if (chamfered) continue;
          // Half of the side at x = cx, from this corner to the side's middle.
          if (across && above === false && diagonal) {
            segments.push(halfSide(input, i, j, cx, cz, 'x', cell));
            touched = true;
          }
          if (above && across === false && diagonal) {
            segments.push(halfSide(input, i, j, cx, cz, 'z', cell));
            touched = true;
          }
        }
      }
      if (!touched) continue;
      if (hole) cuts.set(cell, pieces);
      else if (chamfers.length > 0) cuts.set(cell, [chamfers]);
    }
  }
  return { cuts, segments };
}

/**
 * Half of a ground cell's side against a hole cell, from corner (cx, cz) to the side's
 * middle. `axis` names the side: at x = cx, or at z = cz.
 */
function halfSide(
  input: OutlineInput,
  i: number,
  j: number,
  cx: number,
  cz: number,
  axis: 'x' | 'z',
  cell: number,
): OutlineSegment {
  const s = input.cellSize;
  const corner = { x: (i + cx) * s, z: (j + cz) * s, y: input.heightAt(i + cx, j + cz) };
  const middle =
    axis === 'x'
      ? {
          x: corner.x,
          z: (j + 0.5) * s,
          y: midHeight(input.heightAt, i + cx, j, i + cx, j + 1),
        }
      : {
          x: (i + 0.5) * s,
          z: corner.z,
          y: midHeight(input.heightAt, i, j + cz, i + 1, j + cz),
        };
  const normal: [number, number] = axis === 'x' ? [cx === 1 ? 1 : -1, 0] : [0, cz === 1 ? 1 : -1];
  return { points: [corner, middle], normal, cell };
}

const midHeight = (
  heightAt: OutlineInput['heightAt'],
  i0: number,
  j0: number,
  i1: number,
  j1: number,
) => (heightAt(i0, j0) + heightAt(i1, j1)) / 2;

const unit = (x: number, z: number): [number, number] => {
  const length = Math.hypot(x, z);
  return [x / length, z / length];
};

/** A mesh's vertex attributes, as clipping reads and extends them. */
export type ClipMesh = {
  positions: number[];
  normals: number[];
  uvs?: number[];
  colors?: number[];
};

/**
 * Cut a triangle list to the ground the cells keep. Triangles in a cell with no cut stay as
 * they are; the rest are clipped to each of their cell's pieces, new vertices interpolated
 * along the edges they cut. `cellOf` finds a triangle's cell from its centre.
 */
export function clipTriangles(
  mesh: ClipMesh,
  indices: ArrayLike<number>,
  cuts: Map<number, CellCut>,
  cellOf: (x: number, z: number) => number,
): number[] {
  const out: number[] = [];
  const width = { positions: 3, normals: 3, uvs: 2, colors: 4 } as const;
  const lerp = (a: number, b: number, t: number) => {
    const v = mesh.positions.length / 3;
    for (const key of ['positions', 'normals', 'uvs', 'colors'] as const) {
      const list = mesh[key];
      if (!list) continue;
      const n = width[key];
      for (let k = 0; k < n; k++)
        list.push(list[a * n + k] + (list[b * n + k] - list[a * n + k]) * t);
    }
    return v;
  };
  const side = (v: number, plane: HalfPlane) =>
    plane.nx * mesh.positions[v * 3] + plane.nz * mesh.positions[v * 3 + 2] - plane.d;

  for (let t = 0; t < indices.length; t += 3) {
    const tri = [indices[t], indices[t + 1], indices[t + 2]];
    const cx =
      (mesh.positions[tri[0] * 3] + mesh.positions[tri[1] * 3] + mesh.positions[tri[2] * 3]) / 3;
    const cz =
      (mesh.positions[tri[0] * 3 + 2] +
        mesh.positions[tri[1] * 3 + 2] +
        mesh.positions[tri[2] * 3 + 2]) /
      3;
    const cut = cuts.get(cellOf(cx, cz));
    if (!cut) {
      out.push(...tri);
      continue;
    }
    for (const piece of cut) {
      let polygon = tri;
      for (const plane of piece) {
        const next: number[] = [];
        for (let k = 0; k < polygon.length; k++) {
          const a = polygon[k];
          const b = polygon[(k + 1) % polygon.length];
          const sa = side(a, plane);
          const sb = side(b, plane);
          if (sa >= 0) next.push(a);
          if (sa >= 0 !== sb >= 0) next.push(lerp(a, b, sa / (sa - sb)));
        }
        polygon = next;
        if (polygon.length < 3) break;
      }
      for (let k = 1; k + 1 < polygon.length; k++) {
        if (area(mesh.positions, polygon[0], polygon[k], polygon[k + 1]) < 1e-10) continue;
        out.push(polygon[0], polygon[k], polygon[k + 1]);
      }
    }
  }
  return out;
}

/** Twice the horizontal area of a triangle. */
function area(positions: number[], a: number, b: number, c: number) {
  const abx = positions[b * 3] - positions[a * 3];
  const abz = positions[b * 3 + 2] - positions[a * 3 + 2];
  const acx = positions[c * 3] - positions[a * 3];
  const acz = positions[c * 3 + 2] - positions[a * 3 + 2];
  return Math.abs(abx * acz - abz * acx);
}
