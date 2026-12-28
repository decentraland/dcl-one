import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AnimationParameters } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { beginTick } from '../src/clock'
import { GLIDE_FALL_SPEED, GLIDE_MIN_GROUND_DISTANCE } from '../src/constants'
import { noSlope, Slope } from '../src/slope'
import { expectSlide, GlideProp, slideResync, verticalTick } from '../src/vertical'
import { DT, nextSlopeFacingX, on, Player } from './player'

// The player with its animation: after each tick the animation parameters and the base layer update from the model's
// state and the steep face the tick found, as the scene updates them.
class AnimatedPlayer extends Player {
  readonly parameters = new AnimationParameters()
  readonly animator = new Animator(CHARACTER_ANIMATOR)

  override tick(onGround: boolean, frames = 1, slope: Slope = noSlope(), pushLaunched = false) {
    super.tick(onGround, frames, slope, pushLaunched)
    this.animate(onGround, slope)
  }

  animate(onGround: boolean, slope: Slope) {
    this.animator.update(this.parameters.update(this.model(onGround, { slope }), DT).params, DT)
  }
}

// A jump, an air jump, then the key pressed and held until the glider has glided for a while in the air, as the scene
// drives the model (src/vertical.ts): the ground the capsule cast finds and the ground the ray finds under the centre
// are far below.
function gliding(): AnimatedPlayer {
  const p = new AnimatedPlayer()
  p.ticks(30, true)
  p.press()
  p.tick(true)
  p.ticks(5, false)
  p.release()
  p.ticks(18, false)
  p.press()
  p.tick(false)
  p.release()
  p.ticks(36, false)
  p.press()
  p.ticks(90, false)
  assert.equal(p.s.prop, GlideProp.GLIDING, 'the glider is open')
  assert.equal(p.animator.state, 'Gliding Loop', 'the glide pose plays')
  return p
}

// One tick of the glide as the scene runs it on the steep face `slope` (src/vertical.ts, applyJumpAndGravity), the key
// held unless `pressed` says otherwise: the slide's resync from what the avatar moved at over the last tick, the tick,
// the reply the scene records, and the animation's update. Returns the vertical reply, and the vertical speed
// collide-and-slide moves the avatar at down the face with it (expectSlide).
function sceneTick(p: AnimatedPlayer, slope: Slope, pressed = true): { reply: number, moved: number } {
  beginTick(DT, DT)
  p.s.launched = false
  p.s.airLaunched = false
  slideResync(p.s, slope, Number.isNaN(p.s.slid) ? p.s.vy : p.s.slid)
  const reply = verticalTick(p.s, 0, false, false, pressed, false, false, DT, DT, slope)
  expectSlide(p.s, slope, p.s.sx, reply, p.s.sz)
  p.animate(false, slope)
  return { reply, moved: p.s.slid }
}

test('the glider stays open while the capsule cast finds a face beside the body: its height counts from the ray under the centre', () => {
  // the Genesis Plaza tree: the capsule cast's first hit is the cone at the feet's height, the ray finds it 0.7 m down
  const p = gliding()
  for (let i = 0; i < 60; i++) {
    p.s.ground = p.s.y
    p.s.glideGround = p.s.y - 0.7
    p.tick(false)
  }
  assert.equal(p.s.prop, GlideProp.GLIDING)
})

test('the glider closes within GLIDE_MIN_GROUND_DISTANCE above what the ray finds under the centre', () => {
  const p = gliding()
  p.s.glideGround = p.s.y - GLIDE_MIN_GROUND_DISTANCE * 2
  p.tick(false)
  assert.equal(p.s.prop, GlideProp.GLIDING, 'above it, open')
  p.s.glideGround = p.s.y - GLIDE_MIN_GROUND_DISTANCE / 2
  p.tick(false)
  assert.equal(p.s.prop, GlideProp.CLOSING, 'within it, closing')
})

test('a glide onto a steep face goes on down it at the sink speed: no slide, nothing sent along the face, no stun', () => {
  const p = gliding()
  const face = noSlope()
  for (let i = 0; i < 120; i++) {
    // the cone's 72 degrees, as the scene finds it each tick: the avatar moves down it
    nextSlopeFacingX(face, 72, 2)
    const { reply } = sceneTick(p, face)
    assert.equal(p.s.prop, GlideProp.GLIDING, `tick ${i}: the glider is open`)
    assert.ok(Math.abs(reply + GLIDE_FALL_SPEED) < 0.05, `tick ${i}: ${reply} m/s down`)
    assert.deepEqual([p.s.sx, p.s.sz, p.s.press], [0, 0, 0], `tick ${i}: nothing along the face`)
    assert.ok(!(p.s.stunEndT > p.s.t0), `tick ${i}: no stun`)
    assert.equal(p.animator.state, 'Gliding Loop', `tick ${i}: the glide pose plays on`)
  }
})

test('the glider closed on a steep face slides down it from the sink speed', () => {
  const p = gliding()
  const face = noSlope()
  for (let i = 0; i < 30; i++) {
    nextSlopeFacingX(face, 72, 2)
    sceneTick(p, face)
  }
  let moved = 0
  for (let i = 0; i < 60; i++) {
    nextSlopeFacingX(face, 72, 2)
    moved = sceneTick(p, face, false).moved
  }
  assert.notEqual(p.s.prop, GlideProp.GLIDING)
  assert.ok(moved < -GLIDE_FALL_SPEED - 5, `${moved} m/s down the face 1 s after the release`)
  assert.ok(p.s.sx !== 0, 'the slide goes along the face')
})

test('stuck on a steep face, the glider closes as on the ground', () => {
  const p = gliding()
  const stuck = on(72, true)
  sceneTick(p, stuck)
  sceneTick(p, stuck)
  assert.equal(p.s.prop, GlideProp.CLOSING)
})
