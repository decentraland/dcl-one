import type { Entity, IEngine } from '@dcl/sdk/ecs';
import { getActionEvents } from '@dcl/asset-packs/dist/events';

// The actions of the other smart items of the scene. This is the one thing the Admin Tools take from
// @dcl/asset-packs: the package runs the smart items' actions, so only its own copy can start one.

export type Action = { name: string; type: string; jsonPayload: string };

type ActionsComponent = {
  getOrNull(entity: Entity): { readonly value: readonly Action[] } | null;
};

/** The actions of a smart item, from its `asset-packs::Actions` component. */
export function itemActions(engine: IEngine, entity: Entity): readonly Action[] {
  const Actions = engine.getComponentOrNull(
    'asset-packs::Actions',
  ) as unknown as ActionsComponent | null;
  return Actions?.getOrNull(entity)?.value ?? [];
}

/** Plays one of a smart item's actions in this player's scene. */
export function runAction(engine: IEngine, entity: Entity, name: string) {
  const action = itemActions(engine, entity).find(item => item.name === name);
  if (action) getActionEvents(entity).emit(action.name, JSON.parse(action.jsonPayload || '{}'));
}
