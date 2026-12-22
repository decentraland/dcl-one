import type { GroundProvider } from '../../logic/ground';
import type { Rise } from './shapes';
import type { Vec3 } from './solid';

type Ray = { origin: Vec3; dir: Vec3 };
export type Ground = Required<GroundProvider>;
/** A rectangle seen from above, in scene metres. */
export type Area = { min: [number, number]; max: [number, number] };

/** Metres between two looks at the ground, and the most of them along one side. */
const LOOK = 0.25;
const MOST_LOOKS = 64;
/** The finest grid line a block's level lands on. */
export const LEVEL = 0.25;
/** How far into the ground a block goes past the lowest spot found, for those between looks. */
const BURY = 0.1;

const point = ([x, y, z]: Vec3) => ({ x, y, z });
const floorTo = (n: number, step: number) => Math.floor((n + 0.005) / step) * step;
export const ceilTo = (n: number, step: number) => Math.ceil(n / step - 1e-6) * step;

/** The lowest and highest ground in an area. Bare parcels count as the scene's floor, holes not. */
function groundIn(ground: Ground | null, { min, max }: Area): { low: number; high: number } | null {
  if (!ground) return null;
  const looks = min.map((from, i) => {
    const size = max[i] - from;
    const n = Math.min(MOST_LOOKS, Math.max(1, Math.ceil(size / LOOK)));
    // Just inside, so the edge of a parcel doesn't read the next one.
    return Array.from({ length: n + 1 }, (_, k) => {
      const at = from + (size * k) / n;
      return k === 0 ? at + 1e-4 : k === n ? at - 1e-4 : at;
    });
  });
  let [low, high] = [Infinity, -Infinity];
  for (const x of looks[0]) {
    for (const z of looks[1]) {
      const height = ground.heightAt(x, z) ?? (ground.hasHole(x, z) ? null : 0);
      if (height === null) continue;
      low = Math.min(low, height);
      high = Math.max(high, height);
    }
  }
  return low <= high ? { low, high } : null;
}

/** The side of an area where a ramp or stairs that rise that way begin. */
function footOf({ min, max }: Area, rise: Rise): Area {
  const k = rise[0] === 'x' ? 0 : 1;
  const side = rise[1] === '+' ? min[k] : max[k];
  const inside = side + (rise[1] === '+' ? 1e-4 : -1e-4);
  const edge = { min: [...min], max: [...max] } as Area;
  edge.min[k] = edge.max[k] = inside;
  return edge;
}

/**
 * How a shape stands: its level, how far it goes on below, the height its top is raised from,
 * the lowest its top may be, and the lowest ground under it.
 */
export type Footing = { level: number; below: number; from: number; top: number; low: number };

/**
 * How a shape stands on the ground under it, so that no gap shows on a slope. Its level is the
 * grid line under the highest ground, or for stairs and ramps under the ground at their foot,
 * so a player can step on; its sides go on down past the lowest ground; and its top clears the
 * highest.
 */
export function footingOn(
  ground: Ground | null,
  area: Area,
  step: number,
  climbs: Rise | null,
): Footing {
  const all = groundIn(ground, area) ?? { low: 0, high: 0 };
  const foot = (climbs && groundIn(ground, footOf(area, climbs))) || all;
  const [level, from] = [foot.high, all.high].map(y => floorTo(y, Math.min(step, LEVEL)));
  const flat = all.high - all.low < 0.01;
  const deep = !flat && all.low < level + 0.02;
  return {
    level,
    from,
    below: deep ? ceilTo(level - all.low + BURY, LEVEL) : 0,
    low: all.low,
    top: Math.max(ceilTo(all.high + Math.min(step, 0.1) / 2, step), level + 0.1),
  };
}

/** The floors drawn in holes, as ground to stand on; what is around them counts as nothing. */
export const holeFloors = (ground: Ground | null): Ground | null =>
  ground && {
    ...ground,
    heightAt: ground.holeFloorAt,
    raycast: ground.raycastHole,
    hasHole: () => true,
  };

/** Where a ray meets the ground, with how far along the ray (in lengths of it) that is. */
export function meetGround(ground: Ground | null, ray: Ray): { at: Vec3; distance: number } | null {
  const hit = ground?.raycast({ origin: point(ray.origin), direction: point(ray.dir) });
  if (!hit) return null;
  const at: Vec3 = [hit.x, hit.y, hit.z];
  const size = Math.hypot(...ray.dir);
  return { at, distance: Math.hypot(...at.map((n, i) => n - ray.origin[i])) / size };
}
