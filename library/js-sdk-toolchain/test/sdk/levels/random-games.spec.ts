import type { Entity } from '../../../packages/@dcl/ecs/src'
import { fromPartName } from '../../../packages/@dcl/sdk/network/level-parts'
import type { Player } from './world'
import { createWorld } from './world'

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
  const spawned: { player: Player; copy: ReturnType<Player['loader']['spawn']> }[] = []

  let count = 0
  async function join() {
    const loadsFirst = random() < 0.3
    const player = await world.join(`P${count++}`, (joined) => {
      const slot = joined.loader.slot('level', { initial: 'Tower' })
      if (loadsFirst) slot.load('Cave')
      slots.set(joined, slot)
    })
    log.push(`${player.userId} joins${loadsFirst ? ', and loads Cave' : ''}`)
  }

  await join()
  await world.tick(Math.floor(random() * 80))
  for (let i = 0; i < MOVES; i++) {
    const player = pick(world.players)!
    const { loader, engine, Transform, Health, userId } = player
    const level = pick(['Tower', 'Cave'])!
    const x = Math.floor(random() * 90)
    // What players are not told of, each of them has for itself: see syncEntity
    const parts = [...player.engine.getEntitiesWith(player.NetworkEntity, Transform)]
      .map(([entity]) => entity)
      .filter((entity) => entity !== (slots.get(player)!.entity as unknown))
    const isShared = (entity: Entity, componentId: number) =>
      player.SyncComponents.getOrNull(entity)?.componentIds.includes(componentId)
    const part = pick(parts) as Entity | undefined
    const chance = random()
    const say = (what: string) => log.push(`${userId} ${what}`)

    const move = () => {
      if (chance < 0.08) {
        return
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
        if (!fromPartName(player.NetworkEntity.get(part) as any)) return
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
  return { world, log }
}

function getProblem({ world }: Awaited<ReturnType<typeof play>>): string | undefined {
  const [first, ...others] = world.players
  for (const player of others) {
    const [one, two] = [first.look(), player.look()].map((seen) => JSON.stringify(seen))
    if (one !== two) return `${first.userId} sees ${one}\n${player.userId} sees ${two}`
  }
  for (const player of world.players) {
    const living = new Set(player.added.filter((entity) => player.engine.getEntityState(entity) !== 2))
    for (const [entity] of player.engine.getEntitiesWith(player.NetworkEntity)) {
      const isGone = player.engine.getEntityState(entity) === 2
      if (!isGone && !player.isMarker(entity) && !living.has(entity)) return `${player.userId} has a stray ${entity}`
    }
    if (player.look().length !== living.size) return `${player.userId} draws not all of ${living.size}`
  }
  return undefined
}

describe('when players do anything at any time', () => {
  it.each([
    ['', false],
    [' with a native core', true]
  ])('should have all of them see the same in the end%s', async (_, withNativeCore) => {
    const failed: string[] = []
    for (let seed = FROM; seed < FROM + GAMES; seed++) {
      const game = await play(seed, withNativeCore)
      const problem = getProblem(game)
      if (problem) failed.push(`Game ${seed}: ${problem}\n${failed.length ? '' : game.log.join('\n')}`)
    }
    expect(failed.join('\n')).toBe('')
  }, 600_000)
})
