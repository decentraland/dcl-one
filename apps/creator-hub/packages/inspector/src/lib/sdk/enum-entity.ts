import type { Entity, IEngine, NetworkEntity as NetworkEntityEngine } from '@dcl/ecs';

import { CoreComponents } from './components/types';

export const INSPECTOR_ENUM_ENTITY_ID_START: Entity = 8001 as Entity;
export function createEnumEntityId(engine: IEngine) {
  const NetworkEntity = engine.getComponent(
    CoreComponents.NETWORK_ENTITY,
  ) as typeof NetworkEntityEngine;

  function getNextEnumEntityId(): Entity {
    let value: Entity = INSPECTOR_ENUM_ENTITY_ID_START;
    for (const [, component] of engine.getEntitiesWith(NetworkEntity)) {
      value = Math.max(value, Number(component.entityId)) as Entity;
    }
    return (value + 1) as Entity;
  }

  return {
    getNextEnumEntityId,
  };
}

/** Gives an entity the number that all players know it by, which Multiplayer needs. */
export function addNetworkEntity(engine: IEngine, entity: Entity) {
  const NetworkEntity = engine.getComponent(
    CoreComponents.NETWORK_ENTITY,
  ) as typeof NetworkEntityEngine;
  if (NetworkEntity.has(entity)) return;
  NetworkEntity.create(entity, {
    entityId: createEnumEntityId(engine).getNextEnumEntityId(),
    networkId: 0,
  });
}

export type EnumEntity = ReturnType<typeof createEnumEntityId>;
