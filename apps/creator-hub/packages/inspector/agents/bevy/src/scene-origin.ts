/**
 * Where the inspected scene's local origin sits in the engine world. The engine places
 * the scene root at its base parcel (`scene.json` `scene.base`), and every bus position
 * is scene-local to it, so the agent adds `base × 16 m`. Until the inspector sends the
 * base (`set-scene-base`), the parcels' south-west corner stands in.
 *
 * Pure and SDK-free so the inspector's unit tests can import it
 * (`src/lib/renderer/bevy/agent-scene-origin.spec.ts`).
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

export const PARCEL_SIZE = 16;

/** The parcel at scene-local (0, 0, 0), or null when no base or parcel is known. */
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

export function sceneOffsetOf(origin: ParcelCoords): Vec3 {
  return { x: origin.x * PARCEL_SIZE, y: 0, z: origin.y * PARCEL_SIZE };
}

/**
 * The offset for the known parcels and base, and whether it moved (only then do the
 * markers placed with it need a redraw). Null while nothing is known.
 */
export function nextSceneOffset(
  parcels: readonly ParcelCoords[],
  base: ParcelCoords | null,
  current: Vec3,
): { offset: Vec3; changed: boolean } | null {
  const origin = resolveSceneOriginParcel(parcels, base);
  if (!origin) return null;
  const offset = sceneOffsetOf(origin);
  return { offset, changed: offset.x !== current.x || offset.z !== current.z };
}

/**
 * Move a selection from one scene offset to the next, keeping its scene-local positions.
 * Needed because the inspector sends the base after the selection on boot.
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
