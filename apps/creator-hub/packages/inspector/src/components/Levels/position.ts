import type { Vector3Type } from '@dcl/ecs';

import { findDropPosition } from '../../lib/logic/drop-position';
import type { SdkContextValue } from '../../lib/sdk/context';

const MIDDLE = { x: 0, y: 0 };
/** How far apart copies are that are placed one after another without moving the camera. */
const PLACE_STEP = 2;
const MAX_STEPS = 50;

/** A free spot at `position`, or beside it. */
function findFreePosition(sdk: SdkContextValue, position: { x: number; y: number; z: number }) {
  const { Transform } = sdk.components;
  const taken = [...sdk.engine.getEntitiesWith(Transform)]
    .filter(([, { parent }]) => !parent)
    .map(([, transform]) => transform.position);
  const isTaken = (x: number) =>
    taken.some(other => Math.hypot(other.x - x, other.z - position.z) < PLACE_STEP / 2);
  let { x } = position;
  for (let step = 0; step < MAX_STEPS && isTaken(x); step++) x += PLACE_STEP;
  return { ...position, x };
}

/** Where a copy goes: at `position`, or without one in the middle of what is on screen. */
export const getPlacePosition = async (
  sdk: SdkContextValue,
  position?: Vector3Type,
): Promise<Vector3Type> =>
  position ?? findFreePosition(sdk, await findDropPosition(sdk.renderer, MIDDLE));
