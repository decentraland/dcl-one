import type { P2, SolidFace, Vec3 } from './solid';
import { areaVector, normalize, plane2d, triangulate, turn } from './solid';

/** An outline and the holes in it, as vertex indices. */
export type Polygon = Pick<SolidFace, 'loop' | 'holes'>;

type Edge = readonly [number, number];

/**
 * The polygons that directed edges of one plane enclose, each on the left of its edges. Seen
 * against `normal`, so edges of several polygons that share corners come apart as they lie.
 */
export function polygonsOf(vertices: Vec3[], edges: Edge[], normal: Vec3): Polygon[] {
  const to2d = plane2d(normal);
  const p = (v: number) => to2d(vertices[v]);
  const heading = (a: number, b: number) => {
    const [from, to] = [p(a), p(b)];
    return Math.atan2(to[1] - from[1], to[0] - from[0]);
  };
  const leaving = new Map<number, number[]>();
  for (const [a, b] of edges) leaving.set(a, [...(leaving.get(a) ?? []), b]);
  /** The next corner after a and b: the first way out clockwise from the way back. */
  const next = (a: number, b: number): number | undefined => {
    const ways = leaving.get(b) ?? [];
    const back = heading(b, a);
    const clockwise = (c: number) => {
      const angle = (back - heading(b, c) + 4 * Math.PI) % (2 * Math.PI);
      return angle < 1e-9 ? 2 * Math.PI : angle;
    };
    if (ways.length === 0) return undefined;
    const best = ways.reduce((x, y) => (clockwise(y) < clockwise(x) ? y : x));
    ways.splice(ways.indexOf(best), 1);
    return best;
  };

  const loops: number[][] = [];
  for (const [start, ways] of leaving) {
    while (ways.length > 0) {
      const walk = [start, ways.pop()!];
      while (walk.length > 1) {
        const c = next(walk[walk.length - 2], walk[walk.length - 1]);
        if (c === undefined) break;
        const seen = walk.indexOf(c);
        // A corner met again closes a loop, and the walk goes on from there.
        if (seen >= 0) loops.push(walk.splice(seen, walk.length, c));
        else walk.push(c);
      }
    }
  }

  const flat = (loop: number[]) => loop.map(p);
  const area = (points: P2[]) =>
    points.reduce((sum, a, i) => {
      const b = points[(i + 1) % points.length];
      return sum + a[0] * b[1] - b[0] * a[1];
    }, 0);
  const contains = (points: P2[], [x, y]: P2) => {
    let inside = false;
    points.forEach(([ax, ay], i) => {
      const [bx, by] = points[(i + 1) % points.length];
      if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    });
    return inside;
  };
  const outlines = loops
    .filter(loop => loop.length > 2 && area(flat(loop)) > 0)
    .map(loop => ({ loop, points: flat(loop), holes: [] as number[][] }))
    .sort((a, b) => area(a.points) - area(b.points));
  for (const loop of loops) {
    const points = flat(loop);
    if (loop.length < 3 || area(points) >= 0) continue;
    // Halfway along an edge, since a hole may share a corner with its outline.
    const middle: P2 = [(points[0][0] + points[1][0]) / 2, (points[0][1] + points[1][1]) / 2];
    outlines.find(o => contains(o.points, middle))?.holes.push(loop);
  }
  return outlines.map(({ loop, holes }) => ({ loop, ...(holes.length ? { holes } : {}) }));
}

type Triangle = { corners: [number, number, number]; key: number };

/** Triangles joined into polygons where they share an edge and a `key`. */
export function polygonsFromTriangles(
  vertices: Vec3[],
  triangles: Triangle[],
): Array<Polygon & { key: number }> {
  const sides = ([a, b, c]: number[]): Edge[] => [
    [a, b],
    [b, c],
    [c, a],
  ];
  const owner = new Map<string, number>();
  triangles.forEach((t, i) => {
    for (const [a, b] of sides(t.corners)) owner.set(`${t.key}:${a},${b}`, i);
  });
  const seen = new Set<number>();
  const out: Array<Polygon & { key: number }> = [];
  triangles.forEach((first, i) => {
    if (seen.has(i)) return;
    seen.add(i);
    const { key } = first;
    const border: Edge[] = [];
    const normal: Vec3 = [0, 0, 0];
    const work = [i];
    while (work.length > 0) {
      const { corners } = triangles[work.pop()!];
      areaVector(vertices, corners).forEach((n, k) => (normal[k] += n));
      for (const [a, b] of sides(corners)) {
        const across = owner.get(`${key}:${b},${a}`);
        if (across === undefined) border.push([a, b]);
        else if (!seen.has(across)) {
          seen.add(across);
          work.push(across);
        }
      }
    }
    for (const p of polygonsOf(vertices, border, normalize(normal))) out.push({ ...p, key });
  });
  return out;
}

const FLAT = 1e-4;

/** How far a corner is off the plane of the outline, at most. */
function bend(vertices: Vec3[], corners: number[], normal: Vec3, origin: Vec3): number {
  return Math.max(
    ...corners.map(v =>
      Math.abs(vertices[v].reduce((sum, n, k) => sum + (n - origin[k]) * normal[k], 0)),
    ),
  );
}

export const isFlat = (vertices: Vec3[], face: Polygon) =>
  bend(
    vertices,
    [face.loop, ...(face.holes ?? [])].flat(),
    normalize(areaVector(vertices, face.loop)),
    vertices[face.loop[0]],
  ) < FLAT;

/**
 * A face whose corners `moved` out of its plane, as flat pieces: a triangle at each such corner
 * where that leaves the rest flat, else triangles all over, joined again where they are level.
 * `normal` is the way the face looked before.
 */
export function flatPieces(
  vertices: Vec3[],
  face: Polygon,
  moved: Set<number>,
  normal: Vec3,
): Polygon[] {
  const pieces: Polygon[] = [];
  let rest = face;
  for (const v of face.holes ? [] : face.loop.filter(o => moved.has(o))) {
    if (rest.loop.length < 4 || isFlat(vertices, rest)) break;
    const { loop } = rest;
    const [n, i] = [loop.length, loop.indexOf(v)];
    const ear = [loop[(i + n - 1) % n], v, loop[(i + 1) % n]];
    const to2d = plane2d(normal);
    const [a, b, c] = ear.map(o => to2d(vertices[o]));
    const blocked = loop.some(o => {
      if (ear.includes(o)) return false;
      const q = to2d(vertices[o]);
      return turn(a, b, q) >= 0 && turn(b, c, q) >= 0 && turn(c, a, q) >= 0;
    });
    if (turn(a, b, c) < 1e-9 || blocked) continue;
    pieces.push({ loop: ear });
    rest = { loop: loop.filter(o => o !== v) };
  }
  if (isFlat(vertices, rest)) return [rest, ...pieces];

  const indices = triangulate(vertices, rest, normal);
  const triangles: Triangle[] = [];
  for (let t = 0; t < indices.length; t += 3) {
    const corners = indices.slice(t, t + 3) as Triangle['corners'];
    // The first earlier triangle whose plane this one lies in.
    const level = triangles.find(o => {
      const up = normalize(areaVector(vertices, o.corners));
      return bend(vertices, corners, up, vertices[o.corners[0]]) < FLAT;
    });
    triangles.push({ corners, key: level?.key ?? t });
  }
  return [...polygonsFromTriangles(vertices, triangles).map(({ key: _, ...p }) => p), ...pieces];
}
