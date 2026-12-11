import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GlideProp, initialVState, placeModel, vadvance } from '../src/vertical'
import { DT, Player } from './player'

const NEVER = initialVState().airLaunchT

// The engine places the player (a scene's movePlayerTo with no duration) with its feet at `feetY`, over the ground the
// casts find at `ground` (0: none in range, the cast reporting the feet's height over y 0). The placement tick holds
// the grounded state from before the move (`held`) and runs no gravity, as the scene runs it (src/vertical.ts,
// updateVerticalVelocity).
function place(player: Player, feetY: number, ground: number, held: boolean) {
  player.s.ground = ground
  placeModel(player.s, feetY)
  vadvance(player.s, false, false, held, true, DT)
}

// The player standing on the ground, then placed 100 m up, where the casts find no ground.
function placedFromTheGround(): Player {
  const player = new Player()
  player.ticks(30, true)
  place(player, 100, 0, true)
  return player
}

// The player rising in a jump off the ground at y 0, then placed at y 101 over ground at y 99.5, which the casts find.
function placedInAJump(): Player {
  const player = new Player()
  player.ticks(30, true)
  player.press()
  player.tick(true)
  player.ticks(5, false)
  player.release()
  place(player, 101, 99.5, false)
  return player
}

test('placed in the air from the ground, the model is where the avatar was placed', () => {
  assert.equal(placedFromTheGround().s.y, 100)
})

test('placed in the air from the ground, the player can air-jump once past the coyote window', () => {
  const player = placedFromTheGround()
  player.ticks(20, false)
  player.press()
  player.tick(false)
  assert.notEqual(player.s.airLaunchT, NEVER, 'the air jump is taken')
})

test('placed in the air from the ground, the player can open the glider after the air jump', () => {
  const player = placedFromTheGround()
  player.ticks(20, false)
  player.press()
  player.tick(false)
  player.release()
  player.ticks(36, false)
  player.press()
  player.ticks(30, false)
  assert.equal(player.s.prop, GlideProp.GLIDING)
})

test('placed during a jump over higher ground, the model is where the avatar was placed', () => {
  const player = placedInAJump()
  // the placement tick's step goes on rising from there
  assert.ok(player.s.y > 101 && player.s.y < 101.2, `model height ${player.s.y}`)
})

test('placed during a jump over higher ground, the player can air-jump', () => {
  const player = placedInAJump()
  // past the air jump's cooldown from the jump's press
  player.ticks(15, false)
  assert.ok(player.s.y > 99.5, 'still above the ground')
  player.press()
  player.tick(false)
  assert.notEqual(player.s.airLaunchT, NEVER, 'the air jump is taken')
})
