import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, Entity, ParticleSystem, PBParticleSystem_PlaybackState } from '@dcl/sdk/ecs'
import { Color4 } from '@dcl/sdk/math'
import {
  BurstEmitters, DUST, FOOT_DUST, FootDust, JOG_DUST, LocomotionVfx, RING, RUN_DUST,
} from '../src/locomotion-vfx'
import type { GetWorldTimeResponse as WorldTime } from '~system/Runtime'
import { SkyTint, skyTint, TINT_POLL, TINT_STEP } from '../src/sky-tint'

const HOUR = 3600
// Rec. 709 luma of an sRGB colour
const luma = (c: Color4) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b
// how much redder than blue
const warmth = (c: Color4) => c.r / c.b
// the hours from `from` to `to`, every quarter of an hour
const hours = (from: number, to: number) => Array.from({ length: (to - from) * 4 + 1 }, (_, i) => from + i / 4)
const near = (a: Color4, b: readonly number[], what: string) => {
  for (const [i, x] of [a.r, a.g, a.b].entries()) assert.ok(Math.abs(x - b[i]) < 1e-9, `${what}: ${[a.r, a.g, a.b]}`)
  assert.equal(a.a, 1)
}
// a time the engine sent: the player's clock
const clock = (seconds: number): WorldTime => ({ seconds, locked: false, speed: 12, followsClock: true })
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('at the hours it is fitted at, the tint is the fitted one, and noon is white', () => {
  near(skyTint(0), [0.73, 0.74, 0.82], '00:00')
  near(skyTint(6.5 * HOUR), [1, 0.92, 0.7], '06:30')
  near(skyTint(12 * HOUR), [1, 1, 1], '12:00')
  near(skyTint(18.5 * HOUR), [1, 0.83, 0.81], '18:30')
  assert.deepEqual(skyTint(-12 * HOUR), skyTint(12 * HOUR), 'any whole number of days on')
  assert.deepEqual(skyTint(36 * HOUR), skyTint(12 * HOUR))
})

test('each fitted tint holds over the hours around its own, and between them the tint is linear', () => {
  const night = [0.73, 0.74, 0.82]
  const sunrise = [1, 0.92, 0.7]
  const noon = [1, 1, 1]
  const sunset = [1, 0.83, 0.81]
  const holds: [number, number, number[]][] = [
    [0, 4.08, night], [5.4, 6.96, sunrise], [9.6, 14.88, noon], [17.88, 19.2, sunset], [20.52, 24, night],
  ]
  for (const [i, [from, to, tint]] of holds.entries()) {
    for (const h of [from, (from + to) / 2, to]) near(skyTint(h * HOUR), tint, `${h} h`)
    if (i === 0) continue
    const [, before, last] = holds[i - 1]
    for (const f of [0.25, 0.5, 0.75]) {
      const h = before + (from - before) * f
      near(skyTint(h * HOUR), tint.map((x, c) => last[c] + (x - last[c]) * f), `${h} h`)
    }
  }
})

test('night is about three quarters as bright as day and bluer; sunrise and sunset are warmer than noon; no channel is above 1', () => {
  const darkestDay = Math.min(...hours(10, 14).map((h) => luma(skyTint(h * HOUR))))
  for (const h of [...hours(21, 24), ...hours(0, 3)]) {
    const c = skyTint(h * HOUR)
    assert.ok(luma(c) < 0.8 * darkestDay && luma(c) > 0.7 * darkestDay, `${h} h: ${luma(c).toFixed(2)} against day ${darkestDay.toFixed(2)}`)
    assert.ok(c.b > c.r && c.b > c.g, `${h} h is bluish`)
  }
  const noon = skyTint(12 * HOUR)
  for (const h of [6.5, 18.5]) {
    const c = skyTint(h * HOUR)
    assert.ok(warmth(c) > 1.2 * warmth(noon), `${h} h: red over blue ${warmth(c).toFixed(2)} against ${warmth(noon).toFixed(2)}`)
  }
  // the engine clamps a particle's colour at 1, so a channel above it would brighten nothing
  for (const h of hours(0, 24)) {
    const c = skyTint(h * HOUR)
    assert.ok(Math.max(c.r, c.g, c.b) <= 1, `${h} h`)
  }
})

// The scene's effects, as index.ts makes them, tinted through LocomotionVfx.tint by a SkyTint that reads a sky whose
// time the test sets.
class Sky {
  time: WorldTime = clock(12 * HOUR)
  tints: Color4[] = []
  // the effects' emitters, all of them
  readonly entities: Entity[]
  readonly dust = new BurstEmitters(DUST)
  readonly tint: SkyTint

  constructor() {
    const before = new Set([...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity))
    const ring = new BurstEmitters(RING)
    const feet = new FootDust()
    this.dust.init(engine.PlayerEntity)
    ring.init(engine.PlayerEntity)
    feet.init()
    const vfx = new LocomotionVfx(this.dust, ring, feet)
    this.entities = [...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity).filter((e) => !before.has(e))
    this.tint = new SkyTint(async () => this.time, (tint) => {
      this.tints.push(tint)
      vfx.tint(tint)
    })
  }

  // a tick at `now`, and the read it starts answered
  async tick(now: number) {
    this.tint.update(now)
    await settle()
  }
}

test("a change of the sky's time reaches every dust and ring emitter, which keep their playback; a time in the same step writes nothing", async () => {
  const sky = new Sky()
  // the dust's and the ring's pools, and each foot's for each gait
  assert.equal(sky.entities.length, DUST.poolSize + RING.poolSize + 2 * (FOOT_DUST.poolSize + JOG_DUST.poolSize + RUN_DUST.poolSize))
  const tinted = (tint: Color4) => {
    for (const entity of sky.entities) {
      const { initialColor } = ParticleSystem.get(entity)
      assert.deepEqual(initialColor, { start: tint, end: tint })
    }
  }
  await sky.tick(0)
  tinted(skyTint(12 * HOUR))

  // a burst plays: the night that falls on it leaves it playing, and the waiting emitters stopped
  sky.dust.burst(0.5)
  const playing = sky.entities.filter((e) => ParticleSystem.get(e).playbackState === PBParticleSystem_PlaybackState.PS_PLAYING)
  assert.equal(playing.length, 1)
  sky.time = clock(0)
  await sky.tick(TINT_POLL)
  tinted(skyTint(0))
  for (const entity of sky.entities) {
    assert.equal(ParticleSystem.get(entity).playbackState, playing.includes(entity)
      ? PBParticleSystem_PlaybackState.PS_PLAYING : PBParticleSystem_PlaybackState.PS_STOPPED)
  }

  // a time within the step changes nothing; one in the next step tints again
  sky.time = clock(TINT_STEP - 1)
  await sky.tick(2 * TINT_POLL)
  assert.equal(sky.tints.length, 2, 'the same step')
  sky.time = clock(18.5 * HOUR)
  await sky.tick(3 * TINT_POLL)
  assert.equal(sky.tints.length, 3)
  tinted(skyTint(18.5 * HOUR))
  assert.notDeepEqual(skyTint(18.5 * HOUR), skyTint(0))
})

// A SkyTint whose reads the test answers one by one.
class Reads {
  reads = 0
  tints: Color4[] = []
  errors: unknown[] = []
  answer: ((time: WorldTime) => void) | undefined
  fail: ((error: Error) => void) | undefined
  readonly tint = new SkyTint(() => {
    this.reads += 1
    return new Promise<WorldTime>((resolve, reject) => {
      this.answer = resolve
      this.fail = reject
    })
  }, (t) => this.tints.push(t), (error) => this.errors.push(error))
}

test('the sky is read once a TINT_POLL, one read at a time', async () => {
  const sky = new Reads()
  sky.tint.update(0)
  sky.tint.update(5 * TINT_POLL)
  assert.equal(sky.reads, 1, 'one read in flight')
  sky.answer!(clock(0))
  await settle()
  assert.deepEqual(sky.tints, [skyTint(0)])
  sky.tint.update(5.5 * TINT_POLL)
  assert.equal(sky.reads, 2)
  sky.answer!(clock(12 * HOUR))
  await settle()
  assert.equal(sky.tints.length, 2)
  // the last read is answered, but a TINT_POLL has not passed since it started
  sky.tint.update(6 * TINT_POLL)
  sky.tint.update(6.49 * TINT_POLL)
  assert.equal(sky.reads, 2, 'not yet a TINT_POLL since the last read')
  sky.tint.update(6.5 * TINT_POLL)
  assert.equal(sky.reads, 3)
})

test("until the engine sends the sky's time, a read changes nothing: no midnight flash on a day's start", async () => {
  const sky = new Reads()
  // the scene's own time before the engine sends one
  sky.tint.update(0)
  sky.answer!({ seconds: 0, locked: false, speed: 0, followsClock: false })
  await settle()
  sky.tint.update(TINT_POLL)
  sky.answer!({ seconds: 0 })
  await settle()
  assert.deepEqual(sky.tints, [])
  sky.tint.update(2 * TINT_POLL)
  sky.answer!(clock(12 * HOUR))
  await settle()
  assert.deepEqual(sky.tints, [skyTint(12 * HOUR)])
})

test("a midnight the engine sent is tinted, by any one thing that tells it from the scene's own time", async () => {
  const sent: [string, WorldTime][] = [
    ['`/time 0 0 --force`: the stopped clock sets the sky', { seconds: 0, locked: false, speed: 0, followsClock: true }],
    ['a scene holds the sky at midnight, the clock stopped', { seconds: 0, locked: true, speed: 0, followsClock: false }],
    ['a scene that does not hold the sky sets midnight, the clock running', { seconds: 0, locked: false, speed: 12, followsClock: false }],
  ]
  for (const [what, time] of sent) {
    const sky = new Reads()
    sky.tint.update(0)
    sky.answer!(time)
    await settle()
    assert.deepEqual(sky.tints, [skyTint(0)], what)
  }
})

test('a read or a tint that fails is logged, leaves the tint, and is tried again at the next read', async () => {
  const sky = new Reads()
  sky.tint.update(0)
  sky.fail!(new Error('no time'))
  await settle()
  assert.equal(sky.errors.length, 1)
  sky.tint.update(TINT_POLL)
  assert.equal(sky.reads, 2, 'a failed read is read again')
  sky.answer!(clock(0))
  await settle()
  assert.equal(sky.tints.length, 1)

  // a read that throws before it gives a promise
  const errors: unknown[] = []
  let reads = 0
  const throwing = new SkyTint(() => {
    reads += 1
    throw new Error('no runtime')
  }, () => assert.fail('no tint'), (error) => errors.push(error))
  throwing.update(0)
  await settle()
  throwing.update(TINT_POLL)
  await settle()
  assert.equal(reads, 2, 'it does not hold the reading')
  assert.equal(errors.length, 2)

  // a tint that throws: the same step is tinted again at the next read
  const applied: Color4[] = []
  const failing: unknown[] = []
  let broken = true
  const flaky = new SkyTint(async () => clock(0), (tint) => {
    if (broken) throw new Error('no emitters')
    applied.push(tint)
  }, (error) => failing.push(error))
  flaky.update(0)
  await settle()
  assert.equal(failing.length, 1)
  broken = false
  flaky.update(TINT_POLL)
  await settle()
  assert.deepEqual(applied, [skyTint(0)])
})
