import type { Player, World } from './world'
import { at, createWorld, toFile } from './world'

const LONG = 150
const TOWER = ['1', '2', '2.25', '2.5', '3 health 5'].sort()
const CAVE = ['0', '10', '14 health 9', '14.125'].sort()
const withTop = (parts: string[]) => ['0', ...parts].sort()

describe('when a level is loaded in a slot', () => {
  let world: World
  let a: Player
  let slot: ReturnType<Player['loader']['slot']>

  beforeEach(async () => {
    world = createWorld()
    a = await world.join('A', (player) => (slot = player.loader.slot('level', { initial: 'Tower' })))
    await world.tick(LONG)
  })

  it('should show it where its original has it, and its top at the slot', () => {
    expect(a.look()).toEqual(withTop(TOWER))
  })

  it('should show the next one in its place', async () => {
    slot.load('Cave')
    await world.tick(5)
    expect(a.look()).toEqual(CAVE)
  })

  it('should leave nothing after a hundred loads and unloads', async () => {
    slot.unload()
    await world.tick(5)
    const count = () => [...a.engine.componentsIter()].map((component) => [...component.iterator()].length)
    const before = count()
    expect(a.look()).toEqual([])

    for (let i = 0; i < 100; i++) {
      slot.load(i % 2 ? 'Cave' : 'Tower')
      await world.tick(3)
      expect(a.look()).toHaveLength(i % 2 ? 4 : 6)
      slot.unload()
      await world.tick(2)
      expect(a.look()).toEqual([])
    }

    expect(count()).toEqual(before)
    // The six parts of 51 towers, and the four of 50 caves
    expect(new Set(a.forgotten).size).toBe(506)
  })

  it('should show a player who comes later the same, without the parts that are gone', async () => {
    slot.load('Cave')
    await world.tick(5)
    const cart = a.getParts().find((entity) => a.Transform.get(entity).position.x === 4)!
    a.Transform.getMutable(cart).position.x = 40
    a.Health.getMutable(cart).left = 2
    await world.tick(5)

    const b = await world.join('B', (player) => player.loader.slot('level', { initial: 'Tower' }))
    await world.tick(LONG)
    expect(b.look()).toEqual(['0', '10', '50 health 2', '50.125'])

    a.engine.removeEntity(cart)
    await world.tick(LONG)
    const c = await world.join('C', (player) => player.loader.slot('level', { initial: 'Tower' }))
    await world.tick(LONG)
    for (const player of [a, b, c]) expect(player.look()).toEqual(['0', '10'])
  })

  it('should have a part that moves hang from its parent for everyone', async () => {
    // Its number is another one for each player
    const b = await world.join('B', (player) => {
      for (let i = 0; i < 5; i++) player.engine.addEntity()
      player.loader.slot('level', { initial: 'Tower' })
    })
    const move = async () => {
      const door = a.getParts().find((entity) => a.Transform.get(entity).position.x === 2)!
      a.Transform.getMutable(door).position.y++
      await world.tick(3)
    }
    for (let i = 0; i < LONG; i++) await move()
    const c = await world.join('C', (player) => player.loader.slot('level', { initial: 'Tower' }))
    for (let i = 0; i < LONG; i++) await move()

    for (const player of [a, b, c]) {
      const door = player.getParts().find((entity) => player.Transform.get(entity).position.y > 0)!
      const [[slotEntity]] = player.engine.getEntitiesWith(player.Loaded)
      const top = player.getParts().find((entity) => player.Transform.get(entity).parent === (slotEntity as any))!
      expect(player.Transform.get(door)).toMatchObject({ position: { x: 2, y: 2 * LONG }, parent: top })
    }
  }, 60_000)

  it('should not go back to what the code of a late player starts with', async () => {
    slot.load('Cave')
    await world.tick(5)
    const b = await world.join('B', (player) => player.loader.slot('level', { initial: 'Tower' }).load('Tower'))
    await world.tick(LONG)
    for (const player of [a, b]) expect(player.look()).toEqual(CAVE)
  })

  it('should keep what a late player changes as soon as it sees what the others loaded', async () => {
    slot.load('Cave')
    await world.tick(5)
    let late!: typeof slot
    const b = await world.join('B', (player) => (late = player.loader.slot('level', { initial: 'Tower' })))
    for (let i = 0; i < LONG && b.look().join() !== CAVE.join(); i++) await world.tick(1)
    late.load('Tower')
    await world.tick(10)
    for (const player of [a, b]) expect(player.look()).toEqual(withTop(TOWER))
    await world.tick(LONG)
    for (const player of [a, b]) expect(player.look()).toEqual(withTop(TOWER))
  })
})

describe('when a level is spawned', () => {
  it('should be there for everyone until it is unloaded, where it was put', async () => {
    const world = createWorld()
    const a = await world.join('A')
    const b = await world.join('B')
    await world.tick(LONG)
    const copy = a.loader.spawn('Cave', { position: { x: 100, y: 0, z: 0 } })
    await world.tick(10)
    const c = await world.join('C')
    await world.tick(LONG)
    for (const player of [a, b, c]) expect(player.look()).toEqual(['100', '110', '114 health 9', '114.125'].sort())

    a.Transform.getMutable(copy.entity as any).position.x = 200
    await world.tick(10)
    for (const player of [a, b, c]) expect(player.look()).toContain('210')

    copy.unload()
    await world.tick(10)
    for (const player of [a, b, c]) expect(player.look()).toEqual([])
  })

  it('should be only for the player who asks, when it is not shared', async () => {
    const world = createWorld()
    const a = await world.join('A')
    const b = await world.join('B')
    await world.tick(LONG)
    const copy = a.loader.spawn('Tower', { shared: false })
    await world.tick(LONG)
    expect(a.look()).toEqual(withTop(TOWER))
    expect(b.look()).toEqual([])
    copy.unload()
    await world.tick(LONG)
    expect(a.look()).toEqual([])
  })
})

describe('when an action loads a level at an entity', () => {
  let world: World
  let a: Player
  let b: Player
  let items: Map<Player, number>

  beforeEach(async () => {
    world = createWorld()
    items = new Map()
    const main = (player: Player) => {
      const entity = player.engine.addEntity()
      player.Transform.create(entity, { position: { x: 100, y: 0, z: 0 } })
      items.set(player, entity)
    }
    a = await world.join('A', main)
    b = await world.join('B', main)
    await world.tick(LONG)
  })

  const itemOf = (player: Player) => items.get(player) as any
  /** How many parts are loaded at the item. What a level hangs from is on the item itself. */
  const countAt = (player: Player) =>
    [...player.loader.getLoaded(itemOf(player))].filter(
      (entity) => player.Transform.get(entity as any).parent !== itemOf(player)
    ).length

  it('should show it there to everyone, and one level at a time', async () => {
    a.loader.loadAt(itemOf(a), 'id-Tower', true)
    await world.tick(5)
    b.loader.loadAt(itemOf(b), 'id-Cave', true)
    await world.tick(5)
    for (const player of [a, b]) {
      expect(player.look()).toEqual(expect.arrayContaining(['100', '110', '114 health 9', '114.125']))
      expect(countAt(player)).toBe(4)
    }
  })

  it('should show it to only one player when it is for that player', async () => {
    a.loader.loadAt(itemOf(a), 'id-Cave', false)
    await world.tick(5)
    expect(countAt(a)).toBe(4)
    expect(countAt(b)).toBe(0)
  })

  it('should leave nothing when it is unloaded, whoever it was for', async () => {
    a.loader.loadAt(itemOf(a), 'id-Tower', true)
    b.loader.loadAt(itemOf(b), 'id-Cave', false)
    await world.tick(5)
    expect([a, b].map(countAt)).toEqual([6, 10])
    for (const player of [a, b]) player.loader.unloadAt(itemOf(player))
    await world.tick(5)
    expect([a, b].map(countAt)).toEqual([0, 0])
  })
})

describe('when the parts of a level have scripts', () => {
  type Told = { path: string; what: string }
  let told: Told[]
  let world: World
  let a: Player
  let slot: ReturnType<Player['loader']['slot']>

  const script = (path: string, priority = 0) => ({ 'test::Script': { value: [{ path, priority }] } })

  beforeEach(async () => {
    told = []
    const instances = new Map<string, any>()
    ;(globalThis as any).__DCL_SCRIPT_INSTANCES__ = instances
    world = createWorld({
      files: {
        Machine: toFile({
          512: { ...at(0), ...script('late.ts', 2) },
          513: { ...at(1, 512), ...script('maker.ts', 1) }
        }),
        Outer: toFile({ 512: { ...at(0), ...script('loads.ts') } })
      },
      host: {
        runScripts: (engine, [{ path, entity }]) => {
          told.push({ path, what: 'start' })
          if (path === 'maker.ts') {
            engine.addEntity()
            engine.addSystem(() => told.push({ path, what: 'tick' }))
          }
          if (path === 'loads.ts') a.loader.slot('inner', { initial: 'Machine' })
          instances.set(`${entity}:${path}`, { instance: { stop: () => told.push({ path, what: 'stop' }) } })
        }
      }
    })
    a = await world.join('A', (player) => {
      a = player
      slot = player.loader.slot('level')
    })
    await world.tick(LONG)
  })

  afterEach(() => {
    delete (globalThis as any).__DCL_SCRIPT_INSTANCES__
  })

  const getTold = (what: string) => told.filter((one) => one.what === what).map(({ path }) => path)

  it('should start them by priority, and stop them the other way round', async () => {
    slot.load('Machine')
    await world.tick(5)
    expect(getTold('start')).toEqual(['maker.ts', 'late.ts'])
    expect(getTold('stop')).toEqual([])

    slot.unload()
    await world.tick(2)
    expect(getTold('stop')).toEqual(['late.ts', 'maker.ts'])
    expect((globalThis as any).__DCL_SCRIPT_INSTANCES__.size).toBe(0)
  })

  it('should end the systems that they added', async () => {
    slot.load('Machine')
    await world.tick(5)
    slot.unload()
    await world.tick(2)
    expect(getTold('tick').length).toBeGreaterThan(0)
    told = []
    await world.tick(10)
    expect(told).toEqual([])
  })

  it('should unload the levels that they loaded', async () => {
    slot.load('Outer')
    await world.tick(10)
    expect(getTold('start')).toEqual(['loads.ts', 'maker.ts', 'late.ts'])
    slot.unload()
    await world.tick(5)
    expect(getTold('stop').sort()).toEqual(['late.ts', 'loads.ts', 'maker.ts'])
    expect(a.look()).toEqual([])
  })
})
