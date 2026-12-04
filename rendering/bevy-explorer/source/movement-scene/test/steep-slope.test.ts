import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from '@dcl/sdk/math'
import { beginTick } from '../src/clock'
import { GRAVITY, JUMP_COYOTE_TIME, STUCK_PRESS_SPEED } from '../src/constants'
import { GroundHit, steepContactAngle } from '../src/ground'
import { initParameters } from '../src/parameters'
import { nextSlope, noSlope, Slope } from '../src/slope'
import { GlideProp, initialVState, slideResync, verticalTick, VState } from '../src/vertical'
import { DT, Player } from './player'

const G = -GRAVITY.y
const R = 0.3 // the capsule's radius
const rad = (deg: number) => deg * Math.PI / 180

// A face `deg` degrees from the horizontal, facing up and +x.
const face = (deg: number) => Vector3.create(Math.sin(rad(deg)), Math.cos(rad(deg)), 0)
// The capsule cast's hit `gap` under the capsule, and the ray's hit `depth` under the bottom sphere's centre.
const capsule = (deg: number, gap = 0.01): GroundHit => ({ length: R + gap, normal: face(deg) })
const ray = (deg: number, depth: number): GroundHit => ({ length: depth, normal: face(deg) })
// how far under the bottom sphere's centre the ray meets a plane face the capsule rests on
const under = (deg: number, gap = 0.01) => gap + R / Math.cos(rad(deg))

// A slope as the scene finds it, having been on the face for a while: sliding, or stuck.
function on(angle: number, stuck = false): Slope {
  const s = noSlope()
  nextSlope(s, angle, 5)
  nextSlope(s, angle, stuck ? 0 : 5)
  return s
}
// The tick the avatar first rests on the face.
function reaching(angle: number): Slope {
  const s = noSlope()
  nextSlope(s, angle, 5)
  return s
}

test('the capsule rests on a steep face where the ray from the centre finds that face or one as steep, or nothing out of its reach', () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9
  assert.ok(near(steepContactAngle(capsule(85), ray(85, under(85))), 85))
  assert.ok(near(steepContactAngle(capsule(60), ray(60, under(60))), 60))
  assert.ok(near(steepContactAngle(capsule(47), ray(47, under(47))), 47))
  // a groove: the capsule touches one face, the centre is over the other
  assert.ok(near(steepContactAngle(capsule(60), ray(85, 0.5)), 60))
  // a face so steep that it passes under the centre beyond the ray's reach
  assert.ok(near(steepContactAngle(capsule(88), undefined), 88))
})

test('walkable ground, an overhang, a face out of reach and the edge of a step or a ledge are no steep face', () => {
  assert.equal(steepContactAngle(capsule(30), ray(30, under(30))), 0, 'walkable')
  assert.equal(steepContactAngle(capsule(46), ray(46, under(46))), 0, 'walkable at 46 degrees')
  assert.equal(steepContactAngle(capsule(30), ray(60, 1)), 0, 'walkable, over a steep face')
  assert.equal(steepContactAngle({ length: R, normal: Vector3.create(0.9, -0.44, 0) }, undefined), 0, 'an overhang')
  assert.equal(steepContactAngle(capsule(85, 0.2), ray(85, under(85, 0.2))), 0, 'beyond grounded reach')
  assert.equal(steepContactAngle(undefined, ray(0, 1)), 0, 'no capsule hit')
  // the capsule's rim on the edge of a step, the tread below under the centre: the hit's normal is the capsule's
  // surface at the corner
  assert.equal(steepContactAngle(capsule(60), ray(0, 0.3)), 0, 'the edge of a step down')
  assert.equal(steepContactAngle(capsule(85), ray(0, 0.4)), 0, 'the edge of a step down, the centre further out')
  // the centre on a tread while the capsule grazes the corner of the riser behind
  assert.equal(steepContactAngle(capsule(80, 0), ray(0, R)), 0, 'a riser behind')
  // the edge of a ledge with nothing under the centre in reach, where a face that steep would be
  assert.equal(steepContactAngle(capsule(60), undefined), 0, 'the edge of a ledge')
  assert.equal(steepContactAngle(capsule(85), undefined), 0, 'the edge of a ledge, the centre further out')
})

test('the avatar is stuck on a steep face it stays on without moving, and the slide pose is for faces from 80 degrees', () => {
  const s = noSlope()
  nextSlope(s, 85, 0)
  assert.deepEqual(s, { angle: 85, entered: true, stuck: false, sliding: true }, 'the tick it reaches the face')
  nextSlope(s, 85, 0.1)
  assert.deepEqual(s, { angle: 85, entered: false, stuck: true, sliding: true })
  nextSlope(s, 85, STUCK_PRESS_SPEED)
  assert.equal(s.stuck, false, 'the press down the face moves it fast enough to slide again')
  nextSlope(s, 79, 5)
  assert.deepEqual(s, { angle: 79, entered: false, stuck: false, sliding: false })
  nextSlope(s, 0, 0)
  assert.deepEqual(s, { angle: 0, entered: false, stuck: false, sliding: false })
})

// The avatar sliding down a face of `angle` degrees from rest, at `fps`: each tick the scene takes the speed the avatar
// moved at, steps the model and replies, and collide-and-slide moves the avatar along the face at the part of the
// reply's vertical speed that the face leaves. Returns the speed along the face after `seconds`.
function slideSpeed(angle: number, fps: number, seconds: number, held = 1): number {
  initParameters(undefined, undefined)
  const dt = 1 / fps
  const s: VState = initialVState()
  const slope = noSlope()
  const sin2 = Math.sin(rad(angle)) ** 2
  let actual = 0
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    beginTick(dt, dt)
    nextSlope(slope, angle, 5)
    slideResync(s, slope, actual)
    // a face that holds the avatar back moves it at `held` of what it would
    actual = verticalTick(s, 0, false, false, false, false, false, dt, dt, slope) * sin2 * held
  }
  return -actual / Math.sin(rad(angle))
}

test('the slide down a steep face speeds up at g along the face, at any frame rate', () => {
  for (const angle of [50, 60, 85]) {
    for (const fps of [30, 60, 144]) {
      // the speed the avatar moved at over the last frame, which ends 1 s after the slide began
      const v = slideSpeed(angle, fps, 1)
      assert.ok(Math.abs(v - G * (1 - 0.5 / fps)) < 1e-6, `${angle} degrees at ${fps} fps: ${v} m/s after 1 s`)
    }
  }
})

test('the model takes the speed the avatar slides at, so a slide the faces hold back gathers no speed', () => {
  const v = slideSpeed(85, 60, 1, 0.5)
  assert.ok(v < G * 0.05, `${v} m/s after 1 s at half the speed asked`)
  // the first tick on the face turns the fall down the face at its speed
  const s = initialVState()
  Object.assign(s, { vy: -10, vg: -10 })
  slideResync(s, reaching(60), -1)
  assert.ok(Math.abs(s.vy + 10 * Math.sin(rad(60))) < 1e-9, `${s.vy}`)
})

test('stuck on a steep face, the fall speed does not build up, and the reply presses down the face', () => {
  initParameters(undefined, undefined)
  beginTick(DT, DT)
  const p = new Player()
  p.ticks(30, true)
  for (let i = 0; i < 30; i++) p.tick(false, 1, on(85))
  assert.ok(p.s.vy < -2, 'sliding')
  for (let i = 0; i < 60; i++) p.tick(false, 1, on(85, true))
  assert.equal(p.s.vy, 0)
  assert.equal(p.s.jumpCount, 0)
  const reply = verticalTick(p.s, 0, false, false, false, false, false, DT, DT, on(85, true))
  assert.ok(Math.abs(reply + STUCK_PRESS_SPEED / Math.sin(rad(85))) < 1e-9, `${reply}`)
})

test('stuck on a steep face, a press jumps from the ground', () => {
  const p = new Player()
  p.ticks(30, true)
  const jump = new Player()
  jump.ticks(30, true)
  jump.press()
  jump.tick(true)
  assert.ok(jump.s.launched)

  for (let i = 0; i < Math.ceil(JUMP_COYOTE_TIME / DT) + 10; i++) p.tick(false, 1, on(85))
  assert.equal(p.s.jumpCount, 1, 'sliding past the coyote time is in the air')
  const sliding = new Player()
  Object.assign(sliding.s, p.s)
  sliding.press()
  sliding.tick(false, 1, on(85))
  assert.ok(!sliding.s.launched && sliding.s.airLaunchT > sliding.s.t, 'sliding, a press is an air jump')
  p.tick(false, 1, on(85, true))
  p.press()
  p.tick(false, 1, on(85, true))
  assert.ok(p.s.launched, 'a jump from the ground')
  assert.equal(p.s.vy, jump.s.vy)
  assert.equal(p.s.jumpCount, 1)
})

test('sliding down a steep face, or stuck there, the glider does not open', () => {
  // in the air: a jump, then an air jump, falling with the key pressed and held
  const fall = (slope?: Slope) => {
    const p = new Player()
    p.ticks(30, true)
    p.press()
    p.tick(true)
    p.release()
    p.ticks(30, false)
    p.press()
    p.tick(false)
    p.release()
    p.ticks(60, false)
    p.press()
    p.ticks(40, false, slope)
    return p
  }
  assert.equal(fall().s.prop, GlideProp.GLIDING, 'in the air the glider opens')
  assert.equal(fall(on(85)).s.prop, GlideProp.CLOSED)
  assert.equal(fall(on(85, true)).s.prop, GlideProp.CLOSED, 'nor stuck')
})

test('a slide that reaches the ground lands there with no stun, however far it slid', () => {
  const p = new Player()
  p.ticks(30, true)
  p.tick(false, 1, reaching(85))
  for (let i = 0; i < 150; i++) p.tick(false, 1, on(85))
  assert.ok(p.s.y < -10, `slid ${-p.s.y} m`)
  p.tick(true)
  assert.equal(p.s.vy, 0)
  assert.equal(p.s.jumpCount, 0)
  assert.equal(p.s.stunEndT < p.s.t0, true, 'no stun')

  // a fall of more than 8 m that reaches a steep face stuns there
  const q = new Player()
  q.ticks(30, true)
  q.ticks(90, false)
  q.tick(false, 1, reaching(85))
  assert.ok(q.s.stunEndT > q.s.t0, 'stunned')
})
