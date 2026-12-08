import type { Project } from '/shared/types/projects';
import type { Coordinate } from './types';

export function parseCoords(coords: string) {
  return coords.split(',').map(coord => parseInt(coord, 10)) as [number, number];
}

export function calculateParcels(project: Project, point: Coordinate): Coordinate[] {
  const [baseX, baseY] = parseCoords(project.scene.base);
  return project.scene.parcels.map(parcel => {
    const [x, y] = parseCoords(parcel);
    return { x: x - baseX + point.x, y: y - baseY + point.y };
  });
}

type SceneShape = { base: string; parcels: string[] };

const sameSet = (a: string[], b: string[]) => {
  const setA = new Set(a);
  const setB = new Set(b);
  return setA.size === setB.size && [...setA].every(parcel => setB.has(parcel));
};

/**
 * Genesis City: mirrors the places service (`processContentEntityScene` / `findSamePlace`). A scene
 * keeps its Place unless the deployment changes both its base parcel and its set of parcels.
 */
export function breaksLandPlaceContinuity(existing: SceneShape[], next: SceneShape): boolean {
  return existing.some(scene => scene.base !== next.base && !sameSet(scene.parcels, next.parcels));
}

export function countOverlappedWorldScenes(
  worldScenes: { parcels?: string[] }[],
  parcels: string[],
): number {
  const next = new Set(parcels);
  return worldScenes.filter(scene => (scene.parcels ?? []).some(parcel => next.has(parcel))).length;
}

/**
 * Why a world deployment disables existing listings: `merge` overlaps two or more scenes, and
 * `replace-world` undeploys the world first (`needsUndeploy`). Mirrors `resolveWorldDeployment`
 * in the places service.
 */
export type WorldPlaceContinuityBreak = 'merge' | 'replace-world';

export function getWorldPlaceContinuityBreak(
  worldScenes: { parcels?: string[] }[],
  parcels: string[],
  isMultiScene: boolean,
): WorldPlaceContinuityBreak | null {
  if (worldScenes.length === 0) return null;
  const overlap = countOverlappedWorldScenes(worldScenes, parcels);
  if (overlap >= 2) return 'merge';
  if (!isMultiScene && overlap < worldScenes.length) return 'replace-world';
  return null;
}
