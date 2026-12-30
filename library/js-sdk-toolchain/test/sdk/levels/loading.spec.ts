import type { Player, World } from './world'
import { createWorld } from './world'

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
    expect(new Set(a.removed)).toEqual(new Set([...a.added, ...a.removed]))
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

  it('should not go back to what the code of a late player starts with', async () => {
    slot.load('Cave')
    await world.tick(5)
    const b = await world.join('B', (player) => player.loader.slot('level', { initial: 'Tower' }).load('Tower'))
    await world.tick(LONG)
    for (const player of [a, b]) expect(player.look()).toEqual(CAVE)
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
