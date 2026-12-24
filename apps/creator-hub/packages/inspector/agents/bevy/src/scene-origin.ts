/**
 * Where the inspected scene's local origin sits in the engine world.
 *
 * The engine places a scene's root at its BASE parcel (`scene.json` `scene.base`):
 * entity Transforms and `spawnPoints[].position` / `cameraTarget` are all relative
 * to that parcel's south-west corner. Every position on the editor bus is in that
 * same scene-local frame, so the agent adds `base × 16 m` to reach engine-world.
 *
 * The engine's `liveSceneInfo` lists a scene's parcels but not its base, so the
 * inspector sends the base (`set-scene-base`). Until it arrives, the parcels'
 * south-west corner stands in, which is right for every scene whose base is that
 * corner.
 *
 * Pure and SDK-free so the inspector's unit tests can import it
 * (`src/lib/renderer/bevy/agent-scene-origin.spec.ts`); this project has no test
 * runner of its own.
 */

export interface ParcelCoords {
  x: number;
  y: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Metres per parcel side. */
export const PARCEL_SIZE = 16;

/** The parcel whose south-west corner is scene-local (0, 0, 0), or null when
 * neither the base nor any parcel is known yet. */
export function resolveSceneOriginParcel(
  parcels: readonly ParcelCoords[],
  base: ParcelCoords | null,
): ParcelCoords | null {
  if (base) return { x: base.x, y: base.y };
  if (parcels.length === 0) return null;
  return {
    x: Math.min(...parcels.map(p => p.x)),
    y: Math.min(...parcels.map(p => p.y)),
  };
}

/**
 * The engine-world offset of the scene-local origin parcel: world = local + offset. An open
 * blueprint is drawn `depth` below the scene.
 */
export function sceneOffsetOf(origin: ParcelCoords, depth = 0): Vec3 {
  return { x: origin.x * PARCEL_SIZE, y: 0 - depth, z: origin.y * PARCEL_SIZE };
}

/**
 * The offset to apply for the known parcels and base, and whether it moves the
 * current one (only then do the markers placed with it need a redraw). Null while
 * neither the base nor any parcel is known, so the current offset stays.
 */
export function nextSceneOffset(
  parcels: readonly ParcelCoords[],
  base: ParcelCoords | null,
  current: Vec3,
  depth = 0,
): { offset: Vec3; changed: boolean } | null {
  const origin = resolveSceneOriginParcel(parcels, base);
  if (!origin) return null;
  const offset = sceneOffsetOf(origin, depth);
  const changed = offset.x !== current.x || offset.y !== current.y || offset.z !== current.z;
  return { offset, changed };
}

/**
 * Move a selection held in engine-world coordinates from one scene offset to
 * the next, so it stays on the same scene-local positions. The gizmo needs this
 * because the inspector sends the base after the selection when the agent boots.
 * Returns the selection unchanged when the offset does not move.
 */
export function shiftSelectionToOffset<T extends { pos: Vec3 }>(
  selection: { entities: readonly T[]; pos: Vec3 | null },
  previous: Vec3,
  next: Vec3,
): { entities: T[]; pos: Vec3 | null } {
  const dx = next.x - previous.x;
  const dy = next.y - previous.y;
  const dz = next.z - previous.z;
  if (dx === 0 && dy === 0 && dz === 0) {
    return { entities: [...selection.entities], pos: selection.pos };
  }
  const shift = (p: Vec3): Vec3 => ({ x: p.x + dx, y: p.y + dy, z: p.z + dz });
  return {
    entities: selection.entities.map(e => ({ ...e, pos: shift(e.pos) })),
    pos: selection.pos === null ? null : shift(selection.pos),
  };
}
