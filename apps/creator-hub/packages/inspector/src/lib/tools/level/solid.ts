/**
 * An editable block: shared vertices and faces with any number of corners. Every face keeps
 * its id through an edit, so a selection and a material stay with it. Coordinates are the
 * entity's local space in scene axes; a face's corners run so that its right-hand normal
 * points out of the block.
 */
export type Vec3 = [number, number, number];

export type SolidFace = { id: number; loop: number[]; material: string };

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

const round = (v: Vec3): Vec3 => v.map(n => Math.round(n * 1e5) / 1e5 + 0) as Vec3;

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

/**
 * Move a face along its normal by `distance` metres, out (positive) or in. A side that
 * already runs along the normal grows or shrinks with it; elsewhere a new side appears.
 * `newSides` always adds new sides when pulling out, so the added part can be shaped on its
 * own. Returns null when the result would not be a sound block.
 */
export function pushPull(
  solid: Solid,
  faceId: number,
  distance: number,
  newSides = false,
): Solid | null {
  const face = findFace(solid, faceId);
  if (!face) return null;
  if (Math.abs(distance) < WELD) return solid;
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
    const edgeAt = (loop: number[]) =>
      loop.findIndex((a, k) => a === w && loop[(k + 1) % loop.length] === v);
    const neighbour = faces.find(f => f.id !== faceId && edgeAt(f.loop) >= 0);
    const original = neighbour && findFace(solid, neighbour.id);
    const slides =
      original &&
      !(newSides && distance > 0) &&
      Math.abs(dot(faceNormal(solid, original), normal)) < PARALLEL;
    if (slides) neighbour.loop.splice(edgeAt(neighbour.loop) + 1, 0, w2, v2);
    else faces.push({ id: nextFaceId++, loop: [v, w, w2, v2], material: face.material });
  });

  const result = tidy({ vertices, faces, nextFaceId });
  const normals = new Map(solid.faces.map(f => [f.id, faceNormal(solid, f)]));
  const kept = result.faces.every(f => {
    const before = normals.get(f.id);
    return !before || dot(before, faceNormal(result, f)) > 0.99;
  });
  return kept && findFace(result, faceId) && isSound(result) ? result : null;
}

/** Whether b lies on the line through a and c. */
function collinear(a: Vec3, b: Vec3, c: Vec3): boolean {
  const ab = sub(b, a);
  const bc = sub(c, b);
  return length(cross(ab, bc)) <= WELD * Math.max(length(ab), length(bc));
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

  const directed = new Set<string>();
  const eachEdge = (loop: number[], cb: (a: number, b: number) => void) =>
    loop.forEach((a, i) => cb(a, loop[(i + 1) % loop.length]));
  for (const { loop } of faces) eachEdge(loop, (a, b) => directed.add(`${a},${b}`));
  const open = new Set<number>();
  for (const { loop } of faces) {
    eachEdge(loop, (a, b) => {
      if (!directed.has(`${b},${a}`)) open.add(a).add(b);
    });
  }
  if (open.size > 0) {
    for (const face of faces) {
      const loop: number[] = [];
      eachEdge(face.loop, (a, b) => {
        loop.push(a);
        if (directed.has(`${b},${a}`)) return;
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

  const index = new Map<number, number>();
  const kept: Vec3[] = [];
  const keep = (v: number) => {
    if (!index.has(v)) index.set(v, kept.push(vertices[v]) - 1);
    return index.get(v)!;
  };
  return {
    vertices: kept,
    faces: faces.map(f => ({ ...f, loop: f.loop.map(keep) })),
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

/** Closed, flat-faced, with no face crossing another, touching its back or itself. */
export function isSound(solid: Solid): boolean {
  const { vertices, faces } = solid;
  if (faces.length < 4 || volume(solid) < 1e-6) return false;
  const directed = new Set<string>();
  const ids = new Set<number>();
  for (const { id, loop } of faces) {
    if (ids.has(id) || new Set(loop).size !== loop.length) return false;
    ids.add(id);
    for (let i = 0; i < loop.length; i++) {
      const key = `${loop[i]},${loop[(i + 1) % loop.length]}`;
      if (directed.has(key)) return false;
      directed.add(key);
    }
  }
  for (const key of directed) if (!directed.has(key.split(',').reverse().join(','))) return false;

  const info = faces.map(face => {
    const normal = faceNormal(solid, face);
    const triangles = triangulate(vertices, face.loop);
    return { face, normal, offset: dot(normal, vertices[face.loop[0]]), triangles };
  });
  for (const { face, normal, offset, triangles } of info) {
    if (triangles.length !== (face.loop.length - 2) * 3) return false;
    if (length(areaVector(vertices, face.loop)) < 1e-6) return false;
    if (face.loop.some(v => Math.abs(dot(normal, vertices[v]) - offset) > 1e-3)) return false;
  }
  const edges = solidEdges(solid);
  for (const { face, normal, offset } of info) {
    for (const [a, b] of edges) {
      const da = dot(normal, vertices[a]) - offset;
      const db = dot(normal, vertices[b]) - offset;
      if (Math.abs(da) < WELD || Math.abs(db) < WELD || da > 0 === db > 0) continue;
      const point = along(vertices[a], sub(vertices[b], vertices[a]), da / (da - db));
      if (insideFace(vertices, face.loop, normal, point)) return false;
    }
    // A part pushed flat: two faces back to back in one plane.
    for (const other of info) {
      if (dot(other.normal, normal) > -0.9999 || Math.abs(other.offset + offset) > WELD) continue;
      for (let t = 0; t < other.triangles.length; t += 3) {
        const [p, q, r] = other.triangles.slice(t, t + 3).map(v => vertices[v]);
        const centre = [0, 1, 2].map(k => (p[k] + q[k] + r[k]) / 3) as Vec3;
        if (insideFace(vertices, face.loop, normal, centre)) return false;
      }
    }
  }
  return true;
}
