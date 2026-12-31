import type { Entity } from '../../../packages/@dcl/ecs/src'
import type { Player, World } from './world'
import { at, createWorld, HEALTH, sync, toFile, TRANSFORM } from './world'

const LONG = 150
const HERE = { rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }

/** The entity of the only part that this player has at the position in its parent. */
function partAt(player: Player, x: number): Entity {
  const found = player.getParts().filter((entity) => player.Transform.get(entity).position.x === x)
  expect(found).toHaveLength(1)
  return found[0]
}

/** Makes the numbers of the player's entities differ from those of the others. */
function shiftNumbers(player: Player, count: number) {
  for (let i = 0; i < count; i++) player.engine.addEntity()
}

describe.each([
  ['', false],
  [' with a native core', true]
])('when players share levels%s', (_, withNativeCore) => {
  // What stands at the item, and where the item is in its own level: 100 + 7
  const Room = toFile({ 512: at(0), 513: at(7, 512) })
  const Lamp = toFile({ 512: at(0), 513: at(1, 512) })

  const makeWorld = (files?: Record<string, string>, host: object = {}) =>
    // (so that no entity that a player makes counts as one of the scene's own)
    createWorld({ withNativeCore, files, host: { maxSceneEntity: 511, ...host } })
  const seeAll = (world: World, ...expected: string[]) => {
    for (const player of world.players) expect([player.userId, player.look()]).toEqual([player.userId, expected.sort()])
  }

  describe('and a part has the last number that the Creator Hub gives one', () => {
    // `LIMIT` in the inspector's `part-numbers.ts` is the one after it, and goes down with this one.
    const LAST_PART = 511 * 2 ** 15 - 1

    it('should have that part once, where it was moved to, also for who joins later', async () => {
      const Gate = toFile({ 512: at(0), [LAST_PART]: { ...at(2, 512), ...sync(TRANSFORM) } })
      const world = makeWorld({ Gate, Lamp })
      const main = (player: Player) => void player.loader.slot('gate', { initial: 'Lamp' })
      const a = await world.join('A', main)
      await world.tick(LONG)
      a.loader.slot('gate').load('Gate')
      await world.tick(10)
      a.Transform.getMutable(partAt(a, 2)).position.x = 7
      await world.tick(10)
      await world.join('B', main)
      await world.tick(LONG)
      seeAll(world, '0', '7')
    })
  })

  describe('and one hangs from something that each of them has another number for', () => {
    it('should have a level that an item of a level loads stand at that item for everyone', async () => {
      const world = makeWorld({ Room, Lamp })
      const main = (count: number) => (player: Player) => {
        shiftNumbers(player, count)
        player.loader.slot('room', { initial: 'Room', position: { x: 100, y: 0, z: 0 } })
      }
      const a = await world.join('A', main(3))
      await world.join('B', main(0))
      await world.tick(LONG)
      a.loader.loadAt(partAt(a, 7) as any, 'Lamp', true)
      await world.tick(10)
      await world.join('C', main(9))
      await world.tick(LONG)
      seeAll(world, '100', '107', '107', '108')
      const parents = world.players.map((player) => player.Transform.get(partAt(player, 1)).parent)
      expect(new Set(parents).size).toBe(3)
    })

    it('should have a place hang from a shared entity, also for who never asked for the place', async () => {
      const world = makeWorld({ Lamp })
      const main = (count: number, asks: boolean) => (player: Player) => {
        shiftNumbers(player, count)
        if (!asks) return
        const parent = player.engine.addEntity()
        player.Transform.create(parent, { position: { x: 40, y: 0, z: 0 }, ...HERE })
        player.sync.syncEntity(parent as any, [TRANSFORM], 1)
        player.loader.slot('lamp', { initial: 'Lamp', position: { x: 2, y: 0, z: 0 }, parent: parent as any })
      }
      const a = await world.join('A', main(3, true))
      await world.join('B', main(0, true))
      await world.tick(LONG)
      await world.join('C', main(7, false))
      await world.tick(LONG)
      seeAll(world, '40', '42', '43')

      const parent = a.getParts().find((entity) => a.Transform.get(entity).position.x === 40)!
      a.Transform.getMutable(parent).position.x = 50
      await world.tick(10)
      seeAll(world, '50', '52', '53')
      a.engine.removeEntity(parent)
      await world.tick(10)
      seeAll(world)
    })

    it('should tell the one who made the place what the others miss, when they can not know its parent', async () => {
      const world = makeWorld({ Lamp })
      const a = await world.join('A')
      const parent = a.engine.addEntity()
      a.Transform.create(parent, { position: { x: 40, y: 0, z: 0 }, ...HERE })
      expect(() => a.loader.slot('lamp', { initial: 'Lamp', parent: parent as any })).toThrow('syncEntity')
      a.loader.slot('lamp', { initial: 'Lamp', parent: parent as any, shared: false })
      await world.tick(LONG)
      expect(a.look()).toEqual(['40', '41'])
    })

    it('should be gone for everyone with the part that it hangs from', async () => {
      const world = makeWorld({ Room: toFile({ 512: at(0), 513: { ...at(7, 512), ...sync(TRANSFORM) } }), Lamp })
      const main = (count: number) => (player: Player) => {
        shiftNumbers(player, count)
        player.loader.slot('room', { initial: 'Room' })
      }
      const a = await world.join('A', main(2))
      await world.join('B', main(0))
      await world.tick(LONG)
      a.loader.loadAt(partAt(a, 7) as any, 'Lamp', true)
      await world.tick(10)
      seeAll(world, '0', '7', '7', '8')
      a.engine.removeEntity(partAt(a, 7))
      await world.tick(10)
      await world.join('C', main(5))
      await world.tick(LONG)
      seeAll(world, '0')
    })
  })

  describe('and a place that hangs from something has been made', () => {
    const PLACE = { x: 0.1, y: 0, z: 0 }
    const POST = 40
    let posts: Map<Player, Entity>
    const main = (player: Player) => {
      shiftNumbers(player, posts.size * 3)
      const post = player.engine.addEntity()
      posts.set(player, post)
      player.Transform.create(post, { position: { x: POST, y: 0, z: 0 }, ...HERE })
      player.sync.syncEntity(post as any, [TRANSFORM], 1)
      return player.loader.slot('lamp', { initial: 'Lamp', position: PLACE, parent: post as any })
    }
    /** Where the player sees the only part of the lamp that is not in its middle: 1 further. */
    const lampOf = (player: Player) => Math.round((player.seenAt(partAt(player, 1)) - POST) * 1000) / 1000
    beforeEach(() => void (posts = new Map()))

    it('should say nothing while nothing happens, loaded or not', async () => {
      const world = makeWorld({ Lamp, Room })
      const a = await world.join('A', main)
      const b = await world.join('B', main)
      await world.tick(LONG)
      expect(await world.listen(100)).toEqual([])
      a.loader.loadAt(posts.get(a) as any, 'Room', true)
      await world.tick(LONG)
      expect(await world.listen(100)).toEqual([])
      b.loader.loadAt(posts.get(b) as any, 'Lamp', false)
      await world.tick(LONG)
      expect(await world.listen(100)).toEqual([])
      b.loader.unloadAt(posts.get(b) as any)
      a.loader.unloadAt(posts.get(a) as any)
      a.loader.slot('lamp').unload()
      await world.tick(LONG)
      expect(a.look()).toEqual([String(POST)])
      expect(await world.listen(100)).toEqual([])
    })

    it('should stay where the scene moves it, once or in every tick, from its first tick on', async () => {
      const world = makeWorld({ Lamp })
      const move = (player: Player, x: number) => {
        const { entity } = main(player)
        player.Transform.getMutable(entity as any).position.x = x
      }
      const a = await world.join('A', (player) => move(player, 5))
      await world.tick(LONG)
      expect(lampOf(a)).toBe(6)
      const b = await world.join('B', (player) => move(player, 5))
      await world.tick(LONG)
      expect([a, b].map(lampOf)).toEqual([6, 6])

      let x = 10
      const slot = a.loader.slot('lamp')
      a.engine.addSystem(() => void (a.Transform.getMutable(slot.entity as any).position.x = x++))
      await world.tick(5)
      expect(lampOf(a)).toBe(x)
    })

    it('should keep where it was moved to, and its size, while another level hides it', async () => {
      const world = makeWorld({ Lamp, Room }, { maxSceneEntity: 511 })
      const a = await world.join('A', main)
      await world.tick(LONG)
      const post = posts.get(a) as any
      a.loader.loadAt(post, 'Lamp', true)
      await world.tick(5)
      const marker = a.engine.getEntitiesWith(a.Loaded as any, a.Transform)
      const mine = a.loader.slot('lamp').entity
      const [at] = [...marker].map(([entity]) => entity).filter((entity) => entity !== (mine as any))
      const transform = () => a.Transform.getMutable(at)
      Object.assign(transform(), { position: { x: 3, y: 0, z: 0 }, scale: { x: 2, y: 2, z: 2 } })
      await world.tick(5)
      a.loader.loadAt(post, 'Room', false)
      await world.tick(5)
      expect(a.isHidden(at)).toBe(true)

      // A system of the scene that goes on with it does not bring it back into view
      let size = 3
      const grow = () =>
        void Object.assign(transform(), { position: { x: 4, y: 0, z: 0 }, scale: { x: size, y: 2, z: 2 } })
      a.engine.addSystem(grow)
      await world.tick(5)
      expect(a.isHidden(at)).toBe(true)
      size = 5
      await world.tick(1)
      a.engine.removeSystem(grow)
      await world.tick(5)
      expect(await world.listen(20)).toEqual([])
      a.loader.unloadAt(post)
      await world.tick(5)
      expect(a.isHidden(at)).toBe(false)
      expect(a.Transform.get(at)).toMatchObject({ position: { x: 4 }, scale: { x: 5, y: 2, z: 2 }, parent: post })
    })

    it('should go where it is told to be when that or its parent comes later, or changes', async () => {
      const world = makeWorld({ Lamp })
      const a = await world.join('A', main)
      await world.tick(LONG)
      const { entity } = a.loader.slot('lamp')
      const Place = a.engine.getComponent('level::Place') as any
      const place = Place.get(entity)
      const other = a.engine.addEntity()
      a.Transform.create(other, { position: { x: POST, y: 0, z: 0 }, ...HERE })
      // (the name of what only comes later)
      Place.createOrReplace(entity, { ...place, parent: `network:0:${7777}`, position: { x: 8, y: 0, z: 0 } })
      await world.tick(5)
      expect(lampOf(a)).toBe(1.1)
      a.sync.syncEntity(other as any, [TRANSFORM], 7777)
      await world.tick(5)
      expect(a.Transform.get(entity as any)).toMatchObject({ parent: other, position: { x: 8 } })
      expect(lampOf(a)).toBe(9)

      const c = await world.join('C')
      await world.tick(LONG)
      expect(lampOf(c)).toBe(9)
      Place.createOrReplace(entity, { ...Place.get(entity), position: { x: 9, y: 0, z: 0 } })
      await world.tick(10)
      expect([a, c].map(lampOf)).toEqual([10, 10])
      expect(await world.listen(100)).toEqual([])
    })
  })

  describe('and one of them has a level of their own at the same item', () => {
    const TOWER = ['100', '101', '102', '102.25', '102.5', '103 health 5']
    const CAVE = ['100', '110', '114 health 9', '114.125']
    let world: World
    let a: Player
    let b: Player
    let items: Map<Player, Entity>
    const main = (player: Player) => {
      const entity = player.engine.addEntity()
      player.Transform.create(entity, { position: { x: 100, y: 0, z: 0 }, ...HERE })
      items.set(player, entity)
    }
    const load = (player: Player, level: string, shared: boolean) =>
      player.loader.loadAt(items.get(player) as any, level, shared)
    const unload = (player: Player) => player.loader.unloadAt(items.get(player) as any)

    beforeEach(async () => {
      items = new Map()
      world = makeWorld(undefined, { maxSceneEntity: 600 })
      a = await world.join('A', main)
      b = await world.join('B', main)
      await world.tick(LONG)
    })

    it('should hide the shared one for that player only, and show it again as it is by then', async () => {
      load(a, 'Tower', true)
      await world.tick(10)
      load(b, 'Cave', false)
      await world.tick(10)
      expect(a.look()).toEqual(TOWER)
      expect(b.look()).toEqual(CAVE)

      const door = a.getParts().find((entity) => a.Transform.get(entity).position.x === 2)!
      a.Transform.getMutable(door).position.x = 60
      await world.tick(10)
      expect(b.look()).toEqual(CAVE)
      const c = await world.join('C', main)
      await world.tick(LONG)
      unload(b)
      await world.tick(10)
      const moved = ['100', '101', '103 health 5', '160', '160.25', '160.5']
      expect([a, b, c].map((player) => player.look())).toEqual([moved, moved, moved])
    })

    it('should stay on top of what somebody loads for everyone afterwards', async () => {
      load(b, 'Cave', false)
      await world.tick(10)
      load(a, 'Tower', true)
      await world.tick(10)
      expect(a.look()).toEqual(TOWER)
      expect(b.look()).toEqual(CAVE)
      load(b, 'Cave', true)
      await world.tick(10)
      expect(a.look()).toEqual(CAVE)
      expect(b.look()).toEqual(CAVE)
      load(a, 'Tower', true)
      unload(b)
      await world.tick(10)
      expect([a, b].map((player) => player.look())).toEqual([TOWER, TOWER])
      unload(b)
      await world.tick(10)
      expect([a, b].map((player) => player.look())).toEqual([[], []])
    })

    it('should change nothing, and go on, when the level is not there any more', async () => {
      const error = jest.spyOn(console, 'error').mockImplementation(() => {})
      load(a, 'Tower', true)
      await world.tick(10)
      load(b, 'Cave', false)
      await world.tick(10)
      a.engine.addSystem(() => load(a, 'id-Deleted', true))
      b.engine.addSystem(() => load(b, 'id-Deleted', false))
      await world.tick(1)
      expect(error.mock.calls.flat().join()).toContain('id-Deleted')
      await world.tick(10)
      expect(a.look()).toEqual(TOWER)
      expect(b.look()).toEqual(CAVE)
      error.mockRestore()
    })

    it('should have one level at an item of a level that only that player has', async () => {
      const other = makeWorld({ Room, Lamp, Chair: toFile({ 512: at(0), 513: at(3, 512) }) })
      const alone = await other.join('A', (player) => player.loader.slot('room', { initial: 'Room', shared: false }))
      await other.tick(LONG)
      const item = partAt(alone, 7) as any
      alone.loader.loadAt(item, 'Lamp', false)
      await other.tick(5)
      alone.loader.loadAt(item, 'Chair', true)
      await other.tick(5)
      expect(alone.look()).toEqual(['0', '10', '7', '7'])
      alone.loader.unloadAt(item)
      await other.tick(5)
      expect(alone.look()).toEqual(['0', '7'])
    })
  })

  describe('and the renderer moves a part', () => {
    it.each([
      ['whose place is its own for each player', 3, false],
      ['whose place is shared', 2, true]
    ])('should leave one %s in its parent', async (_name, x, isShared) => {
      const world = makeWorld()
      const main = (count: number) => (player: Player) => {
        shiftNumbers(player, count)
        player.loader.slot('level', { initial: 'Tower' })
      }
      const a = await world.join('A', main(4))
      const b = await world.join('B', main(0))
      await world.tick(LONG)
      const part = partAt(a, x)
      const { parent } = a.Transform.get(part)
      for (const to of [20, 21]) {
        a.rendererMoves(part, to)
        await world.tick(5)
        expect(a.Transform.get(part)).toMatchObject({ parent, position: { x: to } })
        expect(a.seenAt(part)).toBe(to)
      }
      a.Transform.getMutable(part).position.x = 30
      await world.tick(5)
      expect(a.seenAt(part)).toBe(30)
      expect(b.look().some((seen) => seen.startsWith('30'))).toBe(isShared)
    })
  })

  describe('and load different ones as they start', () => {
    const files = (health: number) => {
      const level = (x: number) =>
        toFile({
          512: at(0),
          513: { ...at(x, 512), ...sync(TRANSFORM) },
          514: { ...at(x + 1, 512), [HEALTH]: { left: 1 }, ...sync(health) }
        })
      return { Red: level(5), Blue: level(7) }
    }

    it('should not take the parts of one for those of the other', async () => {
      const probe = await makeWorld().createPlayer('nobody')
      const other = makeWorld(files(probe.Health.componentId))
      const main = (level: string) => (player: Player) => player.loader.slot('level').load(level)
      const a = await other.join('A', main('Red'))
      const b = await other.join('B', main('Blue'))
      await other.tick(3)
      a.Transform.getMutable(partAt(a, 5)).position.x = 200
      b.Transform.getMutable(partAt(b, 7)).position.x = 107
      await other.tick(LONG)
      await other.join('C')
      await other.tick(LONG)
      const [seen] = other.players.map((player) => player.look())
      expect(seen).toHaveLength(3)
      seeAll(other, ...seen)
    })

    it('should not take the parts that are gone from one for gone from the other', async () => {
      const probe = await makeWorld().createPlayer('nobody')
      const other = makeWorld(files(probe.Health.componentId))
      const main = (level: string) => (player: Player) => player.loader.slot('level').load(level)
      const a = await other.join('A', main('Red'))
      const b = await other.join('B', main('Blue'))
      await other.tick(3)
      a.engine.removeEntity(partAt(a, 6))
      b.engine.removeEntity(partAt(b, 7))
      await other.tick(LONG)
      await other.join('C')
      await other.tick(LONG)
      const [seen] = other.players.map((player) => player.look())
      expect(seen).toHaveLength(2)
      seeAll(other, ...seen)
    })
  })

  describe('and a level loads another as it starts', () => {
    it('should not go back to that for everyone when a player comes later', async () => {
      const script = { 'test::Script': { value: [{ path: 'spawn.ts', priority: 0 }] } }
      const Outer = toFile({ 512: at(0), 513: { ...at(7, 512), ...script } })
      const Chair = toFile({ 512: at(0), 513: at(3, 512) })
      let running: Player
      // Like an On Spawn trigger, whose actions run in the tick after the one that has it
      const runScripts = (_engine: unknown, [{ entity }]: { entity: number }[]) => {
        const { loader, engine } = running
        let ticks = 0
        engine.addSystem(function once() {
          if (++ticks < 2) return
          engine.removeSystem(once)
          loader.loadAt(entity as any, 'Lamp', true)
        })
      }
      const world = makeWorld({ Outer, Lamp, Chair }, { runScripts })
      // The file of the late player's level arrives after what the others have
      const main = (player: Player) => {
        running = player
        player.loader.slot('level', { initial: 'Outer' })
      }
      const a = await world.join('A', main)
      await world.tick(LONG)
      seeAll(world, '0', '7', '7', '8')
      a.loader.loadAt(partAt(a, 7) as any, 'Chair', true)
      await world.tick(10)
      seeAll(world, '0', '10', '7', '7')

      world.delayFiles(LONG)
      await world.join('B', main)
      await world.tick(4 * LONG)
      seeAll(world, '0', '10', '7', '7')
    })
  })
})
