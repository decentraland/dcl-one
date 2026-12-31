import type { TransformType } from '@dcl/ecs';

import type { Vec3 } from './solid';
import { cross } from './solid';

/** Where an entity stands: its transform and those of its parents, nearest first. */
export type Placement = TransformType[];

export const vec = (v: { x: number; y: number; z: number }): Vec3 => [v.x, v.y, v.z];
export const point = ([x, y, z]: Vec3) => ({ x, y, z });

function rotate(v: Vec3, q: TransformType['rotation'], inverse = false): Vec3 {
  const u: Vec3 = inverse ? [-q.x, -q.y, -q.z] : [q.x, q.y, q.z];
  const t = cross(u, v).map(n => n * 2) as Vec3;
  const c = cross(u, t);
  return [v[0] + q.w * t[0] + c[0], v[1] + q.w * t[1] + c[1], v[2] + q.w * t[2] + c[2]];
}

/** A point (or with `direction`, a direction) from the entity's space to the scene's. */
export function toScene(placement: Placement, v: Vec3, direction = false): Vec3 {
  return placement.reduce((p, { position, rotation, scale }) => {
    const [s, o] = [vec(scale), direction ? [0, 0, 0] : vec(position)];
    return rotate(p.map((n, i) => n * s[i]) as Vec3, rotation).map((n, i) => n + o[i]) as Vec3;
  }, v);
}

/** The reverse of {@link toScene}. */
export function toLocal(placement: Placement, v: Vec3, direction = false): Vec3 {
  return placement.reduceRight((p, { position, rotation, scale }) => {
    const [s, o] = [vec(scale), direction ? [0, 0, 0] : vec(position)];
    const turned = rotate(p.map((n, i) => n - o[i]) as Vec3, rotation, true);
    return turned.map((n, i) => n / (s[i] || 1)) as Vec3;
  }, v);
}

/** How far along the line `origin + t * axis` a ray passes closest to it; `axis` is a unit. */
export function closestOnAxis(
  ray: { origin: Vec3; dir: Vec3 },
  origin: Vec3,
  axis: Vec3,
): number | null {
  const size = Math.hypot(...ray.dir);
  const d = ray.dir.map(n => n / size);
  const w = origin.map((n, i) => n - ray.origin[i]);
  const dn = d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2];
  const across = 1 - dn * dn;
  if (across < 1e-4) return null;
  const wd = w[0] * d[0] + w[1] * d[1] + w[2] * d[2];
  const wn = w[0] * axis[0] + w[1] * axis[1] + w[2] * axis[2];
  return (dn * wd - wn) / across;
}
