import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GLIDE_MIN_GROUND_DISTANCE } from '../src/constants'
import { GlideProp } from '../src/vertical'
import { on, Player } from './player'

// A jump, an air jump, then the key pressed and held until the glider has glided for a while, high in the air with
// nothing under the centre.
function gliding(): Player {
  const player = new Player()
  player.s.y = 50
  player.ticks(30, true)
  player.press()
  player.tick(true)
  player.ticks(5, false)
  player.release()
  player.ticks(18, false)
  player.press()
  player.tick(false)
  player.release()
  player.ticks(36, false)
  player.press()
  player.ticks(90, false)
  assert.equal(player.s.prop, GlideProp.GLIDING, 'the glider is open')
  return player
}

test('a wall the capsule brushes beside the avatar does not close the glider', () => {
  const player = gliding()
  for (let i = 0; i < 30; i++) {
    // the capsule's cast finds the wall at the feet; the ray under the centre finds nothing in range
    player.s.ground = player.s.y
    player.tick(false)
  }
  assert.equal(player.s.prop, GlideProp.GLIDING)
})

test('the glider opens beside a wall', () => {
  const player = new Player()
  player.s.y = 50
  player.ticks(30, true)
  player.press()
  player.tick(true)
  player.ticks(5, false)
  player.release()
  player.ticks(18, false)
  player.press()
  player.tick(false)
  player.release()
  player.ticks(36, false)
  player.press()
  for (let i = 0; i < 30; i++) {
    player.s.ground = player.s.y
    player.tick(false)
  }
  assert.notEqual(player.s.prop, GlideProp.CLOSED)
})

test('ground under the centre within the least height closes the glider', () => {
  const player = gliding()
  player.s.glideGround = player.s.y - GLIDE_MIN_GROUND_DISTANCE / 2
  player.tick(false)
  assert.equal(player.s.prop, GlideProp.CLOSING)
})

test('a steep face the avatar reaches still closes the glider', () => {
  const player = gliding()
  player.tick(false, 1, on(60))
  assert.equal(player.s.prop, GlideProp.CLOSING)
})
