import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GROUNDED_ANGLE } from '../src/constants'
import { landingReply } from '../src/vertical'

const STEP = 1 / 60
const cosOf = (degrees: number) => Math.cos(degrees * Math.PI / 180)
const CANOPY = cosOf(22) // a parasol's canopy

test('a fall that would pass the walkable ground under the avatar in the next step reaches it and goes no further', () => {
  // 10 m/s down, 5 cm above the face
  const vy = landingReply(-10, 0.05, CANOPY, 0, STEP)
  assert.ok(Math.abs(vy * STEP + 0.05) < 1e-9, `${vy}`)
})

test('a fall that does not reach the ground in the next step goes out whole', () => {
  assert.equal(landingReply(-10, 0.5, CANOPY, 0, STEP), -10)
})

test('a fall onto ground just walkable is cut, onto a face too steep to stand on it goes out whole', () => {
  assert.ok(landingReply(-10, 0.05, cosOf(GROUNDED_ANGLE - 0.5), 0, STEP) > -10)
  assert.equal(landingReply(-10, 0.05, cosOf(GROUNDED_ANGLE + 0.5), 0, STEP), -10)
})

test('on a steep face the slide down it goes out whole', () => {
  assert.equal(landingReply(-10, 0.05, CANOPY, 60, STEP), -10)
})

test('a rise, and a fall with no ground under it, go out whole', () => {
  assert.equal(landingReply(5, 0.05, CANOPY, 0, STEP), 5)
  assert.equal(landingReply(-10, Infinity, 0, 0, STEP), -10)
})

test('on or in the ground the fall stops', () => {
  assert.ok(landingReply(-10, 0, 1, 0, STEP) === 0)
  assert.ok(landingReply(-10, -0.01, 1, 0, STEP) === 0)
})
