import type { Entity } from '../../../packages/@dcl/ecs/src'
import { Schemas } from '../../../packages/@dcl/ecs/src'
import type { LoaderHost } from '../../../packages/@dcl/sdk/levels/loader'
import { createLoader, defineLevelComponents } from '../../../packages/@dcl/sdk/levels/loader'
import { createScopes } from '../../../packages/@dcl/sdk/levels/scope'
import { CommsMessage, decodeString } from '../../../packages/@dcl/sdk/network/binary-message-bus'
import { createClient, hand } from '../network/clients'

const SECONDS_IN_TICK = 0.1
/** How long a player who gets no state waits before it takes itself to be alone. */
const TICKS_WITHOUT_STATE = 50
export const SHARED_SCENE_ENTITY = 600 as Entity

export const TRANSFORM = 1
export const HEALTH = 'test::Health'

type Json = Record<string, unknown>

/** A level's file, from the components of each part. */
export function toFile(parts: Record<number, Record<string, Json>>, format = 1): string {
  const byComponent = new Map<string, Record<number, { json: Json }>>()
  for (const [part, values] of Object.entries(parts)) {
    for (const [name, json] of Object.entries(values)) {
      byComponent.set(name, { ...byComponent.get(name), [part]: { json } })
    }
  }
  const list = [...byComponent].map(([name, data]) => ({ name, jsonSchema: {}, data }))
  return JSON.stringify({ format, composite: { version: 1, components: list } })
}

export const at = (x: number, parent?: number) => ({
  'core::Transform': {
    position: { x, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    ...(parent === undefined ? {} : { parent })
  }
})
export const sync = (...componentIds: number[]) => ({ 'core-schema::Sync-Components': { componentIds } })

export function createLevels(health: number) {
  return {
    // A wall, a door that everyone sees move, its handle and its lamp, and an enemy with health
    Tower: toFile({
      512: at(1000),
      513: at(1, 512),
      514: { ...at(2, 512), ...sync(TRANSFORM) },
      515: at(0.5, 514),
      516: { ...at(0.25, 514), ...sync(TRANSFORM) },
      517: { ...at(3, 512), [HEALTH]: { left: 5 }, ...sync(health) }
    }),
    // A cart under a part that is not shared by itself, with a load on it
    Cave: toFile({
      512: at(0),
      513: at(10, 512),
      514: { ...at(4, 513), ...sync(TRANSFORM, health), [HEALTH]: { left: 9 } },
      515: at(0.125, 514)
    }),
    // Nothing that is shared by itself
    Room: toFile({ 512: at(0), 513: at(7, 512) })
  }
}

function isStateFor(player: { userId: string }, packet: Uint8Array): boolean {
  return decodeString(packet.subarray(2, 2 + packet[1])) === player.userId
}

/** The network between players: messages of one sender stay in order, and take a while. */
export function createWorld({
  random = () => 0,
  maxDelay = 1,
  withNativeCore = false,
  files,
  host
}: {
  random?: () => number
  maxDelay?: number
  withNativeCore?: boolean
  files?: Record<string, string>
  host?: Partial<LoaderHost>
} = {}) {
  type Player = Awaited<ReturnType<typeof createPlayer>>
  const players: Player[] = []
  let now = 0
  let ticksToRead = 0
  let packetsSent = 0
  const reading: { at: number; read(): void }[] = []

  async function createPlayer(userId: string) {
    const client = await createClient(userId, withNativeCore)
    const { engine } = client
    const { Loaded, Destroyed } = defineLevelComponents(engine as any)
    const Health = engine.defineComponent(HEALTH, { left: Schemas.Int })
    engine.defineComponent('test::Script', {
      value: Schemas.Array(Schemas.Map({ path: Schemas.String, priority: Schemas.Number }))
    })
    const contents: Record<string, string> = files ?? createLevels(Health.componentId)
    const forgotten: Entity[] = []

    const room = { isConnected: false, isSynced: false, ticks: 0 }
    const loader = createLoader(engine as any, {
      levels: Object.keys(contents).map((name) => ({ id: `id-${name}`, name, path: name })),
      readFile: async (path) => {
        if (ticksToRead > 0) await new Promise<void>((read) => reading.push({ at: now + ticksToRead, read }))
        return contents[path]
      },
      scripts: {},
      runScripts: () => {},
      parts: {
        read: () => () => (_component, value) => value,
        scriptComponent: 'test::Script',
        isKept: () => false,
        forget: (entity) => forgotten.push(entity as unknown as Entity)
      },
      scopes: createScopes({ engine: engine as any, timers: [], listeners: [] }),
      isSynced: () => room.isSynced,
      maxSceneEntity: SHARED_SCENE_ENTITY,
      ...host
    })

    const isMarker = (entity: Entity) => {
      const parent = client.Transform.getOrNull(entity)?.parent
      if (parent && loader.getLoaded(parent as any).has(entity as any)) return true
      return Loaded.has(entity as any) || Destroyed.has(entity as any)
    }

    /** What the player sees: where each part is, and the health of those that have it. */
    function look(): string[] {
      const seen: string[] = []
      for (const [entity] of client.drawn) {
        // (what a copy that only this player has hangs from is not shared)
        if (client.isHidden(entity)) continue
        if (isMarker(entity) || !(client.NetworkEntity.has(entity) || client.parents.has(entity))) continue
        const health = Health.getOrNull(entity)
        seen.push(`${Math.round(client.seenAt(entity) * 1000) / 1000}${health ? ` health ${health.left}` : ''}`)
      }
      return seen.sort()
    }

    return {
      ...client,
      loader,
      Loaded,
      Destroyed,
      Health,
      forgotten,
      look,
      isMarker,
      room,
      mail: [] as { at: number; from: Player; packet: Uint8Array }[],
      lastFrom: new Map<string, number>(),
      /** The parts of levels, and what they hang from is not one. */
      getParts: (): Entity[] =>
        [...engine.getEntitiesWith(client.Transform)].map(([entity]) => entity).filter((entity) => !isMarker(entity))
    }
  }

  async function tick(times = 1) {
    for (let i = 0; i < times; i++) {
      now++
      for (const { at, read } of reading) if (at === now) read()
      for (const player of players) {
        for (const { from, packet } of player.mail.filter((letter) => letter.at <= now)) {
          hand([packet], from, player)
          if (packet[0] === CommsMessage.RES_CRDT_STATE && isStateFor(player, packet)) player.room.isSynced = true
        }
        if (player.room.isConnected && ++player.room.ticks > TICKS_WITHOUT_STATE) player.room.isSynced = true
        player.mail = player.mail.filter((letter) => letter.at > now)
        await player.engine.update(SECONDS_IN_TICK)
        for (const packet of player.outbox.splice(0)) {
          if (!player.room.isConnected) continue
          packetsSent++
          for (const other of players) {
            if (other === player || !other.room.isConnected) continue
            const last = other.lastFrom.get(player.userId) ?? 0
            const when = Math.max(last, now + 1 + Math.floor(random() * maxDelay))
            other.lastFrom.set(player.userId, when)
            other.mail.push({ at: when, from: player, packet })
          }
        }
      }
    }
  }

  /** The room lets the player in: it hears the others from now on, and asks for what it missed. */
  function connect(player: Player) {
    player.room.isConnected = true
    player.outbox.push(Uint8Array.of(CommsMessage.REQ_CRDT_STATE))
  }

  /** The scene of a player starts, and is in the room a tick later, as in the clients. */
  async function join(userId: string, main: (player: Player) => void = () => {}) {
    const player = await createPlayer(userId)
    players.push(player)
    main(player)
    await player.engine.update(SECONDS_IN_TICK)
    connect(player)
    return player
  }

  function leave(player: Player) {
    players.splice(players.indexOf(player), 1)
  }

  /** Has files take that long to read from now on. */
  const delayFiles = (ticks: number) => void (ticksToRead = ticks)

  /** What the players tell their renderers and each other in that many ticks, of which nothing is asked. */
  async function listen(ticks: number): Promise<string[]> {
    const before = players.map((player) => player.rendererMessages.length)
    packetsSent = 0
    await tick(ticks)
    const said = players.flatMap((player, i) =>
      player.rendererMessages
        .slice(before[i])
        .map((message) => `${player.userId} to its renderer: ${message.type} of ${(message as any).entityId}`)
    )
    return packetsSent > 0 ? [...said, `${packetsSent} packets to others`] : said
  }

  return { players, tick, join, connect, leave, createPlayer, delayFiles, listen }
}

export type World = ReturnType<typeof createWorld>
export type Player = World['players'][number]
