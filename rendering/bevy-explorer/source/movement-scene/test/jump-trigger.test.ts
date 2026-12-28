import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AnimationParameters } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { JUMP_COYOTE_TIME } from '../src/constants'
import { noSlope } from '../src/slope'
import { DT, Player } from './player'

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

// A jump, then an air jump unless `single`, then the fall onto a pad whose impulse arrives `bounces` ticks in a row
// 0.5 m above it, before the model counts a landing; then an air jump. Returns the JumpCount of each jump state started.
function bounceOnPad(bounces: number, single = false): number[] {
  const p = new Player()
  const parameters = new AnimationParameters()
  const starts: number[] = []
  const tick = (onGround: boolean, pushLaunched = false) => {
    p.tick(onGround, 1, noSlope(), pushLaunched)
    const { params } = parameters.update(p.model(onGround), DT)
    if (params.Jump) starts.push(Number(params.JumpCount))
  }
  const press = () => { p.press(); tick(false); p.release() }
  for (let i = 0; i < 30; i++) tick(true)
  p.press(); tick(true); p.release()
  for (let i = 0; i < 20; i++) tick(false)
  if (!single) press()
  for (let i = 0; i < 60; i++) tick(false)
  for (let i = 0; i < bounces; i++) { p.impulse(0.5); tick(false, true) }
  for (let i = 0; i < 20; i++) tick(false)
  press()
  return starts
}

test('a bounce that comes before the landing starts the jump state, and the next air jump the double jump', () => {
  assert.deepEqual(bounceOnPad(1, true), [1, 1, 2], 'after a jump onto the pad')
  assert.deepEqual(bounceOnPad(1), [1, 2, 1, 2], 'after a double jump onto the pad')
})

test('impulses that give the jumps back on consecutive ticks start one jump state', () => {
  assert.deepEqual(bounceOnPad(3), [1, 2, 1, 2])
})

test('an impulse near the ground while the player\'s own jump rises starts no second jump state', () => {
  const p = new Player()
  const parameters = new AnimationParameters()
  const starts: number[] = []
  const tick = (onGround: boolean, pushLaunched = false) => {
    p.tick(onGround, 1, noSlope(), pushLaunched)
    const { params } = parameters.update(p.model(onGround), DT)
    if (params.Jump) starts.push(Number(params.JumpCount))
  }
  for (let i = 0; i < 30; i++) tick(true)
  p.press(); tick(true); p.release()
  for (let i = 0; i < 5; i++) tick(false)
  p.impulse(0.5); tick(false, true)
  for (let i = 0; i < 5; i++) tick(false)
  assert.deepEqual(starts, [1])
})
