import type { Entity } from '@dcl/ecs';

import { useEntitiesWith } from '../../hooks/sdk/useEntitiesWith';
import { useSdk } from '../../hooks/sdk/useSdk';
import { canRearrange, findCreateProblem } from '../../lib/sdk/blueprints';

/** The entities that are selected, or null when they can't become a blueprint. */
export function useCreateSelection(): readonly Entity[] | null {
  const sdk = useSdk();
  const selected = useEntitiesWith(({ Selection }) => Selection);
  if (!sdk || findCreateProblem(sdk.engine, selected)) return null;
  return selected.every(entity => canRearrange(sdk.engine, entity)) ? selected : null;
}
