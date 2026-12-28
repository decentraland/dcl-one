import { snapPositionValue } from '../babylon/decentraland/snap-manager';
import type { IRenderer } from '../renderer/types';
import { groundHeightAt, raycastGround } from './ground';

type Point = { x: number; y: number; z: number };

const fixedNumber = (value: number) => Math.round(value * 1e2) / 1e2;

/**
 * The ground under a point of the viewport, snapped, or under the pointer without one. `ndc` is that
 * point in normalized device coords: x and y from -1 to 1, y up.
 */
export async function findDropPosition(
  renderer: Pick<IRenderer, 'getPointerRay' | 'getPointerWorldPoint'>,
  ndc?: { x: number; y: number },
): Promise<Point> {
  const ray = (await renderer.getPointerRay?.(ndc)) ?? null;
  const hit = ray ? raycastGround(ray) : null;
  const point = hit ?? (await renderer.getPointerWorldPoint(ndc)) ?? { x: 0, y: 0, z: 0 };
  // Plain {x,y,z} throughout — no Babylon Vector3, so this works for any renderer.
  const snapped = snapPositionValue({ x: fixedNumber(point.x), y: 0, z: fixedNumber(point.z) });
  // Snapping moves the item off the hit, so it stands on the ground where it lands.
  const ground = groundHeightAt(snapped.x, snapped.z);
  return { ...snapped, y: ground === null ? 0 : fixedNumber(ground) };
}
