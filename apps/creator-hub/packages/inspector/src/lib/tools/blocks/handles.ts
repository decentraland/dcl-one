import { closestOnAxis } from './place';
import type { Part } from './reshape';
import type { Solid, Vec3 } from './solid';
import { along, dot, length, normalize, solidEdges, sub } from './solid';

type Ray = { origin: Vec3; dir: Vec3 };

/** How far beside a corner or an edge a click still takes it, in radians as the eye sees it. */
const REACH = 0.02;

/** The point of a segment (or of a corner, twice the same) that a ray passes closest to. */
export function closestOnSegment(ray: Ray, a: Vec3, b: Vec3) {
  const size = length(sub(b, a));
  const axis = normalize(sub(b, a));
  const t = size > 0 ? (closestOnAxis(ray, a, axis) ?? 0) : 0;
  const point = along(a, axis, Math.max(0, Math.min(size, t)));
  const dir = normalize(ray.dir);
  const depth = dot(sub(point, ray.origin), dir);
  return { point, depth, off: length(sub(point, along(ray.origin, dir, depth))) };
}

/**
 * The corner or edge a ray points at, if any, with where on it. Those behind the surface the ray
 * hits first, `blocked` metres away, are out of reach.
 */
export function partAt(
  solid: Solid,
  kind: 'corner' | 'edge',
  place: (v: Vec3) => Vec3,
  ray: Ray,
  blocked: number,
): { part: Part; at: Vec3; angle: number } | null {
  const parts: Part[] =
    kind === 'corner'
      ? solid.vertices.map(v => [v])
      : solidEdges(solid).map(([a, b]) => [solid.vertices[a], solid.vertices[b]]);
  let best: { part: Part; at: Vec3; angle: number } | null = null;
  for (const part of parts) {
    const { point, depth, off } = closestOnSegment(ray, place(part[0]), place(part.at(-1)!));
    const angle = off / depth;
    if (depth <= 0 || angle > REACH || depth > blocked * (1 + REACH) + 0.02) continue;
    if (!best || angle < best.angle) best = { part, at: point, angle };
  }
  return best;
}

export const samePart = (a: Part, b: Part) => {
  const near = (p: Vec3, q: Vec3) => length(sub(p, q)) < 1e-4;
  if (a.length !== b.length) return false;
  return a.every((p, i) => near(p, b[i])) || a.every((p, i) => near(p, b[b.length - 1 - i]));
};

const AXES: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

/**
 * The scene axis a pointer has moved along since it was at `from`, and how far. Where two axes
 * look much the same on the screen it is the one that runs less towards the eye.
 */
export function movedAlong(ray: Ray, from: Vec3): { axis: Vec3; distance: number } | null {
  const dir = normalize(ray.dir);
  const beside = (point: Vec3) =>
    length(sub(point, along(ray.origin, dir, dot(sub(point, ray.origin), dir))));
  const moved = Math.max(beside(from), 1e-6);
  let best: { axis: Vec3; distance: number; score: number } | null = null;
  for (const axis of AXES) {
    const distance = closestOnAxis(ray, from, axis);
    const towards = Math.abs(dot(dir, axis));
    // An axis that runs nearly at the eye turns a small move into a long one.
    if (distance === null || towards > 0.97) continue;
    const score = beside(along(from, axis, distance)) / moved + 0.3 * towards;
    if (!best || score < best.score) best = { axis, distance, score };
  }
  return best;
}
