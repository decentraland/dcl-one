// The movement effects' lumps against the reference client's numbers (fixtures/reference-vfx.ts): how many a burst
// throws, how large, how fast, for how long and which way, and how close the phases of a lump's flight keep to the
// curves of its size and its speed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from '@dcl/sdk/math'
import { DUST_INTERVAL, PUFF, RING } from '../src/locomotion-vfx'
import { Burst, LUMP_LIFE, LUMP_SCALE, LUMP_SPEED } from '../src/lumps'
import { Key, REFERENCE } from './fixtures/reference-vfx'
import { seeded } from './random'

const EFFECTS = [['dust', PUFF, REFERENCE.dust.code], ['ring', RING, REFERENCE.airJumpRing.code]] as const
const near = (a: number, b: number, within: number, what: string) =>
  assert.ok(Math.abs(a - b) <= within, `${what}: ${a} against the reference's ${b}`)

// A curve through its keys: a cubic between two by their values and slopes, flat past the last.
function curve(keys: readonly Key[], t: number): number {
  const i = keys.findIndex(([time]) => time >= t)
  if (i === -1) return keys[keys.length - 1][1]
  if (i === 0) return keys[0][1]
  const [[a, p, , out], [b, q, into]] = [keys[i - 1], keys[i]]
  const d = b - a
  const u = (t - a) / d
  return (2 * u ** 3 - 3 * u ** 2 + 1) * p + (u ** 3 - 2 * u ** 2 + u) * out * d
    + (3 * u ** 2 - 2 * u ** 3) * q + (u ** 3 - u ** 2) * into * d
}
// how far a lump flies by `t`, in lives at a speed of 1
function flown(keys: readonly Key[], t: number): number {
  const N = 2000
  return Array.from({ length: N }, (_, i) => curve(keys, (t * (i + 0.5)) / N)).reduce((a, b) => a + b, 0) * (t / N)
}
// a value of the flight at `t`, linear within its phase
function phased(burst: Burst, of: 'size' | 'reach', t: number): number {
  const ends = [{ until: 0, size: 0, reach: 0 }, ...burst.phases]
  const i = Math.max(1, ends.findIndex(({ until }) => until >= t))
  const [a, b] = [ends[i - 1], ends[i]]
  return a[of] + ((b[of] - a[of]) * (t - a.until)) / (b.until - a.until)
}

test("a burst throws as many lumps as the reference's, as large, as fast and for as long", () => {
  for (const [name, burst, code] of EFFECTS) {
    assert.equal(burst.lumps, code.count, name)
    assert.deepEqual([LUMP_LIFE.min, LUMP_LIFE.max], code.lifetime)
    assert.deepEqual([LUMP_SCALE.min, LUMP_SCALE.max], code.size)
    assert.equal(LUMP_SPEED, code.speed)
  }
  assert.equal(DUST_INTERVAL, REFERENCE.dust.code.interval)
})

test("a lump's phases end where the reference's curves have their keys, at the size and the way flown the curves give there", () => {
  for (const [name, burst, { sizeCurve, speedCurve }] of EFFECTS) {
    const ends = [sizeCurve[1][0], speedCurve[1][0], 1]
    assert.equal(burst.phases.length, ends.length)
    burst.phases.forEach(({ until, size, reach }, i) => {
      near(until, ends[i], 0.001, `${name}, phase ${i}'s end`)
      near(size, curve(sizeCurve, ends[i]), 0.001, `${name}, the size at phase ${i}'s end`)
      near(reach, flown(speedCurve, ends[i]), 0.001, `${name}, the way flown at phase ${i}'s end`)
    })
  }
})

// Straight lines between the keys leave the curves a little: the size by at most 0.14 of a lump's (as it grows, within a
// frame or two), and the way flown by at most 0.17 of a life at LUMP_SPEED, 0.1 m for the longest lived lump, as it stops.
test("between its phases' ends a lump keeps close to the curves", () => {
  for (const [name, burst, { sizeCurve, speedCurve }] of EFFECTS) {
    const peak = sizeCurve[1][1]
    for (let t = 0.02; t < 1; t += 0.02) {
      near(phased(burst, 'size', t) / peak, curve(sizeCurve, t) / peak, 0.14, `${name}, the size at ${t.toFixed(2)}`)
      near(phased(burst, 'reach', t), flown(speedCurve, t), 0.17, `${name}, the way flown at ${t.toFixed(2)}`)
    }
  }
})

test("the lumps start and fly where the reference's do: the dust from a ball over an arc behind and to the right, the ring level all round", () => {
  const random = seeded(7)
  const draws = (burst: Burst) => Array.from({ length: 4000 }, () => ({ d: burst.direction(random), start: burst.start(random) }))
  const { radius, arc } = REFERENCE.dust.code
  const dust = draws(PUFF)
  for (const { d, start } of dust) {
    near(Vector3.length(d), 1, 1e-6, 'a unit vector')
    assert.ok(start >= 0 && start <= radius + 0.001)
    // the turn from straight behind towards the right
    const turn = Math.atan2(d.x, -d.z)
    assert.ok(turn >= -1e-9 && turn <= arc + 1e-9, `${turn}`)
  }
  near(dust.filter(({ d }) => d.y > 0).length / dust.length, 0.5, 0.03, 'as many up as down')
  near(dust.filter(({ d }) => Math.abs(d.y) < 0.5).length / dust.length, 0.5, 0.03, 'evenly over the ball')
  // half of a ball's volume lies past this share of its radius
  near(dust.filter(({ start }) => start > radius * 0.5 ** (1 / 3)).length / dust.length, 0.5, 0.03, 'from anywhere in it')
  const quarters = [0, 0, 0, 0]
  for (const { d, start } of draws(RING)) {
    near(Vector3.length(d), 1, 1e-6, 'a unit vector')
    assert.equal(d.y, 0)
    near(start, REFERENCE.airJumpRing.code.radius, 1e-6, "the ring's radius")
    quarters[(d.x > 0 ? 1 : 0) + (d.z > 0 ? 2 : 0)] += 1 / 4000
  }
  for (const share of quarters) near(share, 0.25, 0.03, 'all round')
})
