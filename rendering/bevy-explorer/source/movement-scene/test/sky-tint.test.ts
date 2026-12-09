import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, Entity, ParticleSystem, PBParticleSystem_PlaybackState } from '@dcl/sdk/ecs'
import { Color4 } from '@dcl/sdk/math'
import { BurstEmitters, DUST, FootDust, RING } from '../src/locomotion-vfx'
import { SkyTint, skyTint, TINT_POLL, TINT_STEP } from '../src/sky-tint'

const HOUR = 3600
// Rec. 709 luma of an sRGB colour
const luma = (c: Color4) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b
// how much redder than blue
const warmth = (c: Color4) => c.r / c.b
// the hours from `from` to `to`, every quarter of an hour
const hours = (from: number, to: number) => Array.from({ length: (to - from) * 4 + 1 }, (_, i) => from + i / 4)

test('the tint is white at noon, the light the sheets are baked for, and night is far darker than day, and bluer', () => {
  assert.deepEqual(skyTint(12 * HOUR), Color4.White())
  const day = hours(10, 14).map((h) => skyTint(h * HOUR))
  const night = [...hours(21, 24), ...hours(0, 3)].map((h) => skyTint(h * HOUR))
  const darkestDay = Math.min(...day.map(luma))
  const brightestNight = Math.max(...night.map(luma))
  assert.ok(brightestNight < 0.35 * darkestDay, `night ${brightestNight.toFixed(2)} against day ${darkestDay.toFixed(2)}`)
  for (const c of night) assert.ok(c.b > c.r && c.b > c.g, 'moonlight is blue')
  assert.deepEqual(skyTint(-12 * HOUR), skyTint(12 * HOUR), 'any whole number of days on')
  assert.deepEqual(skyTint(36 * HOUR), skyTint(12 * HOUR))
})

test('sunset and sunrise are warmer than noon, and dimmer', () => {
  const noon = skyTint(12 * HOUR)
  for (const at of [6.5, 18.5]) {
    const c = skyTint(at * HOUR)
    assert.ok(warmth(c) > 1.5 * warmth(noon), `${at} h: red over blue ${warmth(c).toFixed(2)} against ${warmth(noon).toFixed(2)}`)
    assert.ok(luma(c) < 0.6 * luma(noon), `${at} h is dimmer than noon`)
  }
})

// The scene's effects with a sky whose time the test sets, read as index.ts reads it.
class Sky {
  seconds = 12 * HOUR
  reads = 0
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
    this.entities = [...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity).filter((e) => !before.has(e))
    this.tint = new SkyTint(async () => {
      this.reads += 1
      return this.seconds
    }, (tint) => {
      this.tints.push(tint)
      this.dust.tint(tint)
      ring.tint(tint)
      feet.tint(tint)
    })
  }

  // a tick at `now`, and the read it starts answered
  async tick(now: number) {
    this.tint.update(now)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test("a change of the sky's time reaches every dust and ring emitter, which keep their playback; a time in the same step writes nothing", async () => {
  const sky = new Sky()
  assert.ok(sky.entities.length >= DUST.poolSize + RING.poolSize + 12, `${sky.entities.length} emitters`)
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
  sky.seconds = 0
  await sky.tick(TINT_POLL)
  tinted(skyTint(0))
  for (const entity of sky.entities) {
    assert.equal(ParticleSystem.get(entity).playbackState, playing.includes(entity)
      ? PBParticleSystem_PlaybackState.PS_PLAYING : PBParticleSystem_PlaybackState.PS_STOPPED)
  }

  // a time within the step changes nothing; one in the next step tints again
  sky.seconds = TINT_STEP - 1
  await sky.tick(2 * TINT_POLL)
  assert.equal(sky.tints.length, 2, 'the same step')
  sky.seconds = 18.5 * HOUR
  await sky.tick(3 * TINT_POLL)
  assert.equal(sky.tints.length, 3)
  tinted(skyTint(18.5 * HOUR))
  assert.notDeepEqual(skyTint(18.5 * HOUR), skyTint(0))
})

test('the sky is read once a TINT_POLL, one read at a time, and a failed read leaves the tint', async () => {
  let reads = 0
  let answer: ((seconds: number) => void) | undefined
  let fail: (() => void) | undefined
  const tints: Color4[] = []
  const tint = new SkyTint(() => {
    reads += 1
    return new Promise<number>((resolve, reject) => {
      answer = resolve
      fail = () => reject(new Error('no time'))
    })
  }, (t) => tints.push(t))
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  tint.update(0)
  tint.update(5 * TINT_POLL)
  assert.equal(reads, 1, 'one read in flight')
  answer!(0)
  await settle()
  assert.deepEqual(tints, [skyTint(0)])
  tint.update(5.5 * TINT_POLL)
  assert.equal(reads, 2)
  tint.update(6 * TINT_POLL)
  assert.equal(reads, 2, 'not yet a TINT_POLL since the last read')
  fail!()
  await settle()
  tint.update(6.5 * TINT_POLL)
  assert.equal(reads, 3, 'a failed read is read again')
  assert.equal(tints.length, 1, 'the tint stays')
})
