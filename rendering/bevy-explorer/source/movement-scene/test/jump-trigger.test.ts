import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AnimationParameters } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { JUMP_COYOTE_TIME } from '../src/constants'
import { noSlope } from '../src/slope'
import { DT, model, Player } from './player'

type JumpStart = { jumps: number; airTime: number }

// Walks off a ledge with no jump key: `air` ticks in the air, then the ground again. Each tick the animation
// parameters and the base layer are updated as the scene updates them; returns the ticks that start the Jump state.
function walkOff(air: number): JumpStart[] {
  const player = new Player()
  const parameters = new AnimationParameters()
  const animator = new Animator(CHARACTER_ANIMATOR)
  const starts: JumpStart[] = []
  const tick = (onGround: boolean) => {
    player.tick(onGround)
    const { params } = parameters.update(player.model(onGround), DT)
    const pose = animator.update(params, DT)
    if (pose.entered && pose.state === 'Jump') {
      starts.push({ jumps: Number(params.JumpCount), airTime: player.s.t0 - player.s.lastGroundedEnd })
    }
  }
  for (let i = 0; i < 60; i++) tick(true)
  for (let i = 0; i < air; i++) tick(false)
  for (let i = 0; i < 30; i++) tick(true)
  return starts
}

test('a walk off a ledge that falls past the coyote window starts the jump states once, as one jump', () => {
  const starts = walkOff(30)
  assert.equal(starts.length, 1)
  assert.equal(starts[0].jumps, 1)
  assert.ok(starts[0].airTime >= JUMP_COYOTE_TIME - 1e-6, `started ${starts[0].airTime} s into the fall`)
  assert.ok(starts[0].airTime < JUMP_COYOTE_TIME + DT, `started ${starts[0].airTime} s into the fall`)
})

test('a walk off that lands inside the coyote window starts no jump state', () => {
  assert.deepEqual(walkOff(Math.floor(JUMP_COYOTE_TIME / DT) - 2), [])
})

test('a push that launches the avatar off the ground ends the coyote time: a press after it is no ground jump', () => {
  const pressAfter = (pushed: boolean) => {
    const p = new Player()
    p.ticks(60, true)
    // the tick the push arrives still stands on the ground; the next is in the air
    p.tick(true, 1, noSlope(), pushed)
    p.tick(false, 1, noSlope(), pushed)
    p.press()
    p.tick(false, 1, noSlope(), pushed)
    return p.s
  }
  const walked = pressAfter(false)
  assert.ok(walked.launched, 'inside the coyote time, a press is a ground jump')
  const pushed = pressAfter(true)
  assert.ok(!pushed.launched, 'after a launching push, a press is no ground jump')
  assert.equal(pushed.jumpCount, 2, 'it is an air jump')
})

test('a bounce that gives the jumps back before the model counts the landing starts the jump state', () => {
  const bounce = (jumpsGivenBack: boolean) => {
    const parameters = new AnimationParameters()
    parameters.update(model(), DT)
    // a jump off the ground, and its fall onto the pad
    parameters.update(model({ grounded: false, jumpCount: 1, jumpStartHeight: 0, verticalSpeed: 4 }), DT)
    parameters.update(model({ grounded: false, jumpCount: 1, verticalSpeed: -6 }), DT)
    // the pad's impulse arrives first: the model never stands, and leaves the tick in the air with one jump
    return parameters.update(model({ grounded: false, jumpCount: 1, jumpsGivenBack }), DT).params
  }
  assert.equal(bounce(false).Jump, false, 'a count of one again is no new jump')
  const params = bounce(true)
  assert.equal(params.Jump, true)
  assert.equal(params.JumpCount, 1)
})
