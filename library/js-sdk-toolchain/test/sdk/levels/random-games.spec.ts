import type { Entity } from '../../../packages/@dcl/ecs/src'
import { EntityState } from '../../../packages/@dcl/ecs/src'
import { fromPartName } from '../../../packages/@dcl/sdk/network/level-parts'
import type { Player } from './world'
import { createWorld } from './world'

const toKey = ({ networkId, entityId }: { networkId: number; entityId: Entity }) => `${networkId}:${entityId}`

// GAMES=2000 FROM=1 to look for one that goes wrong
const FROM = Number(process.env.FROM ?? 1)
const GAMES = Number(process.env.GAMES ?? 40)
const MOVES = 30
/** Enough for the state to arrive, and for what nobody claims to be removed. */
const TICKS_TO_SETTLE = 260

function createRandom(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32
  }
}

/** Players join, leave, load, unload, spawn, move, hurt, attach and destroy, with messages that cross. */
async function play(seed: number, withNativeCore: boolean) {
  const random = createRandom(seed)
  const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(random() * list.length)]
  const world = createWorld({ random, maxDelay: 1 + Math.floor(random() * 15), withNativeCore })
  const log: string[] = []
  const slots = new Map<Player, ReturnType<Player['loader']['slot']>>()
  /** Where a player loaded a level of their own, to take them all away in the end. */
  const own = new Map<Player, Set<Entity>>()
  const spawned: { player: Player; copy: ReturnType<Player['loader']['spawn']> }[] = []

  let count = 0
  async function join() {
    const first = random() < 0.4 ? pick(['Cave', 'Room']) : undefined
    const player = await world.join(`P${count++}`, (joined) => {
      const slot = joined.loader.slot('level', { initial: 'Tower' })
      if (first) slot.load(first)
      slots.set(joined, slot)
      // Its numbers are its own
      for (let i = Math.floor(random() * 9); i > 0; i--) joined.engine.addEntity()
    })
    log.push(`${player.userId} joins${first ? `, and loads ${first}` : ''}`)
  }

  await join()
  await world.tick(Math.floor(random() * 80))
  for (let i = 0; i < MOVES; i++) {
    const player = pick(world.players)!
    const { loader, engine, Transform, Health, userId } = player
    const level = pick(['Tower', 'Cave', 'Room'])!
    const x = Math.floor(random() * 90)
    // What players are not told of, each of them has for itself: see syncEntity
    const parts = [...player.engine.getEntitiesWith(player.NetworkEntity, Transform)]
      .map(([entity]) => entity)
      .filter((entity) => entity !== (slots.get(player)!.entity as unknown))
    const isShared = (entity: Entity, componentId: number) =>
      player.SyncComponents.getOrNull(entity)?.componentIds.includes(componentId)
    const part = pick(parts) as Entity | undefined
    const anyPart = pick(player.getParts()) as Entity | undefined
    const chance = random()
    const say = (what: string) => log.push(`${userId} ${what}`)

    const move = () => {
      if (chance < 0.08) {
        return
      } else if (i % 3 === 0 && anyPart !== undefined) {
        // (one of those that are not shared by themselves too, and that hang from another level's)
        if (engine.getEntityState(anyPart) === EntityState.Removed || !Transform.has(anyPart)) return
        const isOwn = chance < 0.4
        if (chance < 0.8) {
          say(`loads ${level} at ${anyPart}${isOwn ? ' for itself' : ''}`)
          loader.loadAt(anyPart as any, level, !isOwn)
          if (isOwn) own.set(player, (own.get(player) ?? new Set()).add(anyPart))
        } else {
          say(`unloads what is at ${anyPart}`)
          loader.unloadAt(anyPart as any)
        }
      } else if (chance < 0.18) {
        say(`loads ${level}`)
        slots.get(player)!.load(level)
      } else if (chance < 0.23) {
        say('unloads')
        slots.get(player)!.unload()
      } else if (chance < 0.28) {
        say(`starts ${level} over`)
        slots.get(player)!.unload()
        slots.get(player)!.load(level)
      } else if (chance < 0.4) {
        say(`spawns ${level} at ${100 * (i + 1)}`)
        const copy = loader.spawn(level, { position: { x: 100 * (i + 1), y: 0, z: 0 } })
        spawned.push({ player, copy })
      } else if (chance < 0.5) {
        const own = pick(spawned.filter((one) => one.player === player))
        say('unloads one it spawned')
        own?.copy.unload()
      } else if (part === undefined || !Transform.has(part)) {
        return
      } else if (chance < 0.6 && player.drawn.has(part)) {
        // (where a part is that is not shared is each player's own, so it stays for the comparison)
        const to = isShared(part, Transform.componentId) ? x : Transform.get(part).position.x
        say(`has its renderer move ${part} to ${to}`)
        player.rendererMoves(part, to)
      } else if (chance < 0.7 && isShared(part, Transform.componentId)) {
        say(`moves ${part} to ${x}`)
        Transform.getMutable(part).position.x = x
      } else if (chance < 0.8 && isShared(part, Health.componentId)) {
        say(`hurts ${part}`)
        const health = Health.getMutableOrNull(part)
        if (health) health.left--
      } else if (chance < 0.85 && isShared(part, Health.componentId)) {
        say(`takes the health of ${part}`)
        Health.deleteFrom(part)
      } else {
        // A copy goes with unload(). Removing what it hangs from is like removing any other shared entity,
        // which comes back if a message of it is still on its way: see removed-entity.spec.ts
        if ((fromPartName(player.NetworkEntity.get(part) as any) ?? 0) < 512) return
        say(`destroys ${part}`)
        engine.removeEntity(part)
      }
    }

    if (chance < 0.05 && world.players.length < 5) await join()
    else if (chance < 0.08 && world.players.length > 2) {
      say('leaves')
      world.leave(player)
      slots.delete(player)
    } else if (random() < 0.5) {
      move()
    } else {
      engine.addSystem(function once() {
        engine.removeSystem(once)
        move()
      })
    }
    await world.tick(Math.floor(random() * 12))
  }
  await join()
  await world.tick(TICKS_TO_SETTLE)
  for (const [player, entities] of own) {
    for (const entity of entities) {
      if (player.engine.getEntityState(entity) === EntityState.Removed) continue
      // (so that it is not everyone's that goes, if the player unloaded their own already)
      player.loader.loadAt(entity as any, 'Room', false)
      player.loader.unloadAt(entity as any)
    }
  }
  await world.tick(TICKS_TO_SETTLE)
  return { world, log }
}

function getProblem({ world }: Awaited<ReturnType<typeof play>>): string | undefined {
  const [first, ...others] = world.players
  for (const player of others) {
    const [one, two] = [first.look(), player.look()].map((seen) => JSON.stringify(seen))
    if (one !== two) return `${first.userId} sees ${one}\n${player.userId} sees ${two}`
  }
  for (const player of world.players) {
    const { engine, NetworkEntity, NetworkParent, Transform } = player
    const names = new Map([...engine.getEntitiesWith(NetworkEntity)].map(([entity, name]) => [toKey(name), entity]))
    for (const [entity, name] of engine.getEntitiesWith(NetworkParent)) {
      if (engine.getEntityState(entity) === EntityState.Removed) continue
      // Scripts find where a part is in the world by its parent
      const { parent } = Transform.get(entity)
      if (parent !== names.get(toKey(name))) return `${player.userId} has ${entity} in ${parent}, not ${toKey(name)}`
    }
    for (const entity of player.getParts()) {
      const { parent = 0 } = Transform.get(entity)
      const drawnIn = player.parents.get(entity) ?? 0
      if (parent !== drawnIn) return `${player.userId} has ${entity} in ${parent}, and its renderer in ${drawnIn}`
    }
    for (const [entity] of engine.getEntitiesWith(NetworkEntity)) {
      const isGone = engine.getEntityState(entity) === EntityState.Removed
      if (!isGone && !Transform.has(entity)) return `${player.userId} has something left of ${entity}`
    }
  }
  return undefined
}

describe('when players do anything at any time', () => {
  it.each([
    ['', false],
    [' with a native core', true]
  ])(
    'should have all of them see the same in the end%s',
    async (_, withNativeCore) => {
      const failed: string[] = []
      for (let seed = FROM; seed < FROM + GAMES; seed++) {
        const game = await play(seed, withNativeCore)
        const problem = getProblem(game)
        if (problem) failed.push(`Game ${seed}: ${problem}\n${failed.length ? '' : game.log.join('\n')}`)
      }
      expect(failed.join('\n')).toBe('')
    },
    600_000
  )
})
