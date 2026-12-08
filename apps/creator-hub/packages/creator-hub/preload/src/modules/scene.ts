import fs from 'node:fs/promises';
import path from 'node:path';
import type { Scene } from '@dcl/schemas';

import { writeFile } from '../services/fs';

export type Coords = {
  x: number;
  y: number;
};

function getScenePath(_path: string): string {
  return path.join(_path, 'scene.json');
}

export async function getScene(_path: string): Promise<Scene> {
  const scene = await fs.readFile(getScenePath(_path), 'utf8');
  return sanitizeScene(JSON.parse(scene));
}

const DEFAULT_PARCEL = '0,0';
const PARCEL_REGEX = /^\s*-?\d+\s*,\s*-?\d+\s*$/;

function isValidParcel(value: unknown): value is string {
  return typeof value === 'string' && PARCEL_REGEX.test(value);
}

// Mirrors the fallback in @dcl/inspector's getValidParcels (valid parcels, then valid base, then 0,0). A local copy: the
// inspector publishes only its dist, which the preload can't import.
function getValidParcels(
  rawParcels: unknown,
  rawBase?: unknown,
): { parcels: string[]; base: string } {
  const validParcels = Array.isArray(rawParcels) ? rawParcels.filter(isValidParcel) : [];
  const base = isValidParcel(rawBase) ? rawBase : (validParcels[0] ?? DEFAULT_PARCEL);
  const parcels = validParcels.length > 0 ? validParcels : [base];
  return { parcels, base };
}

export function sanitizeScene(scene: Scene): Scene {
  const { parcels, base } = getValidParcels(scene?.scene?.parcels, scene?.scene?.base);
  return { ...scene, scene: { ...scene?.scene, parcels, base } };
}

export async function writeScene({ path: _path, scene }: { path: string; scene: Scene }) {
  await writeFile(getScenePath(_path), JSON.stringify(scene, null, 2), { encoding: 'utf8' });
}

export function pathToPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

export async function updateSceneThumbnail(path: string, thumbnailPath: string): Promise<void> {
  const scene = await getScene(path);
  await writeScene({
    path,
    scene: {
      ...scene,
      display: {
        ...scene.display,
        navmapThumbnail: pathToPosix(thumbnailPath),
      },
    },
  });
}

export function parseCoords(coords: string): Coords {
  const [x, y] = coords.split(',');
  return { x: parseInt(x, 10), y: parseInt(y, 10) };
}

export function getRowsAndCols(parcels: Coords[]): {
  rows: number;
  cols: number;
} {
  if (!parcels.length) return { rows: 0, cols: 0 };

  const xs = parcels.map(({ x }) => x);
  const ys = parcels.map(({ y }) => y);

  return {
    rows: Math.max(...xs) - Math.min(...xs) + 1,
    cols: Math.max(...ys) - Math.min(...ys) + 1,
  };
}
