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

export type SolidFace = { id: number; loop: number[]; material: string; uv?: FaceUv };

export type Solid = { vertices: Vec3[]; faces: SolidFace[]; nextFaceId: number };

/** Positions closer than this are one vertex (a tenth of a millimetre). */
const WELD = 1e-4;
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

/** Twice the face's area, pointing out of the block. */
function areaVector(vertices: Vec3[], loop: number[]): Vec3 {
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
function plane2d(normal: Vec3): (v: Vec3) => [number, number] {
  const [x, y, z] = normal.map(Math.abs);
  if (x >= y && x >= z) return normal[0] > 0 ? v => [v[1], v[2]] : v => [v[2], v[1]];
  if (y >= z) return normal[1] > 0 ? v => [v[2], v[0]] : v => [v[0], v[2]];
  return normal[2] > 0 ? v => [v[0], v[1]] : v => [v[1], v[0]];
}

type P2 = [number, number];
const turn = (a: P2, b: P2, c: P2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Triangles of a face as vertex indices, wound like the face. Handles concave faces. */
export function triangulate(vertices: Vec3[], loop: number[]): number[] {
  const to2d = plane2d(normalize(areaVector(vertices, loop)));
  const rest = loop.map(index => ({ index, p: to2d(vertices[index]) }));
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
          v !== a &&
          v !== b &&
          v !== c &&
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

function insideFace(vertices: Vec3[], loop: number[], normal: Vec3, point: Vec3): boolean {
  const to2d = plane2d(normal);
  const [px, py] = to2d(point);
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [ax, ay] = to2d(vertices[loop[i]]);
    const [bx, by] = to2d(vertices[loop[j]]);
    if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

export type SolidHit = { faceId: number; distance: number; point: Vec3 };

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
    if (insideFace(solid.vertices, face.loop, normal, point)) {
      best = { faceId: face.id, distance, point };
    }
  }
  return best;
}

/** Each edge once, as vertex indices. */
export function solidEdges(solid: Solid): Array<[number, number]> {
  const edges: Array<[number, number]> = [];
  for (const { loop } of solid.faces) {
    loop.forEach((a, i) => {
      const b = loop[(i + 1) % loop.length];
      if (a < b) edges.push([a, b]);
    });
  }
  return edges;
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
  const { vertices, loops } = compact(
    solid.vertices,
    solid.faces.map(f => f.loop),
  );
  return {
    vertices,
    faces: solid.faces.map((f, i) => ({ ...f, id: i + 1, loop: loops[i] })),
    nextFaceId: solid.faces.length + 1,
  };
}

/** Only the vertices the loops use, in order of first use. */
function compact(vertices: Vec3[], loops: number[][]): { vertices: Vec3[]; loops: number[][] } {
  const index = new Map<number, number>();
  const kept: Vec3[] = [];
  const keep = (v: number) => {
    if (!index.has(v)) index.set(v, kept.push(vertices[v]) - 1);
    return index.get(v)!;
  };
  return { loops: loops.map(loop => loop.map(keep)), vertices: kept };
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
  const faces = solid.faces.map(f => ({ ...f, loop: f.loop.slice() }));
  let nextFaceId = solid.nextFaceId;

  const moved = new Map<number, number>();
  for (const v of face.loop) {
    moved.set(v, vertices.length);
    vertices.push(round(along(solid.vertices[v], normal, distance)));
  }
  const target = faces.find(f => f.id === faceId)!;
  target.loop = face.loop.map(v => moved.get(v)!);

  face.loop.forEach((v, i) => {
    const w = face.loop[(i + 1) % face.loop.length];
    const [v2, w2] = [moved.get(v)!, moved.get(w)!];
    const original = acrossEdge(solid, face, v, w);
    const neighbour = original && faces.find(f => f.id === original.id)!;
    const at = neighbour?.loop.findIndex(
      (a, k, loop) => a === w && loop[(k + 1) % loop.length] === v,
    );
    const side = original && faceNormal(solid, original);
    // A wall that stands on this edge is covered as the face rises, so it always follows.
    const inward = cross(normal, sub(solid.vertices[w], solid.vertices[v]));
    const wall = side && dot(side, inward) > 0;
    const slides =
      side && (wall || !(newSides && distance > 0)) && Math.abs(dot(side, normal)) < PARALLEL;
    if (slides && at! >= 0) neighbour!.loop.splice(at! + 1, 0, w2, v2);
    else
      faces.push({
        id: nextFaceId++,
        loop: [v, w, w2, v2],
        material: face.material,
        // A side runs in directions of its own, so it takes the size of the texture only.
        ...(face.uv ? { uv: { scale: face.uv.scale, offset: [0, 0], rotation: 0 } } : {}),
      });
  });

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
function acrossEdge(solid: Solid, face: SolidFace, v: number, w: number): SolidFace | undefined {
  const candidates = solid.faces.filter(({ id, loop }) => {
    if (id === face.id) return false;
    return loop.some((a, k) => a === w && loop[(k + 1) % loop.length] === v);
  });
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
  for (const { loop } of faces) {
    loop.forEach((a, i) => {
      const key = `${a},${loop[(i + 1) % loop.length]}`;
      count.set(key, (count.get(key) ?? 0) + 1);
    });
  }
  return count;
}

/** Weld, drop folded-back edges, split edges where a corner meets them, drop spare corners. */
function tidy(solid: Solid): Solid {
  const { vertices } = solid;
  const weld = vertices.map((v, i) => {
    const same = vertices.findIndex(o => length(sub(o, v)) < WELD);
    return same < 0 ? i : same;
  });
  let faces = solid.faces.map(f => ({ ...f, loop: f.loop.map(v => weld[v]) }));

  for (const face of faces) {
    const { loop } = face;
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
  }
  faces = faces.filter(f => f.loop.length > 2);

  const eachEdge = (loop: number[], cb: (a: number, b: number) => void) =>
    loop.forEach((a, i) => cb(a, loop[(i + 1) % loop.length]));
  const count = edgeCounts(faces);
  const isOpen = (a: number, b: number) => count.get(`${a},${b}`) !== count.get(`${b},${a}`);
  const open = new Set<number>();
  for (const { loop } of faces) {
    eachEdge(loop, (a, b) => {
      if (isOpen(a, b)) open.add(a).add(b);
    });
  }
  if (open.size > 0) {
    for (const face of faces) {
      const loop: number[] = [];
      eachEdge(face.loop, (a, b) => {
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
      face.loop = loop;
    }
  }

  const users = new Map<number, SolidFace[]>();
  for (const face of faces)
    for (const v of face.loop) users.set(v, [...(users.get(v) ?? []), face]);
  for (const [v, using] of users) {
    const spare =
      using.length === 2 &&
      using.every(({ loop }) => {
        const i = loop.indexOf(v);
        const [a, c] = [loop[(i + loop.length - 1) % loop.length], loop[(i + 1) % loop.length]];
        return loop.length > 3 && collinear(vertices[a], vertices[v], vertices[c]);
      });
    if (spare) for (const face of using) face.loop = face.loop.filter(o => o !== v);
  }

  const { vertices: kept, loops } = compact(
    vertices,
    faces.map(f => f.loop),
  );
  return {
    vertices: kept,
    faces: faces.map((f, i) => ({ ...f, loop: loops[i] })),
    nextFaceId: solid.nextFaceId,
  };
}

export function volume(solid: Solid): number {
  let six = 0;
  for (const { loop } of solid.faces) {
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
  for (const { id, loop } of faces) {
    if (ids.has(id) || new Set(loop).size !== loop.length) return 'unsupported';
    ids.add(id);
  }
  // Every edge is walked as often each way: once, or twice where two parts touch along it.
  const count = edgeCounts(faces);
  for (const [key, n] of count) {
    if (count.get(key.split(',').reverse().join(',')) !== n) return 'unsupported';
  }

  const info = faces.map(face => {
    const normal = faceNormal(solid, face);
    const triangles = triangulate(vertices, face.loop);
    return { face, normal, offset: dot(normal, vertices[face.loop[0]]), triangles };
  });
  for (const { face, normal, offset, triangles } of info) {
    if (triangles.length !== (face.loop.length - 2) * 3) return 'unsupported';
    if (length(areaVector(vertices, face.loop)) < 1e-6) return 'unsupported';
    if (face.loop.some(v => Math.abs(dot(normal, vertices[v]) - offset) > 1e-3))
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
      if (insideFace(vertices, face.loop, normal, point)) return 'collides';
    }
    // A part pushed flat: two faces back to back in one plane.
    for (const other of info) {
      if (dot(other.normal, normal) > -0.9999 || Math.abs(other.offset + offset) > WELD) continue;
      for (let t = 0; t < other.triangles.length; t += 3) {
        const [p, q, r] = other.triangles.slice(t, t + 3).map(v => vertices[v]);
        const centre = [0, 1, 2].map(k => (p[k] + q[k] + r[k]) / 3) as Vec3;
        touches ||= insideFace(vertices, face.loop, normal, centre);
      }
    }
  }
  return touches ? 'touches' : null;
}

export const isSound = (solid: Solid) => solidProblem(solid) === null;
