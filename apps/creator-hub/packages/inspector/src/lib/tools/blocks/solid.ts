/**
 * An editable block: shared vertices and faces with any number of corners. Every face keeps
 * its id through an edit, so a selection and a material stay with it. Coordinates are the
 * entity's local space in scene axes; a face's corners run so that its right-hand normal
 * points out of the block.
 */
export type Vec3 = [number, number, number];

/**
 * How a texture lies on a face, in metres of the block's own space, so it stays where it is
 * when a face moves. `axes` are the directions its width and height run along; without them
 * they follow from the face's normal: level on a wall, east and north on a floor.
 */
export type FaceUv = {
  /** Metres one repeat covers, across and up. */
  scale: [number, number];
  /** Metres. */
  offset: [number, number];
  /** Degrees. */
  rotation: number;
  axes?: [Vec3, Vec3];
};

export type SolidFace = {
  id: number;
  loop: number[];
  /** Openings in the face, wound the other way, so the face is on the left of every edge. */
  holes?: number[][];
  material: string;
  uv?: FaceUv;
  /** Shaded as one curve with neighbours that are smooth too, up to this many degrees apart. */
  smooth?: number;
};

export type Solid = { vertices: Vec3[]; faces: SolidFace[]; nextFaceId: number };

/** Positions closer than this are one vertex (a tenth of a millimetre). */
export const WELD = 1e-4;
const PARALLEL = 1e-4;

export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const along = (a: Vec3, dir: Vec3, t: number): Vec3 => [
  a[0] + dir[0] * t,
  a[1] + dir[1] * t,
  a[2] + dir[2] * t,
];
export const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a: Vec3): Vec3 => {
  const l = length(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

export const round = (v: Vec3): Vec3 => v.map(n => Math.round(n * 1e5) / 1e5 + 0) as Vec3;

export function boxSolid(size: { x: number; y: number; z: number }, material: string): Solid {
  const [x, y, z] = [size.x / 2, size.y, size.z / 2];
  const loops = [
    [3, 7, 6, 2], // top
    [0, 1, 5, 4], // bottom
    [0, 3, 2, 1], // south
    [5, 6, 7, 4], // north
    [1, 2, 6, 5], // east
    [4, 7, 3, 0], // west
  ];
  return {
    vertices: [
      [-x, 0, -z],
      [x, 0, -z],
      [x, y, -z],
      [-x, y, -z],
      [-x, 0, z],
      [x, 0, z],
      [x, y, z],
      [-x, y, z],
    ],
    faces: loops.map((loop, i) => ({ id: i + 1, loop, material })),
    nextFaceId: loops.length + 1,
  };
}

/** The lowest and highest corner of a set of points. */
export function bounds(points: Vec3[]): { min: Vec3; max: Vec3 } {
  const pick = (of: typeof Math.min) => [0, 1, 2].map(k => of(...points.map(p => p[k]))) as Vec3;
  return { min: pick(Math.min), max: pick(Math.max) };
}

type Loops = Pick<SolidFace, 'loop' | 'holes'>;

/** The outline of a face, then its holes. */
export const loopsOf = ({ loop, holes }: Loops): number[][] => (holes ? [loop, ...holes] : [loop]);

/** The face with each of its loops changed; loops left without an area go. */
export function mapLoops<F extends Loops>(face: F, change: (loop: number[]) => number[]): F {
  const { holes, ...rest } = face;
  const kept = holes?.map(change).filter(loop => loop.length > 2);
  return { ...rest, loop: change(face.loop), ...(kept?.length ? { holes: kept } : {}) } as F;
}

/** A face's corners in the order its mesh and texture coordinates list them. */
export const cornersOf = (face: Loops): number[] => loopsOf(face).flat();

const eachEdge = (loop: number[], cb: (a: number, b: number) => void) =>
  loop.forEach((a, i) => cb(a, loop[(i + 1) % loop.length]));

/** Every edge of a face, with the face on its left. */
export function faceEdges(face: Loops): Array<[number, number]> {
  const edges: Array<[number, number]> = [];
  for (const loop of loopsOf(face)) eachEdge(loop, (a, b) => edges.push([a, b]));
  return edges;
}

/** Twice the loop's area, pointing out of the block. */
export function areaVector(vertices: Vec3[], loop: number[]): Vec3 {
  const origin = vertices[loop[0]];
  const sum: Vec3 = [0, 0, 0];
  for (let i = 1; i + 1 < loop.length; i++) {
    const c = cross(sub(vertices[loop[i]], origin), sub(vertices[loop[i + 1]], origin));
    for (let k = 0; k < 3; k++) sum[k] += c[k];
  }
  return sum;
}

export const faceNormal = (solid: Solid, face: SolidFace): Vec3 =>
  normalize(areaVector(solid.vertices, face.loop));

export const findFace = (solid: Solid, id: number) => solid.faces.find(f => f.id === id);

/** The two axes that keep a face's shape best when its third is dropped, in winding order. */
export function plane2d(normal: Vec3): (v: Vec3) => [number, number] {
  const [x, y, z] = normal.map(Math.abs);
  if (x >= y && x >= z) return normal[0] > 0 ? v => [v[1], v[2]] : v => [v[2], v[1]];
  if (y >= z) return normal[1] > 0 ? v => [v[2], v[0]] : v => [v[0], v[2]];
  return normal[2] > 0 ? v => [v[0], v[1]] : v => [v[1], v[0]];
}

export type P2 = [number, number];
export const turn = (a: P2, b: P2, c: P2) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Whether two segments cross or touch, other than at an end they share. */
function segmentsMeet(a: P2, b: P2, c: P2, d: P2): boolean {
  const eps = 1e-9;
  const [abc, abd, cda, cdb] = [turn(a, b, c), turn(a, b, d), turn(c, d, a), turn(c, d, b)];
  const apart = (p: number, q: number) => (p > eps && q > eps) || (p < -eps && q < -eps);
  if (apart(abc, abd) || apart(cda, cdb)) return false;
  if ([abc, abd, cda, cdb].some(t => Math.abs(t) > eps)) return true;
  const k = Math.abs(b[0] - a[0]) > Math.abs(b[1] - a[1]) ? 0 : 1;
  return (
    Math.max(Math.min(a[k], b[k]), Math.min(c[k], d[k])) <=
    Math.min(Math.max(a[k], b[k]), Math.max(c[k], d[k]))
  );
}

type Corner = { index: number; p: P2 };

/** One outline that walks in and out of each hole along a line that crosses nothing. */
function bridged(outer: Corner[], holes: Corner[][]): Corner[] {
  let path = outer;
  const left = holes.slice();
  while (left.length > 0) {
    const edges = [path, ...left].flatMap(loop =>
      loop.map((a, i): [Corner, Corner] => [a, loop[(i + 1) % loop.length]]),
    );
    const bridges = left.flatMap((hole, h) =>
      path.flatMap((a, i) =>
        hole.map((b, j) => ({ h, i, j, a, b, size: Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]) })),
      ),
    );
    bridges.sort((a, b) => a.size - b.size);
    const clear = bridges.find(({ i, a, b }) => {
      const n = path.length;
      const [before, after] = [path[(i + n - 1) % n].p, path[(i + 1) % n].p];
      // It leaves from the inside of the corner, which may be walked more than once.
      const [l, r] = [turn(before, a.p, b.p) >= 0, turn(a.p, after, b.p) >= 0];
      if (turn(before, a.p, after) >= 0 ? !(l && r) : !(l || r)) return false;
      return edges.every(
        ([c, d]) =>
          [c.index, d.index].some(e => e === a.index || e === b.index) ||
          !segmentsMeet(a.p, b.p, c.p, d.p),
      );
    });
    if (!clear) return path;
    const { h, i, j } = clear;
    const [hole] = left.splice(h, 1);
    path = [...path.slice(0, i + 1), ...hole.slice(j), ...hole.slice(0, j + 1), ...path.slice(i)];
  }
  return path;
}

/** How many triangles fill a face. */
const triangleCount = (face: Loops) => cornersOf(face).length + 2 * (loopsOf(face).length - 1) - 2;

/**
 * Triangles of a face as vertex indices, wound like the face. Handles concave faces and holes.
 * `normal` is the side to look from; the face's own without it.
 */
export function triangulate(vertices: Vec3[], face: Loops, normal?: Vec3): number[] {
  const to2d = plane2d(normal ?? normalize(areaVector(vertices, face.loop)));
  const corners = (loop: number[]) => loop.map(index => ({ index, p: to2d(vertices[index]) }));
  const [outer, ...holes] = loopsOf(face).map(corners);
  const rest = bridged(outer, holes);
  const out: number[] = [];
  const eps = 1e-9;
  while (rest.length > 3) {
    const n = rest.length;
    let ear = -1;
    for (let i = 0; i < n && ear < 0; i++) {
      const a = rest[(i + n - 1) % n];
      const b = rest[i];
      const c = rest[(i + 1) % n];
      if (turn(a.p, b.p, c.p) <= eps) continue;
      const blocked = rest.some(
        v =>
          v.index !== a.index &&
          v.index !== b.index &&
          v.index !== c.index &&
          turn(a.p, b.p, v.p) >= -eps &&
          turn(b.p, c.p, v.p) >= -eps &&
          turn(c.p, a.p, v.p) >= -eps,
      );
      if (!blocked) ear = i;
    }
    if (ear < 0) break;
    out.push(rest[(ear + n - 1) % n].index, rest[ear].index, rest[(ear + 1) % n].index);
    rest.splice(ear, 1);
  }
  if (rest.length === 3) out.push(rest[0].index, rest[1].index, rest[2].index);
  return out;
}

export function insideFace(vertices: Vec3[], face: Loops, normal: Vec3, point: Vec3): boolean {
  const to2d = plane2d(normal);
  const [px, py] = to2d(point);
  let inside = false;
  for (const [a, b] of faceEdges(face)) {
    const [ax, ay] = to2d(vertices[a]);
    const [bx, by] = to2d(vertices[b]);
    if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

type SolidHit = { faceId: number; distance: number; point: Vec3 };

/** The nearest face a ray meets from outside. `distance` is in lengths of `dir`. */
export function raycastSolid(solid: Solid, origin: Vec3, dir: Vec3): SolidHit | null {
  let best: SolidHit | null = null;
  for (const face of solid.faces) {
    const normal = faceNormal(solid, face);
    const facing = dot(normal, dir);
    if (facing >= 0) continue;
    const distance = dot(normal, sub(solid.vertices[face.loop[0]], origin)) / facing;
    if (distance <= 0 || (best && distance >= best.distance)) continue;
    const point = along(origin, dir, distance);
    if (insideFace(solid.vertices, face, normal, point)) {
      best = { faceId: face.id, distance, point };
    }
  }
  return best;
}

/** Each edge once, as vertex indices. */
export function solidEdges(solid: Solid): Array<[number, number]> {
  const edges: Array<[number, number]> = [];
  for (const face of solid.faces) edges.push(...faceEdges(face).filter(([a, b]) => a < b));
  return edges;
}

/** The edges that aren't shaded away between two smooth faces. */
export function sharpEdges(solid: Solid): Array<[number, number]> {
  const curved = new Set(
    solid.faces.flatMap(f => (f.smooth ? faceEdges(f).map(([a, b]) => `${a},${b}`) : [])),
  );
  return solidEdges(solid).filter(
    ([a, b]) => !(curved.has(`${a},${b}`) && curved.has(`${b},${a}`)),
  );
}

/** Why a shape is not a sound block. */
export type SolidProblem =
  /** Nothing, or nearly nothing, is left. */
  | 'empty'
  /** A part runs into another. */
  | 'collides'
  /** A part ends flat against another, which would leave a hidden wall between them. */
  | 'touches'
  /** The faces don't close: a move this editor can't work out. */
  | 'unsupported';

export type PushPull = { solid: Solid } | { problem: SolidProblem };

/**
 * The same shape written one way: faces numbered in order, corners in order of first use. Two
 * blocks edited into the same shape then make the same file. Face `n` of the list gets id `n + 1`.
 */
export function canonical(solid: Solid): Solid {
  const { vertices, faces } = compact(solid.vertices, solid.faces);
  return {
    vertices,
    faces: faces.map((f, i) => ({ ...f, id: i + 1 })),
    nextFaceId: faces.length + 1,
  };
}

/** Only the vertices the faces use, in order of first use. */
function compact(vertices: Vec3[], faces: SolidFace[]): { vertices: Vec3[]; faces: SolidFace[] } {
  const index = new Map<number, number>();
  const kept: Vec3[] = [];
  const keep = (v: number) => {
    if (!index.has(v)) index.set(v, kept.push(vertices[v]) - 1);
    return index.get(v)!;
  };
  return { faces: faces.map(f => mapLoops(f, loop => loop.map(keep))), vertices: kept };
}

/**
 * Move a face along its normal by `distance` metres, out (positive) or in. A side that
 * already runs along the normal grows or shrinks with it; elsewhere a new side appears.
 * `newSides` always adds new sides when pulling out, so the added part can be shaped on its
 * own. Says why when the result would not be a sound block.
 */
export function pushPull(
  solid: Solid,
  faceId: number,
  distance: number,
  newSides = false,
): PushPull {
  const face = findFace(solid, faceId);
  if (!face) return { problem: 'unsupported' };
  if (Math.abs(distance) < WELD) return { solid };
  const direct = slide(solid, faceId, distance, newSides);
  if ('solid' in direct) return direct;
  // The way there may pass the end of a side, where the face starts to run along another one:
  // stop at each such height and go on from there.
  const normal = faceNormal(solid, face);
  const start = solid.vertices[face.loop[0]];
  const heights = solid.vertices
    .map(v => dot(normal, sub(v, start)) * Math.sign(distance))
    .filter(h => h > WELD && h < Math.abs(distance) - WELD)
    .sort((a, b) => a - b)
    .filter((h, i, all) => i === 0 || h - all[i - 1] > WELD);
  let done = 0;
  let current = solid;
  for (const height of [...heights, Math.abs(distance)]) {
    const next = slide(current, faceId, (height - done) * Math.sign(distance), newSides && !done);
    if ('problem' in next) return heights.length > 0 ? next : direct;
    current = next.solid;
    done = height;
  }
  return { solid: current };
}

/** {@link pushPull} in one go, for a face that meets the same sides all the way. */
function slide(solid: Solid, faceId: number, distance: number, newSides: boolean): PushPull {
  const face = findFace(solid, faceId);
  if (!face) return { problem: 'unsupported' };
  const normal = faceNormal(solid, face);
  const vertices = solid.vertices.slice();
  const faces = solid.faces.map(f => mapLoops(f, loop => loop.slice()));
  let nextFaceId = solid.nextFaceId;

  const moved = new Map<number, number>();
  for (const v of new Set(cornersOf(face))) {
    moved.set(v, vertices.length);
    vertices.push(round(along(solid.vertices[v], normal, distance)));
  }
  const target = faces.findIndex(f => f.id === faceId);
  faces[target] = mapLoops(face, loop => loop.map(v => moved.get(v)!));

  for (const [v, w] of faceEdges(face)) {
    const [v2, w2] = [moved.get(v)!, moved.get(w)!];
    const original = acrossEdge(solid, face, v, w);
    const neighbour = original && faces.find(f => f.id === original.id)!;
    const meets = (loop: number[]) =>
      loop.findIndex((a, k) => a === w && loop[(k + 1) % loop.length] === v);
    const beside = neighbour && loopsOf(neighbour).find(loop => meets(loop) >= 0);
    const side = original && faceNormal(solid, original);
    // A wall that stands on this edge is covered as the face rises, so it always follows.
    const inward = cross(normal, sub(solid.vertices[w], solid.vertices[v]));
    const wall = side && dot(side, inward) > 0;
    const slides =
      side && (wall || !(newSides && distance > 0)) && Math.abs(dot(side, normal)) < PARALLEL;
    if (slides && beside) beside.splice(meets(beside) + 1, 0, w2, v2);
    else
      faces.push({
        id: nextFaceId++,
        loop: [v, w, w2, v2],
        material: face.material,
        // A side runs in directions of its own, so it takes the size of the texture only.
        ...(face.uv ? { uv: { scale: face.uv.scale, offset: [0, 0], rotation: 0 } } : {}),
      });
  }

  const result = tidy({ vertices, faces, nextFaceId });
  if (volume(result) < 1e-6 || !findFace(result, faceId)) return { problem: 'empty' };
  const normals = new Map(solid.faces.map(f => [f.id, faceNormal(solid, f)]));
  const turned = result.faces.some(f => {
    const before = normals.get(f.id);
    return before && dot(before, faceNormal(result, f)) < 0.99;
  });
  if (turned) return { problem: 'collides' };
  const problem = solidProblem(result);
  return problem ? { problem } : { solid: result };
}

/**
 * The face on the other side of an edge. Where parts of a block touch along an edge, four
 * faces meet there: it is the first one reached going through the inside of the block.
 */
export function acrossEdge(
  solid: Solid,
  face: SolidFace,
  v: number,
  w: number,
): SolidFace | undefined {
  const candidates = solid.faces.filter(
    other => other.id !== face.id && faceEdges(other).some(([a, b]) => a === w && b === v),
  );
  if (candidates.length < 2) return candidates[0];
  const normal = faceNormal(solid, face);
  const edge = sub(solid.vertices[w], solid.vertices[v]);
  const inward = cross(normal, normalize(edge));
  const angle = (other: SolidFace) => {
    const dir = cross(faceNormal(solid, other), normalize(sub([0, 0, 0], edge)));
    const a = Math.atan2(-dot(dir, normal), dot(dir, inward));
    return a > 1e-6 ? a : a + 2 * Math.PI;
  };
  return candidates.reduce((best, f) => (angle(f) < angle(best) ? f : best));
}

/** Whether b lies on the line through a and c. */
function collinear(a: Vec3, b: Vec3, c: Vec3): boolean {
  const ab = sub(b, a);
  const bc = sub(c, b);
  return length(cross(ab, bc)) <= WELD * Math.max(length(ab), length(bc));
}

/** How often each directed edge is used. */
function edgeCounts(faces: SolidFace[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const face of faces) {
    for (const edge of faceEdges(face)) {
      const key = `${edge}`;
      count.set(key, (count.get(key) ?? 0) + 1);
    }
  }
  return count;
}

/** Weld, drop folded-back edges, split edges where a corner meets them, drop spare corners. */
export function tidy(solid: Solid): Solid {
  const { vertices } = solid;
  const weld = vertices.map((v, i) => {
    const same = vertices.findIndex(o => length(sub(o, v)) < WELD);
    return same < 0 ? i : same;
  });
  const unfolded = (from: number[]) => {
    const loop = from.map(v => weld[v]);
    for (let i = 0; i < loop.length && loop.length > 2; ) {
      const a = loop[(i + loop.length - 1) % loop.length];
      const b = loop[i];
      const c = loop[(i + 1) % loop.length];
      const [ab, bc] = [sub(vertices[b], vertices[a]), sub(vertices[c], vertices[b])];
      const foldsBack =
        a === c || (dot(ab, bc) < 0 && collinear(vertices[a], vertices[b], vertices[c]));
      if (a === b || foldsBack) {
        loop.splice(i, 1);
        i = 0;
      } else i++;
    }
    return loop;
  };
  let faces = solid.faces.map(f => mapLoops(f, unfolded)).filter(f => f.loop.length > 2);

  const count = edgeCounts(faces);
  const isOpen = (a: number, b: number) => count.get(`${a},${b}`) !== count.get(`${b},${a}`);
  const open = new Set(faces.flatMap(faceEdges).flatMap(([a, b]) => (isOpen(a, b) ? [a, b] : [])));
  if (open.size > 0) {
    const split = (from: number[]) => {
      const loop: number[] = [];
      eachEdge(from, (a, b) => {
        loop.push(a);
        if (!isOpen(a, b)) return;
        const edge = sub(vertices[b], vertices[a]);
        const size = dot(edge, edge);
        const between = [...open]
          .filter(v => v !== a && v !== b)
          .map(v => ({ v, t: dot(sub(vertices[v], vertices[a]), edge) / size }))
          .filter(
            ({ v, t }) =>
              t > 0 && t < 1 && length(sub(vertices[v], along(vertices[a], edge, t))) < WELD,
          )
          .sort((p, q) => p.t - q.t);
        loop.push(...between.map(p => p.v));
      });
      return loop;
    };
    faces = faces.map(f => mapLoops(f, split));
  }

  const users = new Map<number, number[][]>();
  for (const loop of faces.flatMap(loopsOf))
    for (const v of loop) users.set(v, [...(users.get(v) ?? []), loop]);
  const spare = new Set<number>();
  for (const [v, using] of users) {
    const straight = using.every(all => {
      const loop = all.filter(o => !spare.has(o));
      const i = loop.indexOf(v);
      const [a, c] = [loop[(i + loop.length - 1) % loop.length], loop[(i + 1) % loop.length]];
      return loop.length > 3 && collinear(vertices[a], vertices[v], vertices[c]);
    });
    if (using.length === 2 && straight) spare.add(v);
  }
  faces = faces.map(f => mapLoops(f, loop => loop.filter(v => !spare.has(v))));
  return { ...compact(vertices, faces), nextFaceId: solid.nextFaceId };
}

export function volume(solid: Solid): number {
  let six = 0;
  for (const loop of solid.faces.flatMap(loopsOf)) {
    const [a, ...rest] = loop.map(v => solid.vertices[v]);
    for (let i = 0; i + 1 < rest.length; i++) six += dot(a, cross(rest[i], rest[i + 1]));
  }
  return six / 6;
}

/** What is wrong with a shape, or null for a sound one. */
export function solidProblem(solid: Solid): SolidProblem | null {
  const { vertices, faces } = solid;
  if (faces.length < 4 || volume(solid) < 1e-6) return 'empty';
  const ids = new Set<number>();
  for (const face of faces) {
    if (ids.has(face.id)) return 'unsupported';
    if (loopsOf(face).some(loop => new Set(loop).size !== loop.length)) return 'unsupported';
    ids.add(face.id);
  }
  // Every edge is walked as often each way: once, or twice where two parts touch along it.
  const count = edgeCounts(faces);
  for (const [key, n] of count) {
    if (count.get(key.split(',').reverse().join(',')) !== n) return 'unsupported';
  }

  const info = faces.map(face => {
    const normal = faceNormal(solid, face);
    const triangles = triangulate(vertices, face);
    return { face, normal, offset: dot(normal, vertices[face.loop[0]]), triangles };
  });
  for (const { face, normal, offset, triangles } of info) {
    if (triangles.length !== triangleCount(face) * 3) return 'unsupported';
    const area = loopsOf(face).reduce((sum, l) => sum + dot(normal, areaVector(vertices, l)), 0);
    if (area < 1e-6) return 'unsupported';
    // An outline that crosses itself has triangles on top of each other.
    let covered = 0;
    for (let t = 0; t < triangles.length; t += 3) {
      covered += length(areaVector(vertices, triangles.slice(t, t + 3)));
    }
    if (covered > area * 1.0001 + 1e-6) return 'unsupported';
    if (cornersOf(face).some(v => Math.abs(dot(normal, vertices[v]) - offset) > 1e-3))
      return 'unsupported';
  }
  const edges = solidEdges(solid);
  let touches = false;
  for (const { face, normal, offset } of info) {
    for (const [a, b] of edges) {
      const da = dot(normal, vertices[a]) - offset;
      const db = dot(normal, vertices[b]) - offset;
      if (Math.abs(da) < WELD || Math.abs(db) < WELD || da > 0 === db > 0) continue;
      const point = along(vertices[a], sub(vertices[b], vertices[a]), da / (da - db));
      if (insideFace(vertices, face, normal, point)) return 'collides';
    }
    // A part pushed flat: two faces back to back in one plane.
    for (const other of info) {
      if (dot(other.normal, normal) > -0.9999 || Math.abs(other.offset + offset) > WELD) continue;
      for (let t = 0; t < other.triangles.length; t += 3) {
        const [p, q, r] = other.triangles.slice(t, t + 3).map(v => vertices[v]);
        const centre = [0, 1, 2].map(k => (p[k] + q[k] + r[k]) / 3) as Vec3;
        touches ||= insideFace(vertices, face, normal, centre);
      }
    }
  }
  return touches ? 'touches' : null;
}

export const isSound = (solid: Solid) => solidProblem(solid) === null;
