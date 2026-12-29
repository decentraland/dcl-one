import type { WaterBody } from '../codec';
import type { TerrainField } from '../field';
import { floodRegion, keepWet } from '../water';
import type { Shared } from './shared';

/**
 * Where bodies' points went this session, by body and the point it left. The settings hold
 * the points too, but work waiting in the queue may write back settings it copied earlier,
 * so every save follows these moves again.
 */
export type WaterMoves = Map<string, { x: number; z: number }>;

type Spot = Pick<WaterBody, 'id' | 'x' | 'z'>;

const keyOf = ({ id, x, z }: Spot) => `${id}@${x},${z}`;

export function followMoves<Body extends Spot>(moves: WaterMoves, body: Body): Body {
  let at = body;
  // Moves joined from an earlier save may lead back to a point already passed.
  const passed = new Set<string>();
  for (let key = keyOf(at); !passed.has(key); key = keyOf(at)) {
    passed.add(key);
    const next = moves.get(key);
    if (!next) break;
    at = { ...at, ...next };
  }
  return at;
}

/** A new body may take the name and the point of one that is gone: it has no moves yet. */
export function forgetMoves(moves: WaterMoves, id: string): void {
  for (const key of [...moves.keys()]) if (key.startsWith(`${id}@`)) moves.delete(key);
}

function setWater(shared: Shared, water: WaterBody[]): WaterBody[] {
  const before = shared.settings.water;
  // Caches are kept per list of bodies: an unchanged one stays the same object.
  if (water.some((body, i) => body !== before[i])) {
    shared.settings = { ...shared.settings, water };
  }
  return shared.settings.water;
}

/** The bodies with every move followed, put in the settings. */
export const followWater = (shared: Shared): WaterBody[] =>
  setWater(
    shared,
    shared.settings.water.map(body => followMoves(shared.waterMoves, body)),
  );

/**
 * Move the points that `field` leaves dry to ground their bodies covered on `before`, both
 * as the bake reads them. `was` has the bodies as they lay on `before`, when their levels
 * changed since.
 */
export function moveDryPoints(
  shared: Shared,
  field: TerrainField,
  before: TerrainField,
  was?: readonly WaterBody[],
): void {
  const water = followWater(shared).map(body => {
    const lay = was?.find(w => w.id === body.id) ?? body;
    const moved = keepWet(field, body, before, () => floodRegion(before, lay));
    if (moved !== body) {
      // Its new point is where it stays now, whatever it left there before.
      shared.waterMoves.delete(keyOf(moved));
      shared.waterMoves.set(keyOf(body), { x: moved.x, z: moved.z });
    }
    return moved;
  });
  setWater(shared, water);
}
