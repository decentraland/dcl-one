/**
 * Maps a spawn marker entity id (drawn by spawn-areas.ts) to its spawn point and target.
 * Lives apart from spawn-areas.ts so the gizmo's pick handler can use it without an import cycle.
 */

export type SpawnMarkerTarget = { index: number; target: 'position' | 'cameraTarget' };

const markerToSpawn = new Map<number, SpawnMarkerTarget>();

export function registerSpawnMarker(entityId: number, target: SpawnMarkerTarget): void {
  markerToSpawn.set(entityId, target);
}

export function unregisterSpawnMarker(entityId: number): void {
  markerToSpawn.delete(entityId);
}

export function getSpawnMarkerTarget(entityId: number): SpawnMarkerTarget | null {
  return markerToSpawn.get(entityId) ?? null;
}
