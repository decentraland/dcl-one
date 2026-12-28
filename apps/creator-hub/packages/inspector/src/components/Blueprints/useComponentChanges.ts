import type { Entity } from '@dcl/ecs';

import { useSdk } from '../../hooks/sdk/useSdk';
import { findCopy, getPart } from '../../lib/sdk/blueprints';
import type { Changes } from './changes';
import { useBlueprints } from './context';
import { useCopyRow, useOverview } from './useOverview';

/** What was changed in one component of an entity, when that belongs to a copy of a blueprint. */
export function useComponentChanges(
  entity: Entity | undefined,
  componentName: string | undefined,
): Changes | null {
  const sdk = useSdk();
  const blueprints = useBlueprints();
  const row = useCopyRow(entity);
  // Any other override makes this read them again.
  useOverview();
  if (!sdk || !blueprints || !row || entity === undefined) return null;
  const copy = findCopy(sdk.engine, entity);
  if (!copy || !blueprints.state.blueprints.has(copy.link.blueprint)) return null;
  const part = getPart(copy.link, entity);
  const overrides = copy.link.overrides.filter(
    item => item.part === part && item.component === componentName,
  );
  return overrides.length ? { top: copy.top, overrides } : null;
}
