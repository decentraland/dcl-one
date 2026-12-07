/**
 * Pure helpers for the editor tool surface (tool.ts), kept free of engine imports so
 * the inspector's tests can run them.
 */

export type Vec3 = { x: number; y: number; z: number };
export type Quat = { x: number; y: number; z: number; w: number };

/** A thin box standing in for one line segment: a scene has no line primitive. */
export type SegmentBox = { position: Vec3; rotation: Quat; length: number };

/** The rotation that turns +Z (a box's length) toward a unit direction. */
export function rotationToward(d: Vec3): Quat {
  const yaw = Math.atan2(d.x, d.z);
  const pitch = -Math.asin(Math.max(-1, Math.min(1, d.y)));
  const sy = Math.sin(yaw / 2);
  const cy = Math.cos(yaw / 2);
  const sx = Math.sin(pitch / 2);
  const cx = Math.cos(pitch / 2);
  return { x: cy * sx, y: sy * cx, z: -sy * sx, w: cy * cx };
}

/** One box per segment of each polyline, moved by `offset` (scene-local → world). */
export function segmentBoxes(points: Vec3[], offset: Vec3): SegmentBox[] {
  const boxes: SegmentBox[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const length = Math.hypot(dx, dy, dz);
    if (length < 1e-6) continue;
    boxes.push({
      position: {
        x: (a.x + b.x) / 2 + offset.x,
        y: (a.y + b.y) / 2 + offset.y,
        z: (a.z + b.z) / 2 + offset.z,
      },
      rotation: rotationToward({ x: dx / length, y: dy / length, z: dz / length }),
      length,
    });
  }
  return boxes;
}

/** A ray rounded to a key, so float noise from a still camera sends nothing. */
export function rayKey(origin: Vec3, direction: Vec3): string {
  const r = (v: number) => Math.round(v * 1e4);
  return [origin.x, origin.y, origin.z, direction.x, direction.y, direction.z].map(r).join(',');
}
