import type { Entity, IEngine } from '@dcl/ecs';
import {
  Animator,
  AudioSource,
  AudioStream,
  Transform,
  Tween,
  VideoPlayer,
  VisibilityComponent,
} from '@dcl/ecs';

import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { addSyncComponentsToEntities } from './entitySyncUtils';

/** What an action of a smart item can change, so all players have to get it. */
const SYNCED_COMPONENTS: number[] = [
  AudioSource,
  AudioStream,
  Animator,
  Transform,
  Tween,
  VideoPlayer,
  VisibilityComponent,
].map(component => component.componentId);

/** Whether an edit of this component can change what Admin Tools has to sync of an item. */
export const isSyncedByAdmin = ({
  componentId,
  componentName,
}: {
  componentId: number;
  componentName: string;
}) => componentName === EditorComponentNames.Actions || SYNCED_COMPONENTS.includes(componentId);

/**
 * Gives the smart items that Admin Tools controls the multiplayer settings they need, so that all
 * players see what an admin does. Pass `item` for just that one. Call this with the edits that
 * can call for a setting, so it is in the same dispatch and the same undo step. The panel must not
 * do it when Admin Tools is selected: those settings restart a running scene.
 */
export function syncAdminItems(engine: IEngine, item?: Entity): void {
  const AdminTools = engine.getComponentOrNull(EditorComponentNames.AdminTools) as
    | EditorComponents['AdminTools']
    | null;
  if (!AdminTools) return;
  const picked = new Set<Entity>();
  for (const [, { smartItemsControl }] of engine.getEntitiesWith(AdminTools)) {
    if (!smartItemsControl.isEnabled) continue;
    for (const { entity } of smartItemsControl.smartItems ?? []) picked.add(entity as Entity);
  }
  const items = item === undefined ? [...picked] : [item].filter(entity => picked.has(entity));
  addSyncComponentsToEntities(engine, items, SYNCED_COMPONENTS);
}
