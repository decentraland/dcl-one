import type { Entity, IEngine } from '@dcl/ecs';

import { getConfig } from '../../logic/config';
import type { SdkContextValue } from '../context';
import { isTop } from '../stage';
import type { Copy } from './copies';
import { findCopy, isInsideCopy } from './copies';

/** What the host names in `experimentalTools` once the creator turns blueprints on. */
const BLUEPRINTS_TOOL = 'dcl.blueprints';

export const areBlueprintsEnabled = (): boolean =>
  getConfig().experimentalTools.includes(BLUEPRINTS_TOOL);

/**
 * The scenes that have their blueprints open. In any other, such as one whose SDK is too old for
 * them, the parts of a copy are ordinary entities: nothing there could unlink the copy.
 */
const guarded = new WeakSet<IEngine>();

/** Keeps the parts of copies as they are. Returns what lets go of them. */
export function guardParts(engine: IEngine): () => void {
  guarded.add(engine);
  return () => guarded.delete(engine);
}

/**
 * Whether the entity can be deleted, moved or duplicated: the parts of a copy can't, and neither
 * can the top of an open blueprint.
 */
export const canRearrange = (engine: IEngine, entity: Entity): boolean =>
  !isTop(engine, entity) && (!guarded.has(engine) || !isInsideCopy(engine, entity));

/** Whether the entity can get children: nothing in a copy can. */
export const canHoldChildren = (engine: IEngine, entity: Entity): boolean =>
  !guarded.has(engine) || !findCopy(engine, entity);

/** The copy that is selected on its own and can be opened, or null. */
export function getSelectedCopy({
  engine,
  operations,
}: Pick<SdkContextValue, 'engine' | 'operations'>): Copy | null {
  if (!areBlueprintsEnabled()) return null;
  const selected = operations.getSelectedEntities();
  const copy = selected.length === 1 ? findCopy(engine, selected[0]) : null;
  return copy?.top === selected[0] ? copy : null;
}
