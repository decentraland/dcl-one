import type { Coords } from '../types';
import { t } from '../../i18n';
import { sceneHeightLimit } from '../terrain/field';
import type { Solid, Vec3 } from './solid';
import { triangulate } from './solid';

export type SceneLayout = { base: Coords; parcels: Coords[] };

const PARCEL = 16;
const NEAR = 1e-3;

/** What a scene of `n` parcels may hold, by the creator docs' limits. */
export const sceneBudget = (n: number) => ({
  triangles: 10_000 * n,
  entities: 200 * n,
  bodies: 300 * n,
  materials: Math.floor(20 * Math.log2(n + 1)),
  textures: Math.floor(10 * Math.log2(n + 1)),
  files: 200 * n,
});
export type Budget = ReturnType<typeof sceneBudget>;

type P2 = [number, number];

/** The part of a polygon on one side of a line of the parcel grid. */
function clip(points: P2[], axis: 0 | 1, limit: number, above: boolean): P2[] {
  const inside = (p: P2) => (above ? p[axis] >= limit : p[axis] <= limit);
  return points.flatMap((p, i) => {
    const q = points[(i + 1) % points.length];
    const out: P2[] = inside(p) ? [p] : [];
    if (inside(p) !== inside(q)) {
      const t = (limit - p[axis]) / (q[axis] - p[axis]);
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
    }
    return out;
  });
}

const area = (points: P2[]) =>
  Math.abs(
    points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length];
      return sum + p[0] * q[1] - q[0] * p[1];
    }, 0) / 2,
  );

const OUTSIDE = t('That is outside the scene’s parcels.');

/** Whether a spot is on one of the scene's parcels, their borders included. */
const onParcels = (layout: SceneLayout, x: number, z: number) =>
  layout.parcels.some(p => {
    const [dx, dz] = [x - (p.x - layout.base.x) * PARCEL, z - (p.y - layout.base.y) * PARCEL];
    return Math.min(dx, dz) >= -NEAR && Math.max(dx, dz) <= PARCEL + NEAR;
  });

/** Why a shape can't start at a spot, or null when it can. */
export const outsideParcels = (layout: SceneLayout, [x, , z]: Vec3) =>
  onParcels(layout, x, z) ? null : OUTSIDE;

/** Why shapes placed in the scene don't fit it, in words for the creator, or null when they do. */
export function outsideScene(
  layout: SceneLayout,
  solids: Solid[],
  place: (v: Vec3) => Vec3,
): string | null {
  const owned = new Set(layout.parcels.map(p => `${p.x - layout.base.x},${p.y - layout.base.y}`));
  const limit = sceneHeightLimit(layout.parcels.length);
  for (const { vertices, faces } of solids) {
    const placed = vertices.map(place);
    if (placed.some(v => v[1] > limit + NEAR)) {
      return t('That is above the scene’s height limit of {limit} m.', { limit: limit.toFixed(1) });
    }
    for (const face of faces) {
      const triangles = triangulate(vertices, face);
      for (let t = 0; t < triangles.length; t += 3) {
        const points = triangles.slice(t, t + 3).map((v): P2 => [placed[v][0], placed[v][2]]);
        // A wall seen from above is a line; the floor or roof it meets covers the same ground.
        if (area(points) < NEAR) continue;
        const [x0, x1] = [Math.min, Math.max].map(of => of(...points.map(p => p[0])));
        const [z0, z1] = [Math.min, Math.max].map(of => of(...points.map(p => p[1])));
        for (let x = Math.floor(x0 / PARCEL); x * PARCEL < x1; x++) {
          for (let z = Math.floor(z0 / PARCEL); z * PARCEL < z1; z++) {
            if (owned.has(`${x},${z}`)) continue;
            let part = clip(points, 0, x * PARCEL, true);
            part = clip(part, 0, (x + 1) * PARCEL, false);
            part = clip(part, 1, z * PARCEL, true);
            part = clip(part, 1, (z + 1) * PARCEL, false);
            if (area(part) > NEAR) return OUTSIDE;
          }
        }
      }
    }
  }
  return null;
}
