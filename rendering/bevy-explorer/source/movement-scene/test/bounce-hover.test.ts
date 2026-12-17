import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AnimationParameters } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { AIR_JUMP_HOVER_TIME } from '../src/constants'
import { noSlope } from '../src/slope'
import { DT, Player } from './player'

// An impulse that gives the jumps back while an air jump holds the height cancels that air jump, as a landing does:
// it never launches, the press is spent, and the next air jump launches and plays the double jump.
test('a bounce during an air jump hover cancels it, and the next air jump plays the double jump', () => {
  const p = new Player()
  const parameters = new AnimationParameters(() => 0)
  const animator = new Animator(CHARACTER_ANIMATOR)
  let launches = 0
  let doubleJumps = 0
  const tick = (onGround: boolean, pushLaunched = false) => {
    p.tick(onGround, 1, noSlope(), pushLaunched)
    if (p.s.airLaunched) launches++
    const { params } = parameters.update(p.model(onGround), DT)
    const pose = animator.update(params, DT)
    if (pose.entered && pose.state === 'Double Jump') doubleJumps++
  }
  const press = () => { p.press(); tick(false); p.release() }

  for (let i = 0; i < 30; i++) tick(true)
  p.press(); tick(true); p.release()
  for (let i = 0; i < 24; i++) tick(false)
  press() // the air jump: its press starts the Double Jump state and the hover
  assert.equal(doubleJumps, 1)
  for (let i = 0; i < 3; i++) tick(false) // inside the hover
  p.impulse(0.5)
  assert.equal(p.s.jumpCount, 0, 'the impulse gives the jumps back')
  tick(false, true)
  for (let i = 0; i < Math.ceil(AIR_JUMP_HOVER_TIME / DT) + 10; i++) tick(false)
  assert.equal(launches, 0, 'the cancelled air jump never launches')
  for (let i = 0; i < 20; i++) tick(false)
  press() // the next air jump
  for (let i = 0; i < Math.ceil(AIR_JUMP_HOVER_TIME / DT) + 5; i++) tick(false)
  assert.equal(launches, 1, 'the next air jump launches')
  assert.equal(doubleJumps, 2, 'and plays the double jump')
})
