import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from '@dcl/sdk/math'
import { arriveLegacy, handOver, legacyHoldsGravity, legacyLaunches, resetLegacy, stepLegacy } from '../src/legacy-push'
import { initParameters } from '../src/parameters'

// the default locomotion: the glider sinks at 1 m/s
initParameters(undefined, undefined)

const up = (y: number) => Vector3.create(0, y, 0)

// Height the legacy pushes move the player over `seconds` in the air at `fps`, an impulse `impulse` on the first tick
// and a steady force `force` throughout, from a model at rest
function rise(fps: number, seconds: number, impulse: Vector3 | undefined, force: Vector3 | undefined, gliding = false): number {
  resetLegacy()
  const h = 1 / fps
  const model = { vy: 0, vg: 0, ve: 0, jumpCount: 2 }
  let y = 0
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    arriveLegacy(i === 0 ? impulse : undefined, force)
    handOver(model, 10)
    y += stepLegacy(h, false, gliding).y * h
  }
  return y
}

test('a legacy impulse fades at 1.5/s, the same height at any frame rate', () => {
  // 25 * (1 - e^-1.5) / 1.5 over 1 s, gravity being the model's
  const exact = 25 * (1 - Math.exp(-1.5)) / 1.5
  for (const fps of [20, 30, 60, 144]) assert.ok(Math.abs(rise(fps, 1, up(25), undefined) - exact) < 1e-6, `${fps} fps`)
})

test('a legacy impulse is capped at 50 m/s as a whole vector', () => {
  resetLegacy()
  arriveLegacy(Vector3.create(60, 0, 80), undefined)
  const v = stepLegacy(1e-6, false, false)
  assert.ok(Math.abs(Math.hypot(v.x, v.z) - 50) < 1e-3)
  assert.ok(Math.abs(v.x / v.z - 0.75) < 1e-6)
})

test('a legacy force of 4g climbs at the speed of its first tick, 0.6 m/s, at any frame rate', () => {
  for (const fps of [30, 60, 144]) {
    const y = rise(fps, 2, undefined, up(40))
    assert.ok(Math.abs(y - 0.6 * 2) < 0.05, `${fps} fps: ${y}`)
  }
})

test('a legacy force between g and 4g holds the player, drifting as the fixed tick steps around 0, at any frame rate', () => {
  // 30 N climbs about 0.2 m/s, 11 N sinks about 0.29 m/s
  for (const fps of [30, 60, 144]) {
    assert.ok(Math.abs(rise(fps, 4, undefined, up(30)) / 4 - 0.2) < 0.03, `30 N at ${fps} fps`)
    assert.ok(Math.abs(rise(fps, 4, undefined, up(11)) / 4 + 0.29) < 0.03, `11 N at ${fps} fps`)
  }
})

test('a legacy force over 4g climbs at F - 4g, with no fade', () => {
  // 0.8 m/s at the first tick (F - g over a tick), then 0.2 m/s more at each tick (F - 4g): 99 ticks moved in 2 s
  const exact = 0.02 * (0.8 * 99 + 0.2 * 98 * 99 / 2)
  for (const fps of [30, 60, 144]) {
    const y = rise(fps, 2, undefined, up(50))
    assert.ok(Math.abs(y - exact) < 0.05, `${fps} fps: ${y}`)
  }
})

test('gliding, a legacy force is 1.5 times as strong and the fall stops at the sink speed', () => {
  // 8 N gliding = 12 N: held, drifting down slowly; with none the glide's sink speed (1 m/s)
  assert.ok(Math.abs(rise(60, 4, undefined, up(8), true) / 4 + 0.2) < 0.1)
  assert.ok(Math.abs(rise(60, 4, undefined, up(1e-6), true) / 4 + 1) < 0.1)
})

test('an upward legacy impulse stops the fall and gives the jumps back near the ground', () => {
  resetLegacy()
  const model = { vy: -12, vg: -12, ve: -1, jumpCount: 2 }
  arriveLegacy(up(6), undefined)
  assert.ok(legacyLaunches(false))
  handOver(model, 0.5)
  assert.deepEqual(model, { vy: 0, vg: 0, ve: 0, jumpCount: 0 })
  const high = { vy: -12, vg: -12, ve: 0, jumpCount: 2 }
  arriveLegacy(up(6), undefined)
  handOver(high, 5)
  assert.equal(high.jumpCount, 2)
})

test('a legacy force takes the vertical speed from the model, and gives the fall back once it ends', () => {
  resetLegacy()
  const model = { vy: -5, vg: -5, ve: 1, jumpCount: 1 }
  arriveLegacy(undefined, up(5))
  assert.ok(legacyHoldsGravity())
  handOver(model, 10)
  assert.deepEqual(model, { vy: 0, vg: 0, ve: 0, jumpCount: 1 })
  stepLegacy(0.11, false, false)
  arriveLegacy(undefined, undefined)
  assert.ok(!legacyHoldsGravity())
  handOver(model, 10)
  // -4 m/s taken, and 5 fixed ticks of (5 - 10) m/s² in 0.11 s
  assert.ok(Math.abs(model.vy + 4.5) < 1e-6, `${model.vy}`)
  assert.equal(model.vg, model.vy)
})

// Travel of the legacy pushes over `seconds` on the ground at `fps`, an impulse `impulse` on the first tick and a steady
// force `force` throughout
function onGround(fps: number, seconds: number, impulse: Vector3 | undefined, force: Vector3 | undefined): Vector3 {
  resetLegacy()
  const h = 1 / fps
  const model = { vy: 0, vg: 0, ve: 0, jumpCount: 0 }
  const travel = Vector3.Zero()
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    arriveLegacy(i === 0 ? impulse : undefined, force)
    handOver(model, 0)
    Vector3.addToRef(travel, Vector3.scale(stepLegacy(h, true, false), h), travel)
  }
  return travel
}

test('on the ground a legacy impulse fades at 5.5/s and loses its vertical part, at any frame rate', () => {
  const exact = 10 * (1 - Math.exp(-5.5)) / 5.5
  for (const fps of [30, 60, 144]) {
    const travel = onGround(fps, 1, Vector3.create(10, 5, 0), undefined)
    assert.ok(Math.abs(travel.x - exact) < 1e-6, `${fps} fps: ${travel.x}`)
    assert.equal(travel.y, 0)
  }
})

test('on the ground a legacy force under g leaves the player standing', () => {
  for (const fps of [30, 60, 144]) assert.equal(onGround(fps, 1, undefined, up(5)).y, 0, `${fps} fps`)
})

test('a reset drops every legacy push and the fixed tick starts again', () => {
  // a force half a fixed tick in, an impulse, then a reset: nothing carries on, and a fresh force steps from a whole tick
  resetLegacy()
  const model = { vy: 0, vg: 0, ve: 0, jumpCount: 0 }
  arriveLegacy(Vector3.create(5, 5, 5), up(50))
  handOver(model, 10)
  stepLegacy(0.01, false, false)
  resetLegacy()
  assert.ok(!legacyHoldsGravity())
  assert.ok(!legacyLaunches(false))
  assert.deepEqual(stepLegacy(0.1, false, false), Vector3.Zero())
  assert.equal(rise(50, 0.1, undefined, up(50)), (() => { resetLegacy(); return rise(50, 0.1, undefined, up(50)) })())
})
