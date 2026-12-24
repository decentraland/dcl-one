import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { afterEach, test } from 'node:test'
import { EasingFunction, engine, Entity, GltfContainer, GltfNodeModifiers, Transform, Tween, TweenSequence } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { AIR_JUMP_COOLDOWN } from '../src/constants'
import { DUST_INTERVAL, LocomotionVfx, POOL_SIZE, POOL_TICK, PUFF, RING } from '../src/locomotion-vfx'
import { Burst, burstsAtOnce, LUMP_LIFE, LUMP_MODEL, LUMP_SCALE, LUMP_SPEED, LumpPool, phaseTimes } from '../src/lumps'
import { REFERENCE } from './fixtures/reference-vfx'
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

// The phases of a lump's flight as it is thrown, without the last tween, which does not play.
const phasesOf = (lump: Entity) => [Tween.get(lump), ...TweenSequence.get(lump).sequence].filter((t) => t.playing !== false).map((tween) => {
  const mode = tween.mode
  if (mode?.$case !== 'moveRotateScale') assert.fail('a phase moves and scales the lump at once')
  const { positionStart, positionEnd, rotationStart, rotationEnd, scaleStart, scaleEnd } = mode.moveRotateScale
  assert.ok(positionStart && positionEnd && rotationStart && rotationEnd && scaleStart && scaleEnd, 'both ends of each part set')
  return {
    duration: tween.duration, easing: tween.easingFunction,
    positionStart, positionEnd, rotationStart, rotationEnd, scaleStart, scaleEnd,
  }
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
    for (let i = 0; i < 8; i++) assert.equal(lumps.throw(burst, AT, Quaternion.fromEulerDegrees(0, 45 * i, 0), DT), burst.lumps)
    for (const lump of lumps.lumps) {
      const phases = phasesOf(lump)
      assert.equal(phases.length, 3)
      const flown = Vector3.distance(phases[0].positionStart, phases[2].positionEnd)
      const life = flown / (LUMP_SPEED * burst.phases[2].reach)
      phaseTimes(burst.phases, life, DT).forEach((time, i) => assert.ok(Math.abs(phases[i].duration - time * 1000) < 0.01))
      assert.ok(life >= LUMP_LIFE.min - 1e-9 && life <= LUMP_LIFE.max + 1e-9, `${life} s`)
      const [grow, hold, shrink] = phases
      assert.equal(grow.scaleStart.x, 0)
      assert.equal(shrink.scaleEnd.x, 0, 'it shrinks away')
      assert.ok(grow.scaleEnd.x > hold.scaleEnd.x && hold.scaleEnd.x > 0)
      assert.ok(grow.scaleEnd.x <= LUMP_SCALE.max * burst.phases[0].size)
      phases.forEach((p, i) => {
        assert.equal(p.easing, EasingFunction.EF_LINEAR)
        assert.deepEqual([p.rotationStart, p.rotationEnd], [NORTH, NORTH], 'every lump turned the same way')
        assert.deepEqual([p.scaleEnd.x, p.scaleEnd.x], [p.scaleEnd.y, p.scaleEnd.z])
        if (i > 0) assert.deepEqual([p.positionStart, p.scaleStart], [phases[i - 1].positionEnd, phases[i - 1].scaleEnd])
      })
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
      assert.equal(lumps.throw(PUFF, AT, NORTH, DT), PUFF.lumps)
    }))
    assert.equal(writes, 2 * PUFF.lumps, 'a tween and a sequence for each lump')
    writes = 0
    for (let i = 0; i < 60; i++) {
      for (const lump of lumps.lumps) if (Tween.has(lump)) played.get(lump)!.add(JSON.stringify(Tween.get(lump)))
      await engineSide.frame(DT, scene(() => lumps.tick()))
    }
    assert.equal(writes, 0, 'nothing on the ticks after it')
    for (const [lump, phases] of played) {
      assert.equal(phases.size, 4, 'all three phases played, then the tween that ends the flight')
      assert.ok(engineSide.landed(lump))
      assert.equal(engineSide.drawn(lump).scale, 0)
    }
  } finally {
    counted.forEach((restore) => restore())
  }
})

test("a landed lump keeps no tween, so the SDK's tween system no longer visits it", async () => {
  const lumps = pool(PUFF.lumps, seeded(4))
  const engineSide = new LumpEngine(lumps.lumps)
  await engineSide.frame(DT, () => lumps.throw(PUFF, AT, NORTH, DT))
  for (let i = 0; i < 60; i++) await engineSide.frame(DT, () => lumps.tick())
  for (const lump of lumps.lumps) {
    assert.equal(engineSide.drawn(lump).scale, 0)
    assert.deepEqual([Tween.has(lump), TweenSequence.has(lump)], [false, false])
    assert.deepEqual(Transform.get(lump).scale, Vector3.Zero(), 'still drawing nothing')
  }
  assert.equal([...engine.getEntitiesWith(Tween)].length, 0)
})

test('a burst takes waiting lumps only: a pool throws no more than it has, and throws them again once they land', async () => {
  const lumps = pool(PUFF.lumps + 2)
  const engineSide = new LumpEngine(lumps.lumps)
  let thrown: number[] = []
  await engineSide.frame(DT, () => {
    lumps.tick()
    thrown = [1, 2, 3].map(() => lumps.throw(PUFF, AT, NORTH, DT))
  })
  assert.deepEqual(thrown, [PUFF.lumps, 2, 0], 'a whole burst, the lumps left, and none')
  const entities = [...engine.getEntitiesWith(GltfContainer)].length
  for (let i = 0; i < 60; i++) await engineSide.frame(DT, () => lumps.tick())
  assert.equal(lumps.throw(PUFF, AT, NORTH, DT), PUFF.lumps, 'the same lumps again')
  assert.equal([...engine.getEntitiesWith(GltfContainer)].length, entities, 'no new entity')
})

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
        const thrown = lumps.throw(PUFF, AT, NORTH, DT)
        if (i > 0) again += thrown
        inAir.forEach((lump, k) => assert.equal(JSON.stringify(Tween.get(lump)), flights[k],
          `a ${long * 1000} ms frame ${at} after the burst: a lump thrown again on tick ${i} while it was in the air`))
      })
    }
    assert.ok(again > 0, 'the lumps are thrown again once they land')
  }
})

// How long a lump shows on frames of `dt()` s when it is thrown for frames of `frame` s. `share`: where its life lies
// between the shortest and the longest.
async function shown(burst: Burst, share: number, frame: number, dt = () => frame): Promise<number> {
  const lumps = pool(1, () => share)
  const engineSide = new LumpEngine(lumps.lumps)
  await engineSide.frame(dt(), () => lumps.throw(burst, AT, NORTH, frame))
  let time = 0
  do {
    const d = dt()
    await engineSide.frame(d)
    time += d
  } while (engineSide.drawn(lumps.lumps[0]).scale > 0)
  return time
}

// A flight of three phases takes at least 5 frames, so a shorter life shows for 5 frames.
test('a lump shows for as long as the life it draws, at 60 and at 30 fps', async () => {
  const [min, max] = REFERENCE.dust.lifetime
  const random = seeded(6)
  for (const burst of [PUFF, RING]) {
    for (const [fps, mean] of [[60, 0.004], [30, 0.015]] as const) {
      const frame = 1 / fps
      const over: number[] = []
      for (let share = 0.01; share < 1; share += 0.02) {
        const life = min + (max - min) * share
        const time = await shown(burst, share, frame)
        assert.ok(Math.abs(time - Math.max(life, 5 * frame)) <= frame / 2 + 1e-9, `${fps} fps: a life of ${life} s shows ${time} s`)
        over.push(time - life)
        // frames a fifth longer or shorter than the one it is thrown for
        const uneven = await shown(burst, share, frame, () => frame * (0.8 + 0.4 * random()))
        assert.ok(Math.abs(uneven - Math.max(life, 5 * frame)) <= 2 * frame, `${fps} fps, uneven: ${life} s shows ${uneven} s`)
      }
      const average = over.reduce((a, b) => a + b, 0) / over.length
      assert.ok(Math.abs(average) < mean, `${fps} fps: ${average} s longer than the lives on average`)
    }
  }
})

test('a long frame on the throw leaves the lumps their lives, and moves only where the burst starts', async () => {
  const speed = 10
  for (const [event, burst] of [['jump', PUFF], ['airJump', RING]] as const) {
    for (const long of [1 / 30, 0.05, 0.1]) {
      for (let share = 0.01; share < 1; share += 0.07) {
        const lumps = pool(burst.lumps, () => share)
        const engineSide = new LumpEngine(lumps.lumps)
        const player = { position: AT, rotation: NORTH, velocity: Vector3.create(speed, 0, 0), frame: DT }
        const starts: Vector3[] = []
        const vfx = new LocomotionVfx({
          tick: () => lumps.tick(),
          throw: (thrown, at, facing, frame) => {
            starts.push(Vector3.clone(at))
            return lumps.throw(thrown, at, facing, frame)
          },
        }, { sole: () => Vector3.Zero(), landing: () => Vector3.Zero() }, () => player)
        const none = { jump: false, airJump: false, landing: false }
        let now = 0
        const frame = async (dt: number, events = none) => {
          player.frame = dt
          await engineSide.frame(dt, () => vfx.update(now, events, []))
          now += dt
        }
        for (let i = 0; i < 10; i++) await frame(DT)
        await frame(long, { ...none, [event]: true })
        const at = `${event}, a ${(long * 1000).toFixed()} ms frame on the throw`
        assert.equal(starts.length, 1, at)
        assert.ok(Math.abs(starts[0].x - AT.x - speed * long) < 1e-6, `${at}: starts ${starts[0].x - AT.x} m on`)
        let time = 0
        do {
          await frame(DT)
          time += DT
        } while (lumps.lumps.some((lump) => engineSide.drawn(lump).scale > 0))
        const life = LUMP_LIFE.min + (LUMP_LIFE.max - LUMP_LIFE.min) * share
        assert.ok(Math.abs(time - life) <= DT / 2 + 1e-9, `${at}: a life of ${life.toFixed(3)} s shows ${time.toFixed(3)} s`)
      }
    }
  }
})

test('a tick ahead of the frame that plays a phase takes back no lump in the air', async () => {
  for (let late = 1; late <= 24; late++) {
    const lumps = pool(PUFF.lumps, seeded(5))
    const engineSide = new LumpEngine(lumps.lumps)
    let again = 0
    const act = (i: string) => () => {
      const inAir = lumps.lumps.filter((lump) => Tween.has(lump) && !engineSide.landed(lump))
      const flights = inAir.map((lump) => JSON.stringify(Tween.get(lump)))
      lumps.tick()
      again += lumps.throw(PUFF, AT, NORTH, DT)
      inAir.forEach((lump, k) => assert.equal(JSON.stringify(Tween.get(lump)), flights[k],
        `${i} of a run with a tick ahead after frame ${late}: a lump thrown again while it was in the air`))
    }
    for (let i = 0; i < 60; i++) {
      await engineSide.frame(DT, act(`frame ${i}`))
      if (i === late) await engineSide.lateTick(DT, act('the tick ahead'))
    }
    assert.ok(again > 2 * PUFF.lumps, 'the lumps are thrown again once they land')
  }
})

// every effect as often as its events allow, all at once, with the longest lived lumps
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
        short += stream.burst.lumps - lumps.throw(stream.burst, AT, NORTH, dt)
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

test('burstsAtOnce covers a flight on its ticks: two ticks a phase past its life, and one to read its end', () => {
  assert.equal(burstsAtOnce(3, 0.25, 0), Math.ceil(LUMP_LIFE.max / 0.25))
  assert.equal(burstsAtOnce(3, 0.25, 1 / 30), 3)
  assert.equal(burstsAtOnce(3, 0.25, 0.1), 4)
  assert.equal(burstsAtOnce(3, 0.25, 1 / 30, 0.3), 4)
})
