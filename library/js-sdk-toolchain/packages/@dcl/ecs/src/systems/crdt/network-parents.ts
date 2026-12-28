import type { LastWriteWinElementSetComponentDefinition } from '../../engine/component'
import type { Entity } from '../../engine/entity'
import { EntityState } from '../../engine/entity'
import type { PreEngine } from '../../engine/types'
import type { INetowrkEntityType, INetowrkParentType } from '../../components/types'

/** Entities by the name peers have for one, and the name each is kept under. */
type ByName = { entities: Map<string, Set<Entity>>; names: Map<Entity, string> }

function nameOf(network: INetowrkEntityType | INetowrkParentType | null): string | undefined {
  return network ? `${network.networkId}:${network.entityId}` : undefined
}

/** Keeps the entity under `name`, or nowhere. Answers with the name it was under. */
function keep({ entities, names }: ByName, entity: Entity, name: string | undefined): string | undefined {
  const before = names.get(entity)
  if (before === name) return before
  if (before !== undefined) {
    const others = entities.get(before)!
    others.delete(entity)
    if (others.size === 0) entities.delete(before)
    names.delete(entity)
  }
  if (name !== undefined) {
    const others = entities.get(name)
    if (others) others.add(entity)
    else entities.set(name, new Set([entity]))
    names.set(entity, name)
  }
  return before
}

/**
 * Which entity here is the parent that `NetworkParent` names, kept from tick to tick so that an
 * entity peers know of that is new or gone costs a look at its own children and no others.
 */
export function networkParents(
  engine: Pick<PreEngine, 'entityContainer'>,
  NetworkEntity: LastWriteWinElementSetComponentDefinition<INetowrkEntityType>,
  NetworkParent: LastWriteWinElementSetComponentDefinition<INetowrkParentType>
) {
  const locals: ByName = { entities: new Map(), names: new Map() }
  const children: ByName = { entities: new Map(), names: new Map() }
  // the children that may have another parent since they were last taken
  let affected = new Set<Entity>()

  /** To be told of each entity whose `NetworkEntity` or `NetworkParent` is new, another or gone. */
  function changed(entity: Entity) {
    const name = nameOf(NetworkEntity.getOrNull(entity))
    const before = keep(locals, entity, name)
    if (before !== name) {
      for (const each of [before, name]) {
        const itsChildren = each !== undefined && children.entities.get(each)
        if (itsChildren) for (const child of itsChildren) affected.add(child)
      }
    }
    const wasChild = keep(children, entity, nameOf(NetworkParent.getOrNull(entity))) !== undefined
    if (wasChild || children.names.has(entity)) affected.add(entity)
  }

  /**
   * The local entity that is the child's network parent. Undefined when there is none here: it
   * may not have arrived yet, or have been removed.
   */
  function find(child: Entity): Entity | undefined {
    const name = children.names.get(child)
    for (const local of (name !== undefined && locals.entities.get(name)) || []) {
      if (engine.entityContainer.getEntityState(local) !== EntityState.Removed) return local
    }
    return undefined
  }

  function takeAffected(): Iterable<Entity> {
    if (affected.size === 0) return affected
    const taken = affected
    affected = new Set()
    return taken
  }

  return { changed, find, takeAffected }
}
