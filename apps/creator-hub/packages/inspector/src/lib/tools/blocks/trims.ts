import type { Solid, Vec3 } from './solid';
import {
  WELD,
  acrossEdge,
  along,
  cross,
  dot,
  faceNormal,
  findFace,
  length,
  loopsOf,
  normalize,
  round,
  sub,
  volume,
} from './solid';

/**
 * A shape with the same outline all along a path: `sections` are its corners at each point of
 * the path. A closed path has no ends.
 */
function sweep(sections: Vec3[][], closed: boolean, material: string): Solid {
  const [n, k] = [sections.length, sections[0].length];
  const loops: number[][] = [];
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const [from, to] = [i * k, ((i + 1) % n) * k];
    for (let c = 0; c < k; c++) {
      const d = (c + 1) % k;
      loops.push([from + c, from + d, to + d, to + c]);
    }
  }
  if (!closed) {
    const ends = sections[0].map((_, c) => c);
    loops.push(
      ends.slice().reverse(),
      ends.map(c => c + (n - 1) * k),
    );
  }
  const solid: Solid = {
    vertices: sections.flat().map(round),
    faces: loops.map((loop, i) => ({ id: i + 1, loop, material })),
    nextFaceId: loops.length + 1,
  };
  if (volume(solid) > 0) return solid;
  return { ...solid, faces: solid.faces.map(f => ({ ...f, loop: f.loop.slice().reverse() })) };
}

const UP: Vec3 = [0, 1, 0];

/** What a trim runs along, in scene space, and the ways it is wide and thick. */
export type TrimPath = {
  points: Vec3[];
  closed: boolean;
  /** At each point, the way across the path in the plane it turns in; longer at a corner. */
  across: Vec3[];
  /** Square to that plane. */
  up: Vec3;
  /** It goes round the block, so `up` is its height; else it lies on the face. */
  band: boolean;
};

/**
 * Where a trim beside an edge runs. On a wall, along its foot or its top, it goes around the
 * block; round an opening, up one side and down the other; else it frames the face. `around`
 * false keeps to the one edge.
 */
export function trimPath(
  solid: Solid,
  faceId: number,
  [v, w]: [number, number],
  around: boolean,
  to: (v: Vec3) => Vec3,
): TrimPath | null {
  const scene = { ...solid, vertices: solid.vertices.map(to) };
  const face = findFace(scene, faceId);
  const other = face && acrossEdge(scene, face, v, w);
  if (!face || !other) return null;
  const at = (i: number) => scene.vertices[i];
  const normal = faceNormal(scene, face);
  const wall = Math.abs(dot(normal, UP)) < 0.7;

  /** The outline of a flat face as a path, with the ways into the face. */
  const outline = (loop: number[], up: Vec3) => {
    const dirs = loop.map((a, i) => normalize(sub(at(loop[(i + 1) % loop.length]), at(a))));
    return { dirs, inward: dirs.map(d => cross(up, d)) };
  };

  const level = faceNormal(scene, other);
  const ring = loopsOf(other).find(l => l.some((a, i) => a === w && l[(i + 1) % l.length] === v));
  const { inward: ringInward } = outline(ring ?? [], level);
  const band =
    wall &&
    !!ring &&
    Math.abs(level[1]) > 0.999 &&
    ring.every((a, i) => {
      const beside = acrossEdge(scene, other, a, ring[(i + 1) % ring.length]);
      return !!beside && dot(faceNormal(scene, beside), ringInward[i]) < -0.9;
    });

  const loop = band
    ? ring
    : loopsOf(face).find(l => l.some((a, i) => a === v && l[(i + 1) % l.length] === w));
  if (!loop) return null;
  const up = band ? level : normal;
  const { dirs, inward } = outline(loop, up);
  const n = loop.length;
  const start = loop.indexOf(band ? w : v);
  /** Whether the face goes round the outside of a corner, as at the top of a door. */
  const opens = (i: number) => dot(cross(dirs[(i + n - 1) % n], dirs[i]), up) < -1e-3;
  let [from, count] = [start, 1];
  const opening = !band && wall && (opens(start) || opens((start + 1) % n));
  const closed = around && (!opening || loop.every((_, i) => opens(i)));
  if (closed) count = n;
  else if (around) {
    while (opens((from + count) % n)) count++;
    while (opens(from)) {
      from = (from + n - 1) % n;
      count++;
    }
  }
  const side = band ? -1 : 1;
  const points: Vec3[] = [];
  const across: Vec3[] = [];
  for (let k = 0; k < count + (closed ? 0 : 1); k++) {
    const i = (from + k) % n;
    const [before, after] = [inward[(i + n - 1) % n], inward[i]];
    const ends = !closed && (k === 0 || k === count);
    const spread = 1 + dot(before, after);
    if (!ends && spread < 1e-3) return null;
    const way = ends
      ? k === 0
        ? after
        : before
      : (along(before, after, 1).map(c => c / spread) as Vec3);
    points.push(at(loop[i]));
    across.push(way.map(c => c * side) as Vec3);
  }
  return { points, closed, across, up: band ? (up.map(c => -c) as Vec3) : up, band };
}

/**
 * A strip along a path, `size` wide over the face and `depth` thick, or null where it would run
 * into itself.
 */
export function trimSolid(
  { points, closed, across, up, band }: TrimPath,
  size: number,
  depth: number,
  material: string,
): Solid | null {
  const [wide, high] = band ? [depth, size] : [size, depth];
  const moved = points.map((p, i) => along(p, across[i], wide));
  for (let i = 0; i + 1 < points.length + (closed ? 1 : 0); i++) {
    const j = (i + 1) % points.length;
    if (dot(sub(moved[j], moved[i]), sub(points[j], points[i])) < WELD) return null;
  }
  return sweep(
    points.map((p, i) => [p, moved[i], along(moved[i], up, high), along(p, up, high)]),
    closed,
    material,
  );
}

export const pathLength = ({ points, closed }: Pick<TrimPath, 'points' | 'closed'>) =>
  points.reduce((sum, p, i) => {
    const next = points[i + 1] ?? (closed ? points[0] : p);
    return sum + length(sub(next, p));
  }, 0);

const POST = 0.08;
const RAIL = 0.05;

/**
 * Posts and two rails from one point to another, which can be higher or lower. `floorAt` gives
 * the height a post stands on at a spot of the line.
 */
export function railingSolids(
  from: Vec3,
  to: Vec3,
  { height, spacing }: { height: number; spacing: number },
  floorAt: (on: Vec3) => number,
  material: string,
): Solid[] {
  const line = sub(to, from);
  const run = Math.hypot(line[0], line[2]);
  const ahead: Vec3 = [line[0] / run, 0, line[2] / run];
  const aside: Vec3 = [-ahead[2], 0, ahead[0]];
  const gaps = Math.max(1, Math.round(run / spacing));
  const half = POST / 2;
  const posts = Array.from({ length: gaps + 1 }, (_, i) => {
    const on = along(from, line, i / gaps);
    const corners = (y: number) =>
      [
        [-half, -half],
        [half, -half],
        [half, half],
        [-half, half],
      ].map(([a, b]) => {
        const p = along(along(on, ahead, a), aside, b);
        return [p[0], y, p[2]] as Vec3;
      });
    // Up into the rail, which covers its top on a slope too.
    return sweep([corners(floorAt(on)), corners(on[1] + height - RAIL / 2)], false, material);
  });
  const slope = line[1] / run;
  const rail = (y: number, width: number) =>
    sweep(
      [
        along(from, [ahead[0], slope, ahead[2]], -half),
        along(to, [ahead[0], slope, ahead[2]], half),
      ].map(p =>
        [
          [-width, -RAIL / 2],
          [width, -RAIL / 2],
          [width, RAIL / 2],
          [-width, RAIL / 2],
        ].map(([side, up]) => {
          const q = along(p, aside, side);
          return [q[0], q[1] + y + up, q[2]] as Vec3;
        }),
      ),
      false,
      material,
    );
  return [...posts, rail(height - RAIL / 2, POST * 0.75), rail(height / 2, RAIL / 2)];
}
