import { Quaternion, Vector3 } from '@dcl/ecs-math';
import type { BusCamera } from '@dcl/inspector-bevy-protocol';

import type { Hull, Point } from './gltf-hulls';

/** A rectangle of the viewport, each side from 0 (left, top) to 1 (right, bottom). */
export interface ScreenArea {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

type ScreenPoint = { x: number; y: number };

// The engine camera's near plane, in metres.
const NEAR = 0.1;

/**
 * The points in front of the near plane, plus where the segments between a point in front
 * and one behind cross it. Joining every pair, not only the hull's edges, adds points that
 * are inside the clipped hull, so the hull of the result is the same.
 */
function clipToNearPlane(points: Point[]): Point[] {
  const front = points.filter(p => p.z >= NEAR);
  if (front.length === points.length) return points;
  const behind = points.filter(p => p.z < NEAR);
  const crossings = front.flatMap(a =>
    behind.map(b => {
      const t = (a.z - NEAR) / (a.z - b.z);
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: NEAR };
    }),
  );
  return [...front, ...crossings];
}

/** The corners of the convex hull of `points`, in order (Andrew's monotone chain). */
function convexHull(points: ScreenPoint[]): ScreenPoint[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const chain = (ordered: ScreenPoint[]) => {
    const out: ScreenPoint[] = [];
    for (const p of ordered) {
      while (out.length >= 2) {
        const [a, b] = out.slice(-2);
        if ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return sorted.length < 3 ? sorted : [...chain(sorted), ...chain(sorted.reverse())];
}

function overlaps(polygon: ScreenPoint[], area: ScreenArea): boolean {
  const corners = [
    { x: area.left, y: area.top },
    { x: area.right, y: area.top },
    { x: area.right, y: area.bottom },
    { x: area.left, y: area.bottom },
  ];
  const axes = [
    { x: 1, y: 0 },
    { x: 0, y: 1 },
    ...polygon.map((a, i) => {
      const b = polygon[(i + 1) % polygon.length];
      return { x: a.y - b.y, y: b.x - a.x };
    }),
  ];
  // Two convex shapes are apart exactly when some edge direction separates them.
  return axes.every(axis => {
    const range = (points: ScreenPoint[]) => {
      const along = points.map(p => p.x * axis.x + p.y * axis.y);
      return [Math.min(...along), Math.max(...along)];
    };
    const [minA, maxA] = range(polygon);
    const [minB, maxB] = range(corners);
    return maxA >= minB && maxB >= minA;
  });
}

/**
 * Whether any part of a scene-local hull, seen through `camera`, is inside `area`.
 * `aspect` is the viewport's width over its height.
 */
export function isHullInArea(
  hull: Hull,
  camera: BusCamera,
  aspect: number,
  area: ScreenArea,
): boolean {
  const { x, y, z, w } = camera.rotation;
  const toCamera = Quaternion.create(-x, -y, -z, w);
  const seen = clipToNearPlane(
    hull.map(p => Vector3.rotate(Vector3.subtract(p, camera.position), toCamera)),
  );
  if (seen.length === 0) return false;
  const tan = Math.tan(camera.fovY / 2);
  const projected = seen.map(p => ({
    x: (p.x / (p.z * tan * aspect) + 1) / 2,
    y: (1 - p.y / (p.z * tan)) / 2,
  }));
  return overlaps(convexHull(projected), area);
}
