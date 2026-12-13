import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from '@dcl/sdk/math'
import { GROUNDED_ANGLE, PLAYER_COLLIDER_RADIUS } from '../src/constants'
import { GroundHit } from '../src/ground'
import { landingReply } from '../src/vertical'

const STEP = 1 / 60
const cosOf = (degrees: number) => Math.cos(degrees * Math.PI / 180)
const CANOPY = cosOf(22) // a parasol's canopy

// The capsule cast's hit on a face whose normal has y `normalY`, `gap` m under the capsule.
const hitAt = (gap: number, normalY = CANOPY): GroundHit =>
  ({ length: PLAYER_COLLIDER_RADIUS + gap, normal: Vector3.create(Math.sqrt(1 - normalY * normalY), normalY, 0) })

test('a fall that would pass the walkable ground under the avatar in the next step reaches it and goes no further', () => {
  // 10 m/s down, 5 cm above the face
  const vy = landingReply(-10, hitAt(0.05), 0, STEP)
  assert.ok(Math.abs(vy * STEP + 0.05) < 1e-9, `${vy}`)
})

test('a fall whose reply carries a push\'s part reaches the ground as a whole', () => {
  // a fall at 15.76 m/s less a legacy push's 1.8 m/s still up, 0.4 m above the face, in a 1/30 s step
  const vy = landingReply(-15.76 + 1.8, hitAt(0.4), 0, 1 / 30)
  assert.ok(Math.abs(vy / 30 + 0.4) < 1e-9, `${vy}`)
})

test('a fall that does not reach the ground in the next step goes out whole', () => {
  assert.equal(landingReply(-10, hitAt(0.5), 0, STEP), -10)
})

test('a fall onto ground just walkable is cut, onto a face too steep to stand on it goes out whole', () => {
  assert.ok(landingReply(-10, hitAt(0.05, cosOf(GROUNDED_ANGLE - 0.5)), 0, STEP) > -10)
  assert.equal(landingReply(-10, hitAt(0.05, cosOf(GROUNDED_ANGLE + 0.5)), 0, STEP), -10)
})

test('on a steep face the slide down it goes out whole', () => {
  assert.equal(landingReply(-10, hitAt(0.05), 60, STEP), -10)
})

test('a rise, and a fall with no ground under it, go out whole', () => {
  assert.equal(landingReply(5, hitAt(0.05), 0, STEP), 5)
  assert.equal(landingReply(-10, undefined, 0, STEP), -10)
})

test('on or in the ground the fall stops', () => {
  assert.ok(landingReply(-10, hitAt(0, 1), 0, STEP) === 0)
  assert.ok(landingReply(-10, hitAt(-0.01, 1), 0, STEP) === 0)
})
