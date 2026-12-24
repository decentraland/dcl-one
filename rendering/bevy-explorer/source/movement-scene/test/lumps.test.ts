import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { afterEach, test } from 'node:test'
import { engine, Entity, GltfContainer, GltfNodeModifiers, Transform, Tween, TweenSequence } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { AIR_JUMP_COOLDOWN } from '../src/constants'
import { DUST_INTERVAL, POOL_SIZE, POOL_TICK, PUFF, RING } from '../src/locomotion-vfx'
import { Burst, burstsAtOnce, LUMP_LIFE, LUMP_MODEL, LUMP_SCALE, LUMP_SPEED, LumpPool } from '../src/lumps'
import { LumpEngine } from './lump-engine'
import { DT } from './player'
import { seeded } from './random'

const AT = Vector3.create(8, 1, 8)
const NORTH = Quaternion.Identity()
// the longest lived and largest lumps
const LARGEST = () => 1 - 1e-9

const made: Entity[] = []
afterEach(() => made.splice(0).forEach((lump) => engine.removeEntity(lump)))
function pool(size: number, random = seeded(1)): LumpPool {
  const lumps = new LumpPool(size, random)
  lumps.init()
  made.push(...lumps.lumps)
  return lumps
}

// A lump's whole flight as it is thrown: the phase the engine plays first and the ones the sequence holds.
const phasesOf = (lump: Entity) => [Tween.get(lump), ...TweenSequence.get(lump).sequence].map((tween) => {
  assert.equal(tween.mode?.$case, 'moveRotateScale', 'a phase moves and scales the lump at once')
  return { duration: tween.duration, easing: tween.easingFunction, ...(tween.mode as { moveRotateScale: any }).moveRotateScale }
})

test("the pool's lumps exist from the start, drawing nothing: the lit mesh, with no shadow and no collider", () => {
  const { lumps } = pool(3)
  assert.equal(lumps.length, 3)
  assert.ok(existsSync(LUMP_MODEL))
  for (const lump of lumps) {
    const { scale, parent } = Transform.get(lump)
    assert.deepEqual([scale.x, scale.y, scale.z], [0, 0, 0])
    assert.ok(!parent, 'in the world, not under the player')
    const { src, visibleMeshesCollisionMask, invisibleMeshesCollisionMask } = GltfContainer.get(lump)
    assert.deepEqual([src, visibleMeshesCollisionMask, invisibleMeshesCollisionMask], [LUMP_MODEL, 0, 0])
    assert.deepEqual(GltfNodeModifiers.get(lump).modifiers.map(({ path, castShadows }) => [path, castShadows]), [['', false]])
    assert.equal(Tween.getOrNull(lump), null)
  }
})

test('a lump grows, holds and shrinks to nothing along one line, each phase from where the last one ends', () => {
  for (const burst of [PUFF, RING]) {
    const lumps = pool(8 * burst.lumps)
    for (let i = 0; i < 8; i++) assert.equal(lumps.throw(burst, AT, Quaternion.fromEulerDegrees(0, 45 * i, 0)), burst.lumps)
    for (const lump of lumps.lumps) {
      const phases = phasesOf(lump)
      assert.equal(phases.length, 3)
      const life = phases.reduce((sum, p) => sum + p.duration, 0) / 1000
      assert.ok(life >= LUMP_LIFE.min - 1e-9 && life <= LUMP_LIFE.max + 1e-9, `${life} s`)
      const [grow, hold, shrink] = phases
      assert.equal(grow.scaleStart.x, 0)
      assert.equal(shrink.scaleEnd.x, 0, 'it shrinks away')
      assert.ok(grow.scaleEnd.x > hold.scaleEnd.x && hold.scaleEnd.x > 0)
      assert.ok(grow.scaleEnd.x <= LUMP_SCALE.max * burst.phases[0].size)
      phases.forEach((p, i) => {
        assert.equal(p.easing, 0)
        assert.deepEqual([p.rotationStart, p.rotationEnd], [NORTH, NORTH], 'every lump turned the same way')
        assert.deepEqual([p.scaleEnd.x, p.scaleEnd.x], [p.scaleEnd.y, p.scaleEnd.z])
        if (i > 0) assert.deepEqual([p.positionStart, p.scaleStart], [phases[i - 1].positionEnd, phases[i - 1].scaleEnd])
      })
      const flown = Vector3.distance(grow.positionStart, shrink.positionEnd)
      assert.ok(Math.abs(flown - LUMP_SPEED * life * burst.phases[2].reach) < 1e-6)
      // away from where it was thrown
      const out = Vector3.subtract(grow.positionStart, AT)
      const along = Vector3.subtract(shrink.positionEnd, AT)
      assert.ok(Vector3.length(Vector3.cross(out, along)) < 1e-6 && Vector3.dot(out, along) > 0)
    }
  }
})

test("the scene writes a lump's tween and its sequence once, as it is thrown, and the SDK plays the phases", async () => {
  const lumps = pool(PUFF.lumps, seeded(3))
  const engineSide = new LumpEngine(lumps.lumps)
  // the scene's own writes: the SDK's systems run outside `scene`
  let writes = 0
  const counted = [Tween, TweenSequence, Transform].map((component: any) => {
    const kept = { createOrReplace: component.createOrReplace, getMutable: component.getMutable }
    for (const name of ['createOrReplace', 'getMutable'] as const) {
      component[name] = (...args: unknown[]) => {
        if (counting) writes += 1
        return kept[name].apply(component, args as any)
      }
    }
    return () => Object.assign(component, kept)
  })
  let counting = false
  const scene = (act: () => void) => () => {
    counting = true
    act()
    counting = false
  }
  try {
    const played = new Map(lumps.lumps.map((lump) => [lump, new Set<unknown>()]))
    await engineSide.frame(DT, scene(() => {
      lumps.tick()
      assert.equal(lumps.throw(PUFF, AT, NORTH), PUFF.lumps)
    }))
    assert.equal(writes, 2 * PUFF.lumps, 'a tween and a sequence for each lump')
    writes = 0
    for (let i = 0; i < 60; i++) {
      for (const lump of lumps.lumps) played.get(lump)!.add(JSON.stringify(Tween.get(lump)))
      await engineSide.frame(DT, scene(() => lumps.tick()))
    }
    assert.equal(writes, 0, 'nothing on the ticks after it')
    for (const [lump, phases] of played) {
      assert.equal(phases.size, 3, 'all three phases played')
      assert.ok(engineSide.landed(lump))
      assert.equal(engineSide.drawn(lump).scale, 0)
    }
  } finally {
    counted.forEach((restore) => restore())
  }
})

test('a burst takes waiting lumps only: a pool throws no more than it has, and throws them again once they land', async () => {
  const lumps = pool(PUFF.lumps + 2)
  const engineSide = new LumpEngine(lumps.lumps)
  let thrown: number[] = []
  await engineSide.frame(DT, () => {
    lumps.tick()
    thrown = [1, 2, 3].map(() => lumps.throw(PUFF, AT, NORTH))
  })
  assert.deepEqual(thrown, [PUFF.lumps, 2, 0], 'a whole burst, the lumps left, and none')
  const entities = [...engine.getEntitiesWith(GltfContainer)].length
  for (let i = 0; i < 60; i++) await engineSide.frame(DT, () => lumps.tick())
  assert.equal(lumps.throw(PUFF, AT, NORTH), PUFF.lumps, 'the same lumps again')
  assert.equal([...engine.getEntitiesWith(GltfContainer)].length, entities, 'no new entity')
})

// A lump's life counts from the frame after its throw, so a long frame there cannot cut it short: every lump flies all
// its phases to their end before the pool throws it again, however long the frames.
test('a long frame after a burst cuts no lump short', async () => {
  const schedules = [0.1, 0.15, 0.2, 0.25].flatMap((long) => [1, 2, 3].map((at) => ({ long, at })))
  for (const { long, at } of schedules) {
    const lumps = pool(PUFF.lumps, seeded(5))
    const engineSide = new LumpEngine(lumps.lumps)
    let again = 0
    for (let i = 0; i < 60; i++) {
      await engineSide.frame(i === at ? long : DT, () => {
        const inAir = i === 0 ? [] : lumps.lumps.filter((lump) => !engineSide.landed(lump))
        const flights = inAir.map((lump) => JSON.stringify(Tween.get(lump)))
        lumps.tick()
        const thrown = lumps.throw(PUFF, AT, NORTH)
        if (i > 0) again += thrown
        inAir.forEach((lump, k) => assert.equal(JSON.stringify(Tween.get(lump)), flights[k],
          `a ${long * 1000} ms frame ${at} after the burst: a lump thrown again on tick ${i} while it was in the air`))
      })
    }
    assert.ok(again > 0, 'the lumps are thrown again once they land')
  }
})

// Every effect as often as its events allow at once, with the longest lived lumps: jumps, landings, steps and rings.
async function shortOf(size: number, tick: () => number): Promise<number> {
  const lumps = pool(size, LARGEST)
  const engineSide = new LumpEngine(lumps.lumps)
  const streams: { burst: Burst; interval: number; next: number }[] = [
    ...[1, 2, 3].map(() => ({ burst: PUFF, interval: DUST_INTERVAL, next: 0 })),
    { burst: RING, interval: AIR_JUMP_COOLDOWN, next: 0 },
  ]
  let short = 0
  for (let now = 0; now < 3;) {
    const dt = tick()
    await engineSide.frame(dt, () => {
      lumps.tick()
      for (const stream of streams) {
        if (now < stream.next) continue
        stream.next = now + stream.interval
        short += stream.burst.lumps - lumps.throw(stream.burst, AT, NORTH)
      }
    })
    now += dt
  }
  return short
}

test('the pool holds every lump of every effect at its shortest interval on ticks up to POOL_TICK', async () => {
  const random = seeded(2)
  for (const tick of [() => 1 / 60, () => POOL_TICK, () => 0.001 + (POOL_TICK - 0.001) * random()]) {
    assert.equal(await shortOf(POOL_SIZE, tick), 0)
  }
  assert.ok(await shortOf(Math.floor(POOL_SIZE / 2), () => POOL_TICK) > 0, 'half of it runs short')
})

test('burstsAtOnce covers a flight on its ticks: two ticks a phase past its life', () => {
  assert.equal(burstsAtOnce(3, 0.25, 0), Math.ceil(LUMP_LIFE.max / 0.25))
  assert.equal(burstsAtOnce(3, 0.25, 1 / 30), 2)
  assert.equal(burstsAtOnce(3, 0.25, 0.1), 4)
  assert.equal(burstsAtOnce(3, 0.25, 1 / 30, 0.1), 3)
})
