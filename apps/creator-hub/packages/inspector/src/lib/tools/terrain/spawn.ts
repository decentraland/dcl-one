/**
 * Spawn points the terrain buries. A client places an arriving player at a spawn point's
 * height; one under the ground puts them under its collider, where they stay. A terrain
 * save lifts such a spawn point onto the ground in the same undo step.
 */

type Coord = { $case: 'single'; value: number } | { $case: 'range'; value: number[] };

export type SpawnPointValue = {
  position?: { x?: Coord; y?: Coord; z?: Coord };
  [key: string]: unknown;
};

/** How far above the ground a lifted spawn point's lowest height sits, in metres. */
export const SPAWN_CLEARANCE = 0.1;
/** Samples a side across a spawn area when looking for its highest ground. */
const AREA_SAMPLES = 5;

const values = (coord: Coord | undefined): number[] => {
  if (!coord) return [0];
  if (coord.$case === 'single') return [coord.value];
  return coord.value.length > 0 ? coord.value : [0];
};

const shifted = (coord: Coord | undefined, by: number): Coord => {
  const round = (v: number) => Math.round((v + by) * 100) / 100;
  if (coord?.$case === 'range') return { $case: 'range', value: coord.value.map(round) };
  return { $case: 'single', value: round(coord?.value ?? 0) };
};

/** The highest ground over a spawn area, or null when any of it is a hole or off the terrain. */
function groundUnder(
  point: SpawnPointValue,
  heightAt: (x: number, z: number) => number | null,
): number | null {
  const xs = values(point.position?.x);
  const zs = values(point.position?.z);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const [z0, z1] = [Math.min(...zs), Math.max(...zs)];
  let highest = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < AREA_SAMPLES; i++) {
    for (let j = 0; j < AREA_SAMPLES; j++) {
      const t = (k: number) => k / (AREA_SAMPLES - 1);
      const h = heightAt(x0 + (x1 - x0) * t(i), z0 + (z1 - z0) * t(j));
      // A spawn point over a hole may stand in a cave below it: leave it to the creator.
      if (h === null) return null;
      highest = Math.max(highest, h);
    }
  }
  return highest;
}

/**
 * The spawn points with every buried one raised onto the ground, keeping its range's span,
 * or null when none is buried. `heightAt` gives the ground's visible height at a scene
 * position, null over a hole or off the terrain. A spawn point is never lowered.
 */
export function liftBuriedSpawnPoints<T extends SpawnPointValue>(
  points: T[],
  heightAt: (x: number, z: number) => number | null,
): T[] | null {
  let changed = false;
  const next = points.map(point => {
    const ground = groundUnder(point, heightAt);
    if (ground === null) return point;
    const lowest = Math.min(...values(point.position?.y));
    if (lowest >= ground) return point;
    changed = true;
    return {
      ...point,
      position: {
        ...point.position,
        y: shifted(point.position?.y, ground + SPAWN_CLEARANCE - lowest),
      },
    };
  });
  return changed ? next : null;
}
