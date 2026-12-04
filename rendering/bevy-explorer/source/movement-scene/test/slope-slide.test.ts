import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  animationGrounded, AnimationParameters, LocomotionClip, nextSlideBlend, PlayedClip, SLIDE_ANGLE, SLIDE_FADE, slopeContact,
} from '../src/animation-parameters'
import { Animator, Pose } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { GlideProp } from '../src/glide-prop'

const ANIM = 'assets/animations/'
const DT = 1 / 60

// One tick of what the scene knows about the ground: the angle of a steep face the capsule rests on (0: none), whether
// the model stands on the ground, the distance moved over the tick (m) and the vertical speed (m/s).
type Tick = { steepAngle: number; grounded: boolean; moved: number; vy: number }

// The animation parameters and the base layer fed the slope as the scene feeds them each tick, jogging. `fall`: the
// clip a fall state plays on the tick, as the scene picks it; `played`, the engine's last report.
class SlopeAnimation {
  readonly parameters = new AnimationParameters()
  readonly animator = new Animator(CHARACTER_ANIMATOR)
  isGrounded = true
  fall: LocomotionClip | undefined = undefined

  update(t: Tick, played?: PlayedClip): Pose {
    const { params } = this.parameters.update({
      gait: 'jog', horizontalSpeed: 8, verticalSpeed: t.vy, grounded: t.grounded, jumpCount: 0, isDoubleJump: false,
      jumpStartHeight: undefined, glideProp: GlideProp.CLOSED, stunned: false, steepAngle: t.steepAngle, moved: t.moved,
    }, DT)
    this.isGrounded = params.IsGrounded === true
    const pose = this.animator.update(params, DT)
    this.fall = pose.scene === 'fall' ? this.parameters.fallClip(pose.state, pose.entered, params, played, DT) : undefined
    return pose
  }
}

// Jogging on the ground, then a slide down a face of `angle` degrees that speeds up at 10 m/s² for `seconds`. Returns
// the clip of each state the slide enters, in order.
function slideDown(angle: number, seconds: number): [string, string][] {
  const a = new SlopeAnimation()
  for (let i = 0; i < 30; i++) a.update({ steepAngle: 0, grounded: true, moved: 0.13, vy: 0 })
  const entered: [string, string][] = []
  for (let i = 1; i <= seconds * 60; i++) {
    const pose = a.update({ steepAngle: angle, grounded: false, moved: 0.1, vy: -10 * i * DT })
    if (pose.entered) entered.push([pose.state, a.fall?.src ?? pose.clip ?? pose.scene!])
  }
  return entered
}

test('the slide blend moves 7 per second toward 1 while the avatar slides and back toward 0 after', () => {
  let blend = 0
  for (let i = 1; i <= 6; i++) {
    blend = nextSlideBlend(blend, true, DT)
    assert.ok(Math.abs(blend - 7 * i * DT) < 1e-9, `frame ${i}: ${blend}`)
  }
  for (let i = 0; i < 3; i++) blend = nextSlideBlend(blend, true, DT)
  assert.equal(blend, 1, 'full after 1/7 s')
  assert.ok(Math.abs(nextSlideBlend(1, false, 0.1) - 0.3) < 1e-9)
  assert.equal(nextSlideBlend(0.1, false, 0.013), 0, 'what is left at 0.01 or less is 0')
  assert.ok(nextSlideBlend(0.1, false, 0.0128) > 0.01)
})

test('the avatar slides on a face at least 80 degrees steep it rests on with no ground to stand on', () => {
  assert.deepEqual(slopeContact(85, false, false, 0.1), { onSteepSlope: true, sliding: true, stuck: false })
  assert.deepEqual(slopeContact(SLIDE_ANGLE, false, false, 0.1), { onSteepSlope: true, sliding: true, stuck: false })
  assert.deepEqual(slopeContact(60, false, false, 0.1), { onSteepSlope: true, sliding: false, stuck: false })
  // the model stands on the ground under the centre while the capsule grazes a steep corner
  assert.equal(slopeContact(85, true, false, 0.1).onSteepSlope, false)
  // a jump that rises past a steep face
  assert.equal(slopeContact(85, false, true, 0.1).onSteepSlope, false)
  assert.equal(slopeContact(0, false, false, 0.1).onSteepSlope, false)
  assert.equal(slopeContact(85, false, false, 0.002).stuck, true, 'resting on it without moving')
})

test('IsGrounded is false on a steep slope unless the avatar is stuck there', () => {
  assert.equal(animationGrounded(true, false, false), true)
  assert.equal(animationGrounded(true, true, false), false)
  assert.equal(animationGrounded(false, true, false), false)
  assert.equal(animationGrounded(false, true, true), true)
  // a stuck avatar lands out of the fall states though the model finds no ground
  const a = new SlopeAnimation()
  for (let i = 1; i <= 30; i++) a.update({ steepAngle: 85, grounded: false, moved: 0.1, vy: -10 * i * DT })
  assert.equal(a.isGrounded, false)
  assert.equal(a.animator.state, 'Down')
  assert.equal(a.update({ steepAngle: 85, grounded: false, moved: 0, vy: -6 }).state, 'Grounded')
})

test('a slide down a face too steep to stand on falls into the slide clip, which holds the long fall back', () => {
  assert.deepEqual(slideDown(85, 1.5), [['Down', ANIM + 'Slide.glb']])
})

test('a fall down a steep face below the slide angle plays the fall loop and the long fall', () => {
  assert.deepEqual(slideDown(60, 1.5), [['Down', ANIM + 'Jog_Jump_Fall_Loop.glb'], ['Long Fall', ANIM + 'Long_Fall_Loop.glb']])
})

test('Down goes on to Long Fall only while the slide blend is below 0.5', () => {
  const inDown = () => {
    const a = new Animator(CHARACTER_ANIMATOR)
    a.update({ MovementBlend: 2, IsGrounded: false, IsFalling: true, SlideBlend: 0 }, DT)
    for (let i = 0; i < 60; i++) a.update({ MovementBlend: 2, IsGrounded: false, IsFalling: true, SlideBlend: 0 }, DT)
    assert.equal(a.state, 'Down')
    return a
  }
  const longFall = (slideBlend: number) =>
    ({ MovementBlend: 2, IsGrounded: false, IsFalling: true, IsLongFall: true, SlideBlend: slideBlend })
  const held = inDown()
  for (let i = 0; i < 60; i++) assert.equal(held.update(longFall(0.5), DT).state, 'Down')
  assert.equal(inDown().update(longFall(0.49), DT).state, 'Long Fall')
})

test('a slide that starts in Down takes over from the fall loop at half the slide blend and gives way at half', () => {
  const a = new SlopeAnimation()
  for (let i = 0; i < 30; i++) a.update({ steepAngle: 0, grounded: true, moved: 0.13, vy: 0 })
  for (let i = 0; i < 30; i++) a.update({ steepAngle: 0, grounded: false, moved: 0.1, vy: -4 })
  assert.equal(a.animator.state, 'Down')
  assert.equal(a.fall?.src, ANIM + 'Jog_Jump_Fall_Loop.glb')
  // the engine plays the fall loop a quarter of a second in
  const fallLoop: PlayedClip = { src: ANIM + 'Jog_Jump_Fall_Loop.glb', speed: 1, playbackTime: 0.25, duration: 40 / 60 }
  const slide = { steepAngle: 85, grounded: false, moved: 0.1, vy: -4 }
  const clips: string[] = []
  for (let i = 0; i < 4; i++) {
    a.update(slide, fallLoop)
    clips.push(a.fall!.src)
    assert.equal(a.fall!.playbackTime, undefined)
  }
  assert.deepEqual(clips, Array(4).fill(ANIM + 'Jog_Jump_Fall_Loop.glb'), 'the slide blend is below 0.5 for 4 ticks')
  a.update(slide, fallLoop)
  assert.equal(a.animator.state, 'Down')
  assert.equal(a.fall!.src, ANIM + 'Slide.glb')
  assert.equal(a.fall!.transitionSeconds, SLIDE_FADE)
  assert.ok(Math.abs(a.fall!.playbackTime! - (0.25 + DT)) < 1e-9, 'it starts at the fall loop\'s normalized time')
  a.update(slide)
  assert.equal(a.fall!.playbackTime, undefined, 'set only on the tick it takes over')
  // off the face, the fall loop the state started on comes back once the slide blend drops below 0.5: 0.7, 0.58, 0.47
  const off = { steepAngle: 0, grounded: false, moved: 0.1, vy: -4 }
  a.update(off)
  assert.equal(a.fall!.src, ANIM + 'Slide.glb')
  a.update(off)
  assert.equal(a.animator.state, 'Down')
  assert.equal(a.fall!.src, ANIM + 'Jog_Jump_Fall_Loop.glb')
  assert.equal(a.fall!.transitionSeconds, SLIDE_FADE)
})

test('a slide that starts in a long fall takes over from the long fall loop', () => {
  const a = new SlopeAnimation()
  for (let i = 0; i < 30; i++) a.update({ steepAngle: 0, grounded: true, moved: 0.13, vy: 0 })
  for (let i = 0; i < 60; i++) a.update({ steepAngle: 0, grounded: false, moved: 0.1, vy: -10 })
  assert.equal(a.animator.state, 'Long Fall')
  assert.equal(a.fall?.src, ANIM + 'Long_Fall_Loop.glb')
  for (let i = 0; i < 5; i++) a.update({ steepAngle: 85, grounded: false, moved: 0.1, vy: -10 })
  assert.equal(a.animator.state, 'Long Fall')
  assert.equal(a.fall?.src, ANIM + 'Slide.glb')
})
