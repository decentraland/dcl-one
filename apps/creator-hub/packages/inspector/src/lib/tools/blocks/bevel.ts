import { flatPieces, isFlat } from './polygons';
import type { Part } from './reshape';
import { checked, vertexAt } from './reshape';
import { SMOOTH_DEGREES } from './shapes';
import type { PushPull, Solid, SolidFace, Vec3 } from './solid';
import {
  WELD,
  along,
  areaVector,
  cross,
  dot,
  faceEdges,
  length,
  loopsOf,
  mapLoops,
  normalize,
  round,
  sub,
  tidy,
} from './solid';

/** Flat strips that make one round edge. */
const ROUND_STRIPS = 4;
/** How far a round edge leans to where the sharp one was: a quarter circle for a square edge. */
const LEAN = Math.SQRT1_2;
/** A bevel this close to straight on past a corner ends beside it instead of running along. */
const STRAIGHT = 0.2;

const key = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);

/**
 * Replace edges by strips that start `distance` from them on both faces beside them, one flat
 * strip each or several that make them round. An edge that goes inwards is filled the same way.
 * Where bevelled edges meet, their strips meet too. `to` and `back` lead to a space where the
 * distance is measured, for a block that is stretched.
 */
export function bevelEdges(
  solid: Solid,
  edges: Part[],
  distance: number,
  rounded = false,
  to: (v: Vec3) => Vec3 = v => v,
  back: (v: Vec3) => Vec3 = v => v,
): PushPull {
  if (distance < WELD) return { solid };
  const picked = new Set(edges.map(([p, q]) => key(vertexAt(solid, p), vertexAt(solid, q))));
  const at = solid.vertices.map(to);
  const vertices = at.slice();
  const add = (v: Vec3) => vertices.push(v) - 1;
  let folded = false;

  // Where the strips' borders meet the other edges at a corner, as distances along each edge.
  const reach = new Map<string, number[]>();
  type Corner = { a: number; v: number; b: number; into: Vec3; from: Vec3 };
  /** A corner between edges a-v and v-b, with the ways from each edge into the face. */
  const cornerOf = (loop: number[], i: number, normal: Vec3): Corner => {
    const [a, v, b] = [
      loop[(i + loop.length - 1) % loop.length],
      loop[i],
      loop[(i + 1) % loop.length],
    ];
    return {
      a,
      v,
      b,
      into: cross(normal, normalize(sub(at[v], at[a]))),
      from: cross(normal, normalize(sub(at[b], at[v]))),
    };
  };
  const isPicked = (a: number, b: number) => picked.has(key(a, b));
  /** How quickly the edge v-end leaves the bevelled edge beside it. */
  const leaves = (v: number, end: number, inward: Vec3) =>
    dot(normalize(sub(at[end], at[v])), inward);
  const normals = solid.faces.map(f => normalize(areaVector(at, f.loop)));
  const eachCorner = (cb: (c: Corner) => void) =>
    solid.faces.forEach((face, f) => {
      for (const loop of loopsOf(face)) loop.forEach((_, i) => cb(cornerOf(loop, i, normals[f])));
    });
  eachCorner(({ a, v, b, into, from }) => {
    const [before, after] = [isPicked(a, v), isPicked(v, b)];
    if (before === after) return;
    const [end, inward] = before ? [b, into] : [a, from];
    const steep = leaves(v, end, inward);
    if (steep <= STRAIGHT) return;
    const name = `${v},${end}`;
    reach.set(name, [...(reach.get(name) ?? []), distance / steep]);
  });
  const onEdge = new Map<string, number>();
  for (const [name, all] of reach) {
    const [v, end] = name.split(',').map(Number);
    const size = all.reduce((sum, n) => sum + n, 0) / all.length;
    onEdge.set(name, add(along(at[v], normalize(sub(at[end], at[v])), size)));
  }

  /** The corners that take the place of one corner of a face, in the order of its loop. */
  const replaced = ({ a, v, b, into, from }: Corner): number[] => {
    const [before, after] = [isPicked(a, v), isPicked(v, b)];
    if (before && after) {
      const spread = 1 + dot(into, from);
      if (spread < 1e-3) folded = true;
      return [add(along(at[v], along(into, from, 1), distance / Math.max(spread, 1e-3)))];
    }
    const [start, end] = [a, b].map(o => onEdge.get(`${v},${o}`) ?? v);
    if (before)
      return leaves(v, b, into) > STRAIGHT ? [end] : [add(along(at[v], into, distance)), end];
    if (after)
      return leaves(v, a, from) > STRAIGHT ? [start] : [start, add(along(at[v], from, distance))];
    return start === end ? [start] : [start, end];
  };

  /** The border between what is left of the faces and the strips, for each bevelled edge. */
  const borders = new Map<string, [number, number]>();
  /** What closes the hole at each corner: the ways round it, the other way for each face. */
  const holes = new Map<number, Array<[number, number]>>();
  const open = (v: number, a: number, b: number) => {
    const ways = holes.get(v) ?? [];
    holes.set(v, ways);
    const back = ways.findIndex(([p, q]) => p === b && q === a);
    if (back >= 0) ways.splice(back, 1);
    else ways.push([a, b]);
  };
  const faces = solid.faces.map((face, f) =>
    mapLoops(face, loop => {
      const corners = loop.map((_, i) => replaced(cornerOf(loop, i, normals[f])));
      loop.forEach((v, i) => {
        const j = (i + 1) % loop.length;
        const [p, q] = [corners[i].at(-1)!, corners[j][0]];
        // The bevels at both ends of an edge have run past each other.
        if (dot(sub(vertices[q], vertices[p]), normalize(sub(at[loop[j]], at[v]))) < -WELD)
          folded = true;
        if (isPicked(v, loop[j])) borders.set(`${v},${loop[j]}`, [p, q]);
        for (let k = 0; k + 1 < corners[i].length; k++) open(v, corners[i][k + 1], corners[i][k]);
      });
      return corners.flat();
    }),
  );
  if (folded) return { problem: 'collides' };

  // A round edge turns along the same curve on every strip and face that ends at it.
  const curves = new Map<string, number[]>();
  const between = (a: number, b: number) =>
    curves.get(`${a},${b}`) ?? curves.get(`${b},${a}`)?.slice().reverse() ?? [];
  const curve = (v: number, a: number, b: number) => {
    if (!rounded || curves.has(`${a},${b}`) || curves.has(`${b},${a}`)) return;
    const points = Array.from({ length: ROUND_STRIPS - 1 }, (_, i) => {
      const t = (i + 1) / ROUND_STRIPS;
      const [wa, wv, wb] = [(1 - t) ** 2, 2 * t * (1 - t) * LEAN, t ** 2];
      const sum = wa + wv + wb;
      const [p, q, r] = [vertices[a], at[v], vertices[b]];
      return add(p.map((_, k) => (p[k] * wa + q[k] * wv + r[k] * wb) / sum) as Vec3);
    });
    curves.set(`${a},${b}`, points);
  };
  const filled = (loop: number[]) =>
    loop.flatMap((a, i) => [a, ...between(a, loop[(i + 1) % loop.length])]);

  let { nextFaceId } = solid;
  const looks = new Map<number, SolidFace>();
  const made: SolidFace[] = [];
  const put = (loop: number[], { material, uv }: SolidFace) => {
    const pieces = isFlat(vertices, { loop })
      ? [{ loop }]
      : flatPieces(vertices, { loop }, new Set(loop), normalize(areaVector(vertices, loop)));
    for (const piece of pieces) {
      made.push({
        ...piece,
        id: nextFaceId++,
        material,
        ...(uv ? { uv: { scale: uv.scale, offset: [0, 0], rotation: 0 } } : {}),
        ...(rounded ? { smooth: SMOOTH_DEGREES } : {}),
      });
    }
  };
  for (const face of solid.faces) {
    for (const [v, w] of faceEdges(face)) {
      const [own, other] = [borders.get(`${v},${w}`), borders.get(`${w},${v}`)];
      if (!own || !other || v > w) continue;
      looks.set(v, face);
      looks.set(w, face);
      const [av, aw, bw, bv] = [...own, ...other];
      open(v, bv, av);
      open(w, aw, bw);
      curve(v, av, bv);
      curve(w, aw, bw);
      const [start, end] = [
        [av, ...between(av, bv), bv],
        [aw, ...between(aw, bw), bw],
      ];
      for (let i = 0; i + 1 < start.length; i++)
        put([end[i], start[i], start[i + 1], end[i + 1]], face);
    }
  }
  for (const [v, ways] of holes) {
    while (ways.length > 0) {
      const [[first, second]] = ways.splice(0, 1);
      const loop = [first, second];
      while (loop.at(-1) !== first) {
        const next = ways.findIndex(([p]) => p === loop.at(-1));
        if (next < 0) return { problem: 'unsupported' };
        loop.push(ways.splice(next, 1)[0][1]);
      }
      loop.pop();
      if (loop.length < 3) continue;
      const look = looks.get(v) ?? solid.faces[0];
      const outline = filled(loop);
      if (!rounded || loop.includes(v)) {
        put(outline, look);
        continue;
      }
      // Round edges that meet make a round corner, bulging out as far as they do.
      const middle = loop.reduce<Vec3>(
        (sum, p) => along(sum, vertices[p], 1 / loop.length),
        [0, 0, 0],
      );
      const top = add(along(middle, sub(at[v], middle), 0.366));
      outline.forEach((p, i) => put([p, outline[(i + 1) % outline.length], top], look));
    }
  }
  return checked(
    tidy({
      vertices: vertices.map((v, i) => (i < at.length ? solid.vertices[i] : round(back(v)))),
      faces: [...faces.map(f => mapLoops(f, filled)), ...made],
      nextFaceId,
    }),
  );
}

export const edgesOfFace = (solid: Solid, face: SolidFace): Part[] =>
  faceEdges(face)
    .map(edge => edge.map(v => solid.vertices[v]))
    .filter(([p, q]) => length(sub(p, q)) > WELD);
