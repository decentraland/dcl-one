import type { TerrainField } from './field';
import { CELL_SIZE } from './field';

export type Ray = {
  origin: { x: number; y: number; z: number };
  direction: { x: number; y: number; z: number };
};

const MAX_DISTANCE = 2000;
const BISECTIONS = 12;

/**
 * Where a ray first meets the terrain's surface, or null. The brush aims with this rather
 * than with an engine raycast, because the terrain under a stroke changes every frame and
 * has no collider in the viewport until the stroke is baked. Only points over the scene's
 * own parcels count.
 */
export function raycastTerrain(
  field: TerrainField,
  ray: Ray,
): { x: number; y: number; z: number } | null {
  const { origin, direction } = ray;
  const length = Math.hypot(direction.x, direction.y, direction.z);
  if (length === 0) return null;
  const dir = { x: direction.x / length, y: direction.y / length, z: direction.z / length };

  // Clip the ray to the grid's box (x, z) and the height range (y), then march it.
  const box = {
    min: { x: field.xOf(0), y: -0.01, z: field.zOf(0) },
    max: {
      x: field.xOf(field.columns - 1),
      y: field.maxHeight + 0.01,
      z: field.zOf(field.rows - 1),
    },
  };
  let tEnter = 0;
  let tExit = MAX_DISTANCE;
  for (const axis of ['x', 'y', 'z'] as const) {
    if (Math.abs(dir[axis]) < 1e-9) {
      if (origin[axis] < box.min[axis] || origin[axis] > box.max[axis]) return null;
      continue;
    }
    const t1 = (box.min[axis] - origin[axis]) / dir[axis];
    const t2 = (box.max[axis] - origin[axis]) / dir[axis];
    tEnter = Math.max(tEnter, Math.min(t1, t2));
    tExit = Math.min(tExit, Math.max(t1, t2));
  }
  if (tEnter > tExit) return null;

  const at = (t: number) => ({
    x: origin.x + dir.x * t,
    y: origin.y + dir.y * t,
    z: origin.z + dir.z * t,
  });
  const above = (t: number) => {
    const p = at(t);
    return p.y - field.sample(p.x, p.z);
  };

  const step = CELL_SIZE / 2;
  let previous = tEnter;
  if (above(previous) < 0) return null; // the ray starts under the surface
  for (let t = tEnter + step; t <= tExit + step; t += step) {
    const current = Math.min(t, tExit);
    const currentAbove = above(current);
    if (currentAbove <= 0) {
      let lo = previous;
      let hi = current;
      for (let i = 0; i < BISECTIONS; i++) {
        const mid = (lo + hi) / 2;
        if (above(mid) > 0) lo = mid;
        else hi = mid;
      }
      const hit = at(hi);
      return field.containsPoint(hit.x, hit.z) ? { ...hit, y: field.sample(hit.x, hit.z) } : null;
    }
    previous = current;
    if (current === tExit) break;
  }
  return null;
}
