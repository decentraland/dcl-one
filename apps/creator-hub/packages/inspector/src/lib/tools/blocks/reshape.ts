import { flatPieces, isFlat, polygonsOf } from './polygons';
import type { PushPull, Solid, SolidFace, Vec3 } from './solid';
import {
  WELD,
  along,
  cornersOf,
  cross,
  dot,
  faceEdges,
  faceNormal,
  findFace,
  insideFace,
  length,
  loopsOf,
  mapLoops,
  normalize,
  round,
  solidProblem,
  sub,
  tidy,
} from './solid';
import { DEFAULT_UV, faceAxes } from './surface';

/** A corner, or both ends of an edge, by where they are: an edit may number corners anew. */
export type Part = Vec3[];

export const vertexAt = (solid: Solid, point: Vec3) =>
  solid.vertices.findIndex(v => length(sub(v, point)) < WELD);

/** Whether a solid has the corner, or the edge between both corners. */
export function hasPart(solid: Solid, part: Part): boolean {
  const [a, b] = part.map(p => vertexAt(solid, p));
  if (part.length === 1) return a >= 0;
  return solid.faces.some(f => faceEdges(f).some(([p, q]) => p === a && q === b));
}

export const checked = (solid: Solid): PushPull => {
  const problem = solidProblem(solid);
  return problem ? { problem } : { solid };
};

/** The face's texture held where it is, for pieces that will look other ways than it did. */
const heldUv = (face: SolidFace, normal: Vec3) => ({
  ...(face.uv ?? DEFAULT_UV),
  axes: face.uv?.axes ?? faceAxes(normal),
});

/**
 * Move corners by the same step. A face that would bend is split into flat ones; corners that
 * land on another become one with it, so an edge can close onto its neighbour.
 */
export function moveCorners(solid: Solid, points: Vec3[], by: Vec3): PushPull {
  if (length(by) < WELD) return { solid };
  const moved = new Set(points.map(p => vertexAt(solid, p)).filter(v => v >= 0));
  if (moved.size === 0) return { problem: 'unsupported' };
  const vertices = solid.vertices.map((v, i) => (moved.has(i) ? round(along(v, by, 1)) : v));
  let { nextFaceId } = solid;
  const faces = solid.faces.flatMap((face): SolidFace[] => {
    if (!cornersOf(face).some(v => moved.has(v)) || isFlat(vertices, face)) return [face];
    const normal = faceNormal(solid, face);
    const { loop: _, holes: __, ...look } = face;
    const uv = heldUv(face, normal);
    return flatPieces(vertices, face, moved, normal).map((piece, i) => ({
      ...look,
      uv,
      ...piece,
      id: i === 0 ? face.id : nextFaceId++,
    }));
  });
  return checked(tidy({ vertices, faces, nextFaceId }));
}

/**
 * A smaller copy of a face inside it, `distance` from its edges, with a frame of new faces
 * around it. The copy keeps the face's id. `to` and `back` lead to a space where the distance
 * is measured, for a block that is stretched.
 */
export function insetFace(
  solid: Solid,
  faceId: number,
  distance: number,
  to: (v: Vec3) => Vec3 = v => v,
  back: (v: Vec3) => Vec3 = v => v,
): PushPull {
  const face = findFace(solid, faceId);
  if (!face) return { problem: 'unsupported' };
  if (distance < WELD) return { solid };
  const vertices = solid.vertices.slice();
  const scene = solid.vertices.map(to);
  const normal = faceNormal({ ...solid, vertices: scene }, face);
  const mirrored = dot(toDirection(faceNormal(solid, face), to), normal) < 0;
  const frame: SolidFace[] = [];
  let { nextFaceId } = solid;
  let crossed = false;
  const inner = mapLoops(face, loop => {
    const n = loop.length;
    const dir = loop.map((v, i) => normalize(sub(scene[loop[(i + 1) % n]], scene[v])));
    const inward = dir.map(d => cross(normal, d));
    const moved = loop.map((v, i) => {
      const [a, b] = [inward[(i + n - 1) % n], inward[i]];
      // Where the two edges beside the corner meet once both have moved in.
      const middle = along(a, b, 1);
      const spread = 1 + dot(a, b);
      if (spread < 1e-3) crossed = true;
      const point = round(back(along(scene[v], middle, distance / Math.max(spread, 1e-3))));
      return vertices.push(point) - 1;
    });
    loop.forEach((v, i) => {
      const j = (i + 1) % n;
      if (dot(sub(to(vertices[moved[j]]), to(vertices[moved[i]])), dir[i]) < WELD) crossed = true;
      const { id: _, loop: __, holes: ___, ...look } = face;
      frame.push({ ...look, id: nextFaceId++, loop: [v, loop[j], moved[j], moved[i]] });
    });
    return moved;
  });
  if (crossed || mirrored) return { problem: 'empty' };
  const faces = solid.faces.map(f => (f.id === faceId ? inner : f)).concat(frame);
  return checked(tidy({ vertices, faces, nextFaceId }));
}

/** A face normal after an affine move, not of unit length. Only its side is used. */
function toDirection(normal: Vec3, to: (v: Vec3) => Vec3): Vec3 {
  return sub(to(normal), to([0, 0, 0]));
}

/** The lines a plane through `point` draws around a solid, as pairs of points. */
export function sectionLines(solid: Solid, point: Vec3, normal: Vec3): Array<[Vec3, Vec3]> {
  return solid.faces.flatMap(face => {
    const { vertices, pairs } = crossings(solid.vertices, face, point, normal);
    return pairs.map(([a, b]): [Vec3, Vec3] => [vertices[a], vertices[b]]);
  });
}

/** Where a plane crosses a face: new corners on its edges, and the lines between them. */
function crossings(from: Vec3[], face: SolidFace, point: Vec3, normal: Vec3) {
  const vertices = from.slice();
  const height = (v: number) => dot(normal, sub(vertices[v], point));
  const split = mapLoops(face, loop =>
    loop.flatMap((a, i) => {
      const b = loop[(i + 1) % loop.length];
      const [ha, hb] = [height(a), height(b)];
      if (Math.abs(ha) < WELD || Math.abs(hb) < WELD || ha > 0 === hb > 0) return [a];
      // From the same end for both faces of the edge, so both get the same point.
      const [p, q, t] = a < b ? [a, b, ha / (ha - hb)] : [b, a, hb / (hb - ha)];
      const at = round(along(vertices[p], sub(vertices[q], vertices[p]), t));
      return [a, vertices.push(at) - 1];
    }),
  );
  const facing = normalize(areaVectorOf(from, face));
  const line = cross(normal, facing);
  const on = [...new Set(cornersOf(split))]
    .filter(v => Math.abs(height(v)) < WELD)
    .sort((a, b) => dot(line, vertices[a]) - dot(line, vertices[b]));
  const edges = new Set(faceEdges(split).flatMap(([a, b]) => [`${a},${b}`, `${b},${a}`]));
  const pairs: Array<[number, number]> = [];
  // A face that lies in the plane has no line across it.
  if (length(line) > 1e-3) {
    for (let i = 0; i + 1 < on.length; i++) {
      const [a, b] = [on[i], on[i + 1]];
      const middle = along(vertices[a], sub(vertices[b], vertices[a]), 0.5);
      if (!edges.has(`${a},${b}`) && insideFace(vertices, split, facing, middle))
        pairs.push([a, b]);
    }
  }
  return { vertices, split, pairs, facing };
}

const areaVectorOf = (vertices: Vec3[], face: SolidFace) =>
  faceNormal({ vertices, faces: [], nextFaceId: 0 }, face);

/** Cut the faces along a plane, all the way around. The shape stays the same. */
export function cutAround(solid: Solid, point: Vec3, normal: Vec3): PushPull {
  let { vertices, nextFaceId } = solid;
  const faces = solid.faces.flatMap((face): SolidFace[] => {
    const cut = crossings(vertices, face, point, normal);
    vertices = cut.vertices;
    if (cut.pairs.length === 0) return [cut.split];
    const edges = [
      ...loopsOf(cut.split).flatMap(loop => faceEdges({ loop })),
      ...cut.pairs.flatMap(
        ([a, b]): Array<[number, number]> => [
          [a, b],
          [b, a],
        ],
      ),
    ];
    const { loop: _, holes: __, ...look } = face;
    return polygonsOf(vertices, edges, cut.facing).map((piece, i) => ({
      ...look,
      ...piece,
      id: i === 0 ? face.id : nextFaceId++,
    }));
  });
  if (nextFaceId === solid.nextFaceId) return { problem: 'unsupported' };
  return checked(tidy({ vertices, faces, nextFaceId }));
}
