import type { Entity, IEngine } from '@dcl/ecs';

import { getConfig } from '../../logic/config';
import { findCopy, isInsideCopy } from './copies';

/** What the host names in `experimentalTools` once the creator turns blueprints on. */
const BLUEPRINTS_TOOL = 'dcl.blueprints';

export const areBlueprintsEnabled = (): boolean =>
  getConfig().experimentalTools.includes(BLUEPRINTS_TOOL);

/** Whether the entity can be deleted, moved or duplicated: the parts of a copy can't. */
export const canRearrange = (engine: IEngine, entity: Entity): boolean =>
  !areBlueprintsEnabled() || !isInsideCopy(engine, entity);

/** Whether the entity can get children: nothing in a copy can. */
export const canHoldChildren = (engine: IEngine, entity: Entity): boolean =>
  !areBlueprintsEnabled() || !findCopy(engine, entity);
