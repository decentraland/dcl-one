import type { Entity, IEngine } from '@dcl/ecs'
import { EntityUtils, RESERVED_STATIC_ENTITIES } from '@dcl/ecs'

type NetworkName = { networkId: number; entityId: Entity }

const VERSIONS = 0x8000

/**
 * What peers call a part of a loaded level. Every player makes the parts from the level's file, so
 * the name comes from the part's number there. It takes an entity number that the engine keeps for
 * itself, which no entity that a player shares has.
 */
export function toPartName(part: number): Entity {
  return EntityUtils.toEntityId(1 + Math.floor(part / VERSIONS), part % VERSIONS)
}

/** The part that `toPartName` made the name of, if it did. */
export function fromPartName({ networkId, entityId }: NetworkName): number | undefined {
  const [number, version] = EntityUtils.fromEntityId(entityId)
  // Ids that scenes choose themselves are under the network id 0, and can be any number.
  if (networkId === 0 || number === 0 || number >= RESERVED_STATIC_ENTITIES) return undefined
  return (number - 1) * VERSIONS + version
}

const builtParts = new WeakMap<object, Map<Entity, ReadonlySet<number>>>()

/**
 * The parts this player has made, with the components that each got from the level's file. Peers
 * make the same ones, so those first values are not sent to them.
 */
export function getBuiltParts(engine: Pick<IEngine, 'getEntitiesWith'>): Map<Entity, ReadonlySet<number>> {
  let parts = builtParts.get(engine)
  if (!parts) builtParts.set(engine, (parts = new Map()))
  return parts
}
