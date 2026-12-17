import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from '@dcl/sdk/math'
import { AnimationParameters } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { arriveLegacy, handOver, resetLegacy } from '../src/legacy-push'
import { DT, Player } from './player'

// A jump and its air jump, then a bounce: an upward legacy impulse near the ground (a trampoline) before the avatar
// lands, which gives the jumps back. The air jump after the bounce starts the Double Jump state, as the first one did.
// Each tick hands the legacy pushes to the model before its steps, as the scene does (src/vertical.ts).
test('an air jump after a bounce that gives the jumps back plays the double jump', () => {
  resetLegacy()
  const player = new Player()
  const parameters = new AnimationParameters(() => 0)
  const animator = new Animator(CHARACTER_ANIMATOR)
  const airJumps: boolean[] = [] // per air jump launched: whether its press started the Double Jump state
  let pressedSince: boolean | undefined
  const tick = (onGround: boolean, impulse?: Vector3) => {
    arriveLegacy(impulse, undefined)
    handOver(player.s, impulse === undefined ? 10 : 0.5)
    player.tick(onGround)
    const { params } = parameters.update(player.model(onGround), DT)
    const pose = animator.update(params, DT)
    if (pose.entered && pose.state === 'Double Jump') pressedSince = true
    if (player.s.airLaunched) {
      airJumps.push(pressedSince === true)
      pressedSince = undefined
    }
  }
  const press = () => {
    player.press()
    tick(false)
    player.release()
  }

  for (let i = 0; i < 30; i++) tick(true)
  player.press()
  tick(true)
  player.release()
  for (let i = 0; i < 24; i++) tick(false)
  press() // the air jump, 0.4 s after the jump
  for (let i = 0; i < 30; i++) tick(false)
  tick(false, Vector3.create(0, 12, 0)) // the bounce, before the avatar lands
  for (let i = 0; i < 40; i++) tick(false)
  press() // the air jump after the bounce
  for (let i = 0; i < 30; i++) tick(false)

  assert.deepEqual(airJumps, [true, true])
})
