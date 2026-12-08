import type { SpawnArea } from '@dcl/inspector-bevy-protocol';

/**
 * Plans which spawn markers to draw for a `set-spawn-areas`, without the SDK so the
 * unit tests can import it (`src/lib/renderer/bevy/agent-spawn-marker-plan.spec.ts`).
 * Each spawn point has an avatar part and a camera-target part, keyed by its scene
 * metadata index and rebuilt only when its key changes.
 */

interface Offset {
  x: number;
  y: number;
  z: number;
}

export interface SpawnMarkerParts {
  avatars: Map<number, string>;
  targets: Map<number, string>;
}

/** Parts to draw: none while hidden. The keys include the scene offset, so a new offset rebuilds them. */
export function spawnMarkerParts(
  areas: SpawnArea[],
  shown: boolean,
  offset: Offset,
): SpawnMarkerParts {
  const avatars = new Map<number, string>();
  const targets = new Map<number, string>();
  if (!shown) return { avatars, targets };
  const at = [offset.x, offset.y, offset.z];
  for (const area of areas) {
    const { cameraTarget, ...avatar } = area;
    avatars.set(area.index, JSON.stringify([avatar, at]));
    if (cameraTarget) targets.set(area.index, JSON.stringify([cameraTarget, at]));
  }
  return { avatars, targets };
}

/** Drawn parts to remove and wanted parts to build; a changed part is in both. */
export function diffParts(
  drawn: ReadonlyMap<number, string>,
  wanted: ReadonlyMap<number, string>,
): { remove: number[]; add: number[] } {
  const remove = [...drawn].filter(([index, key]) => wanted.get(index) !== key).map(([i]) => i);
  const add = [...wanted].filter(([index, key]) => drawn.get(index) !== key).map(([i]) => i);
  return { remove, add };
}

/** The spawn point Stop teleports to: the flagged default, else the first. */
export function defaultSpawnArea(areas: SpawnArea[]): SpawnArea | undefined {
  return areas.find(a => a.isDefault) ?? areas[0];
}
