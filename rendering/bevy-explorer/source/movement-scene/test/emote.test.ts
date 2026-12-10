import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EMOTE_MOVE_BLEND, emoteWaits } from '../src/animation-parameters'
import { Animator, Params } from '../src/animator'
import { CHARACTER_ANIMATOR, LOCOMOTION } from '../src/character-animator'
import { endEmoteOnInput } from '../src/emote'
import { EMOTE_STOP_SECONDS, EmoteStop } from '../src/emote-stop'
import { MovementAnimation } from '@dcl/sdk/ecs'

const DT = 1 / 60

test('an avatar standing on the ground may start an emote', () => {
  assert.equal(emoteWaits(new Animator(CHARACTER_ANIMATOR), false, 0), false)
})

test('an emote waits while the movement blend is above its threshold', () => {
  const animator = new Animator(CHARACTER_ANIMATOR)
  assert.equal(emoteWaits(animator, false, EMOTE_MOVE_BLEND), false)
  assert.equal(emoteWaits(animator, false, EMOTE_MOVE_BLEND + 0.01), true)
})

test('an emote waits while the avatar is in the air', () => {
  assert.equal(emoteWaits(new Animator(CHARACTER_ANIMATOR), true, 0), true)
})

test('an emote waits from a jump through its landing until the cross-fade into locomotion is over', () => {
  const animator = new Animator(CHARACTER_ANIMATOR)
  const update = (p: Params) => animator.update({ MovementBlend: 0, ...p }, DT)
  // the update that starts the jump: the cross-fade still shows locomotion, the state it goes to is a jump state
  assert.equal(update({ Jump: true, JumpCount: 1, IsGrounded: false }).state, 'Jump')
  assert.equal(emoteWaits(animator, false, 0), true)
  assert.equal(update({ IsGrounded: true }).state, 'Grounded')
  // then the landing, its cross-fade into locomotion, and a few updates of locomotion
  let entered = -1
  let fade = 0
  for (let n = 0; entered < 0 || n < entered + 30; n++) {
    assert.ok(n < 300, 'the landing ends')
    const pose = update({ IsGrounded: true })
    if (pose.entered && pose.state === 'Movement') [entered, fade] = [n, pose.blend]
    const fading = entered < 0 || (n - entered) * DT < fade
    assert.equal(emoteWaits(animator, false, 0), fading, `update ${n} of the landing, in ${pose.state}`)
  }
})

test('a move the engine makes is not idle, whatever it plays', () => {
  // a move straight up, or one that covers no ground: the idle clip, and still no emote over it
  const standing = { src: LOCOMOTION.idle, idle: true, loop: true, speed: 1, sounds: [] }
  endEmoteOnInput(standing, true)
  assert.equal(standing.idle, false)
  // an animation that is already not idle stays so
  const walking = { src: LOCOMOTION.walk, idle: false, loop: true, speed: 1, sounds: [] }
  endEmoteOnInput(walking, true)
  assert.equal(walking.idle, false)
})

// --- The emote stop ---

const near = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 1e-9

// The engine's report of the scene's idle clip `ticks` ticks after it started (playing), or as an emote freezes it.
const IDLE_REPORT = { src: LOCOMOTION.idle, loop: true, speed: 1, idle: true, duration: 2, loopCount: 0 }
const playing = (ticks: number) => ({ ...IDLE_REPORT, playbackTime: ticks * DT })
const frozen = playing(30)

const clip = (src: string, o: Partial<MovementAnimation> = {}): MovementAnimation =>
  ({ src, idle: false, loop: true, speed: 1, transitionSeconds: 0.1, sounds: [], ...o })
const idleClip = () => clip(LOCOMOTION.idle, { idle: true })

// A stop that has seen the idle clip play, then an emote override it for `emoteTicks` ticks.
function standing(emoteTicks: number): EmoteStop {
  const stop = new EmoteStop()
  for (let n = 0; n <= 30; n++) stop.update(idleClip(), playing(n), DT)
  for (let n = 0; n < emoteTicks; n++) stop.update(idleClip(), frozen, DT)
  return stop
}

// Updates the stop with `animation` after the engine played its scene clip for `ticks` ticks, and returns the
// transition it publishes.
function next(stop: EmoteStop, animation: MovementAnimation, ticks: number): number | undefined {
  stop.update(animation, playing(ticks), DT)
  return animation.transitionSeconds
}

test('the clip that turns the animation non-idle under a playing emote takes the emote out over 0.25 s', () => {
  const stop = standing(10)
  const flip = clip(LOCOMOTION.idle)
  stop.update(flip, frozen, DT)
  assert.equal(flip.transitionSeconds, EMOTE_STOP_SECONDS)
})

test('each looping clip started while the emote leaves ends its transition at the 0.25 s mark', () => {
  const stop = standing(10)
  stop.update(clip(LOCOMOTION.idle), frozen, DT)
  // the walk a frame later, then the gait changes at 0.1 s and 0.15 s
  assert.ok(near(next(stop, clip(LOCOMOTION.walk), 1), EMOTE_STOP_SECONDS - DT))
  for (let n = 2; n < 6; n++) next(stop, clip(LOCOMOTION.walk), n)
  assert.ok(near(next(stop, clip(LOCOMOTION.jog), 6), EMOTE_STOP_SECONDS - 6 * DT))
  for (let n = 7; n < 9; n++) next(stop, clip(LOCOMOTION.jog), n)
  assert.ok(near(next(stop, clip(LOCOMOTION.run), 9), EMOTE_STOP_SECONDS - 9 * DT))
})

test('a clip whose own transition is longer than what is left of the 0.25 s keeps its own', () => {
  const stop = standing(10)
  stop.update(clip(LOCOMOTION.idle), frozen, DT)
  for (let n = 1; n < 6; n++) next(stop, clip(LOCOMOTION.walk), n)
  assert.equal(next(stop, clip(LOCOMOTION.jog, { transitionSeconds: 0.3 }), 6), 0.3)
})

test('after 0.25 s the clips blend as the animation says', () => {
  const stop = standing(10)
  const quick = { transitionSeconds: 0.05 }
  stop.update(clip(LOCOMOTION.idle, quick), frozen, DT)
  for (let n = 1; n < 12; n++) assert.ok(next(stop, clip(LOCOMOTION.walk, quick), n)! > 0.05, `tick ${n} is within the stop`)
  for (let n = 12; n < 16; n++) next(stop, clip(LOCOMOTION.walk, quick), n)
  assert.equal(next(stop, clip(LOCOMOTION.jog, quick), 16), 0.05)
  assert.equal(next(stop, clip(LOCOMOTION.run, quick), 17), 0.05)
})

test('with no emote playing the animation turning non-idle keeps its blends', () => {
  const stop = standing(0)
  const flip = clip(LOCOMOTION.walk)
  stop.update(flip, playing(31), DT)
  assert.equal(flip.transitionSeconds, 0.1)
  assert.equal(next(stop, clip(LOCOMOTION.jog), 32), 0.1)
})

test('a one-shot keeps its own transition and ends the stop', () => {
  // a jump's take-off on the frame the animation turns non-idle
  let stop = standing(10)
  const takeOff = clip('jump-start', { loop: false, transitionSeconds: 0.125 })
  stop.update(takeOff, frozen, DT)
  assert.equal(takeOff.transitionSeconds, 0.125)
  assert.equal(next(stop, clip('jump-loop'), 1), 0.1)
  // and a few frames after the turn, with the walk that made it still within the stop
  stop = standing(10)
  stop.update(clip(LOCOMOTION.walk), frozen, DT)
  for (let n = 1; n < 3; n++) assert.ok(near(next(stop, clip(LOCOMOTION.walk), n), EMOTE_STOP_SECONDS - n * DT))
  assert.equal(next(stop, clip('jump-start', { loop: false, transitionSeconds: 0.125 }), 3), 0.125)
  assert.equal(next(stop, clip('jump-loop'), 4), 0.1)
})

test('an idle the animation returns to before the 0.25 s mark ends its transition there', () => {
  const stop = standing(10)
  stop.update(clip(LOCOMOTION.idle), frozen, DT)
  for (let n = 1; n < 6; n++) next(stop, clip(LOCOMOTION.walk), n)
  // the walk released at 0.1 s: the emote still leaves, into the idle
  assert.ok(near(next(stop, idleClip(), 6), EMOTE_STOP_SECONDS - 6 * DT))
  assert.ok(near(next(stop, idleClip(), 7), EMOTE_STOP_SECONDS - 7 * DT))
})

test('a walk again before the 0.25 s mark gets what is left of it, not a new 0.25 s', () => {
  const stop = standing(10)
  stop.update(clip(LOCOMOTION.idle), frozen, DT)
  for (let n = 1; n < 3; n++) next(stop, clip(LOCOMOTION.walk), n)
  for (let n = 3; n < 6; n++) next(stop, idleClip(), n)
  // the idle clip plays on, so no emote: the walk ends its transition at the same mark
  assert.ok(near(next(stop, clip(LOCOMOTION.walk), 6), EMOTE_STOP_SECONDS - 6 * DT))
})

test('a new emote after the 0.25 s mark takes the next turn to non-idle out over the full 0.25 s', () => {
  const stop = standing(10)
  stop.update(clip(LOCOMOTION.idle), frozen, DT)
  for (let n = 1; n < 20; n++) next(stop, clip(LOCOMOTION.walk), n)
  for (let n = 20; n < 40; n++) assert.equal(next(stop, idleClip(), n), 0.1, `tick ${n} is past the stop`)
  // the next emote freezes the idle clip's report for two ticks
  const again = playing(40)
  for (let n = 0; n < 2; n++) stop.update(idleClip(), again, DT)
  const flip = clip(LOCOMOTION.walk)
  stop.update(flip, again, DT)
  assert.equal(flip.transitionSeconds, EMOTE_STOP_SECONDS)
  assert.ok(near(next(stop, clip(LOCOMOTION.walk), 41), EMOTE_STOP_SECONDS - DT))
})

test('an emote plays when the report stays frozen for two ticks of a clip that should advance', () => {
  const flipAfter = (reports: { playbackTime: number; loop?: boolean; speed?: number }[]) => {
    const stop = new EmoteStop()
    for (const report of reports) stop.update(idleClip(), { ...IDLE_REPORT, ...report }, DT)
    const flip = clip(LOCOMOTION.walk)
    stop.update(flip, { ...IDLE_REPORT, ...reports[reports.length - 1] }, DT)
    return flip.transitionSeconds
  }
  const t = 0.5
  // the report frozen across two ticks: an emote
  assert.equal(flipAfter([{ playbackTime: t }, { playbackTime: t }]), EMOTE_STOP_SECONDS)
  // a report repeated once is not
  assert.equal(flipAfter([{ playbackTime: t - DT }, { playbackTime: t }]), 0.1)
  // nor a clip that does not advance: a one-shot that has run out, a clip at speed 0
  assert.equal(flipAfter([{ playbackTime: 2, loop: false }, { playbackTime: 2, loop: false }]), 0.1)
  assert.equal(flipAfter([{ playbackTime: t, speed: 0 }, { playbackTime: t, speed: 0 }]), 0.1)
  // nor no report at all
  const stop = new EmoteStop()
  for (let n = 0; n < 5; n++) stop.update(idleClip(), undefined, DT)
  const flip = clip(LOCOMOTION.walk)
  stop.update(flip, undefined, DT)
  assert.equal(flip.transitionSeconds, 0.1)
})
