import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AvatarAnchorPointType, AvatarAttach, Entity, Transform } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { Gait, ModelState } from '../src/animation-parameters'
import {
  ANKLE_HEIGHT, DUST_INTERVAL, Feet, LocomotionVfx, MovementEvents, PlayerMotion, Puff, PUFF, RING, STEP_LEAD, StepsAhead,
} from '../src/locomotion-vfx'
import { CHARACTER_ANIMATOR, LOCOMOTION } from '../src/character-animator'
import { Burst } from '../src/lumps'
import {
  AIR_JUMP_SOUND, AvatarSounds, Foot, Footstep, LEAD_FRAME, SoundTick, STEP_MARKS, stepAllowed, STEPS,
} from '../src/sounds'
import { beginTick } from '../src/clock'
import { AIR_JUMP_COOLDOWN, MAX_TICK_TIME } from '../src/constants'
import { GlideProp } from '../src/glide-prop'
import { noSlope, Slope } from '../src/slope'
import { initialVState } from '../src/vertical'
import { DT, model, on, Player } from './player'
import { seeded } from './random'
import { Heard, name, Scene, STEP } from './scene'

const NONE: MovementEvents = { jump: false, airJump: false, landing: false }
// a tick on which the `src` clip plays the `foot`'s footstep sound
const step = (src: string, foot: Foot = 'right'): Footstep => ({ src, foot })

// The player with the scene's animation, sounds and effects (scene.ts) each tick, as index.ts drives them: the model
// steps on its slope, and the scene reads its state, the slope and the feet's height. The events of every tick, as
// the effects take them.
class EventPlayer extends Player {
  readonly scene: Scene
  // how the avatar moves across the ground, as the scene hands it to the animation (standing still by default)
  moving: Partial<ModelState> = {}

  constructor(vfx?: ConstructorParameters<typeof Scene>[0]) {
    super()
    this.scene = new Scene(vfx)
  }

  override tick(onGround: boolean, frames = 1, slope: Slope = noSlope()) {
    super.tick(onGround, frames, slope)
    this.scene.tick(this.model(onGround, { ...this.moving, slope }), this.s.y, frames * DT)
  }

  get events(): MovementEvents[] {
    return this.scene.heard.map((h) => h.events)
  }

  // the ticks, counted from 0, on which `kind` happened
  ticksOf(kind: keyof MovementEvents): number[] {
    return this.events.flatMap((events, i) => (events[kind] ? [i] : []))
  }
}

test("from the model: dust at a ground jump's launch, the ring at an air jump's press, a landing at touchdown", () => {
  const player = new EventPlayer()
  player.ticks(30, true)
  const ground = player.s.y
  player.press()
  player.tick(true) // tick 30: the jump launches
  player.ticks(5, false)
  player.release()
  player.ticks(18, false)
  player.press()
  player.tick(false) // tick 54: the air jump's press
  player.release()
  player.ticks(30, false) // its launch, after the hover, comes in here
  assert.deepEqual(player.ticksOf('jump'), [30])
  assert.deepEqual(player.ticksOf('airJump'), [54])
  assert.ok(player.s.airLaunchT < player.s.t, 'the air jump has launched')
  assert.deepEqual(player.ticksOf('landing'), [], 'in the air')
  while (player.s.y > ground) player.tick(false)
  player.tick(true) // the touchdown
  assert.deepEqual(player.ticksOf('landing'), [player.events.length - 1])
})

// A short ground jump, `air` ticks in the air, a press of the jump key on the next tick, then at least `lag` ticks in
// the air, as the engine may report the ground a tick or two after the model reaches it, until the model is down at the
// ground, the feet's height before the jump; then the ground. Returns the player and whether its press step started
// above the ground, reached it, and spent the press.
function airPressAfter(air: number, lag: number): { player: EventPlayer; reachedGround: boolean } {
  const player = new EventPlayer()
  player.ticks(30, true)
  const ground = player.s.y
  player.s.ground = ground
  player.press()
  player.tick(true)
  player.release()
  player.ticks(air, false)
  const above = player.s.y > ground
  player.press()
  player.tick(false)
  player.release()
  const reachedGround = above && player.s.y <= ground && player.s.triggerT === initialVState().triggerT
  for (let i = 0; i < lag || player.s.y > ground; i++) player.tick(false)
  player.ticks(5, true)
  return { player, reachedGround }
}

test('an air jump whose press step reaches the ground never launches and starts no ring, with the ground reported a tick or two late', () => {
  const late = Array.from({ length: 120 }, (_, air) => air).find((air) => airPressAfter(air, 1).reachedGround)
  assert.ok(late !== undefined, 'a press late enough that its step reaches the ground')
  for (const lag of [1, 2]) {
    const earlier: EventPlayer = airPressAfter(late - 1, lag).player
    assert.deepEqual(earlier.ticksOf('airJump'), [31 + late - 1], `${lag}: a tick earlier the press step stays above the ground`)
    const { player, reachedGround } = airPressAfter(late, lag)
    assert.ok(reachedGround)
    assert.deepEqual(player.ticksOf('airJump'), [], `${lag}: no ring for the press the ground cancels`)
    assert.deepEqual(player.ticksOf('jump'), [30])
  }
})

// A walk off an edge, `first` ticks in the air and an air jump's press; a tick of its held height, then the ground meets
// the avatar there, before the launch; a walk off the edge again, `second` ticks in the air and another press.
function airJumpsAcrossGround(first: number, second: number): { rings: number[]; launched: boolean } {
  const player = new EventPlayer()
  player.ticks(30, true)
  player.s.ground = player.s.y - 1
  player.ticks(first, false)
  player.press()
  player.tick(false)
  player.release()
  player.tick(false)
  // the ground meets the avatar at its held height, as the scene reports it, then drops away at the next edge
  const below = player.s.ground
  player.s.ground = player.s.y
  player.tick(true)
  player.s.ground = below
  const launched = player.s.airLaunchT !== initialVState().airLaunchT
  player.ticks(second, false)
  player.press()
  player.tick(false)
  player.release()
  player.ticks(5, false)
  return { rings: player.ticksOf('airJump'), launched }
}

test("air jumps' rings come as close as the cooldown, one an airtime though there is: ground under the held height ends it", () => {
  const second = Array.from({ length: 60 }, (_, air) => air).find((air) => airJumpsAcrossGround(12, air).rings.length === 2)
  assert.ok(second !== undefined, 'a second air jump in the next airtime')
  const { rings: [a, b], launched } = airJumpsAcrossGround(12, second)
  assert.equal(launched, false, 'the ground cancels the first air jump before its launch')
  const gap = (b - a) * DT
  assert.ok(gap >= AIR_JUMP_COOLDOWN && gap < AIR_JUMP_COOLDOWN + DT, `the rings ${gap} s apart`)
})

// The jump and landing sounds, as the scene lists them.
const JUMP_SOUND = /^avatar_footstep_jump0[1-3]\.wav$/
const LAND_SOUND = /^avatar_footstep_land0[12]\.wav$/

// The ticks of `heard` that hand the effects a jump, and those that play the jump sound; the same for landings.
function dustAndSounds(heard: Heard[]): { jumps: [number[], number[]]; landings: [number[], number[]] } {
  const ticks = (f: (h: Heard) => boolean) => heard.flatMap((h, i) => (f(h) ? [i] : []))
  return {
    jumps: [ticks((h) => h.events.jump), ticks((h) => h.sounds.some((s) => JUMP_SOUND.test(s)))],
    landings: [ticks((h) => h.events.landing), ticks((h) => h.sounds.some((s) => LAND_SOUND.test(s)))],
  }
}

// One rule for the sound and the dust: a change to the jump or the landing the sounds hear (sounds.ts) moves the dust
// with it, and dust on a rule of its own parts from the sounds here.
test('the jump and landing dust play on the ticks their sounds play, and on no other', () => {
  // a ground jump, an air jump and its launch, a press just before the touchdown that jumps again as it lands, and the
  // landing
  const player = new EventPlayer()
  player.ticks(30, true)
  const ground = player.s.y
  player.press()
  player.tick(true)
  player.ticks(5, false)
  player.release()
  player.ticks(18, false)
  player.press()
  player.tick(false)
  player.release()
  player.ticks(30, false)
  while (player.s.y > ground + 0.3) player.tick(false)
  player.press()
  while (player.s.y > ground) player.tick(false)
  player.tick(true)
  player.release()
  player.ticks(5, false)
  while (player.s.y > ground) player.tick(false)
  player.ticks(10, true)
  const { jumps, landings } = dustAndSounds(player.scene.heard)
  assert.equal(jumps[1].length, 2, `the ground jumps: ${jumps[1]}`)
  assert.deepEqual(jumps[0], jumps[1], 'jumps')
  assert.deepEqual(landings[0], landings[1], 'landings')
  assert.equal(landings[1].length, 1, 'the last landing; the first jumps again as it lands')

  // falls from just under and just over the landing sound's drop, and from high up
  for (const drop of [0.45, 0.55, 3]) {
    const scene = new Scene()
    for (let i = 0; i < 30; i++) scene.tick(model())
    for (let i = 0; i < 10; i++) scene.tick(model({ grounded: false, verticalSpeed: -1 }), drop * (1 - i / 10))
    for (let i = 0; i < 10; i++) scene.tick(model(), 0)
    const fall = dustAndSounds(scene.heard)
    assert.deepEqual(fall.landings[0], fall.landings[1], `a drop of ${drop} m`)
    assert.equal(fall.landings[1].length, drop > 0.5 ? 1 : 0, `a drop of ${drop} m`)
    assert.deepEqual(fall.jumps, [[], []])
  }
})

// The ticks of `heard` that hand the effects an air jump, and those that play the air jump sound.
function ringAndSound(heard: Heard[]): [number[], number[]] {
  const ticks = (f: (h: Heard) => boolean) => heard.flatMap((h, i) => (f(h) ? [i] : []))
  return [ticks((h) => h.events.airJump), ticks((h) => h.sounds.includes(name(AIR_JUMP_SOUND)))]
}

// One rule for the air jump's sound and its ring, as for the dust.
test('the ring plays on the ticks the air jump sound plays, and on no other', () => {
  const player = new EventPlayer()
  player.ticks(30, true)
  player.press()
  player.tick(true)
  player.ticks(5, false)
  player.release()
  player.ticks(18, false)
  player.press()
  player.tick(false) // tick 54: the air jump's press
  player.release()
  player.ticks(30, false)
  assert.deepEqual(ringAndSound(player.scene.heard), [[54], [54]])

  // a jump counted while the glider is open, where the animator starts no jump state
  const scene = new Scene()
  for (let i = 0; i < 30; i++) scene.tick(model())
  const air = { grounded: false, verticalSpeed: -1, jumpCount: 1 }
  for (let i = 0; i < 10; i++) scene.tick(model({ ...air, jumpStartHeight: 0, verticalSpeed: 2 }), 1)
  for (let i = 0; i < 20; i++) scene.tick(model({ ...air, glideProp: i < 10 ? GlideProp.OPENING : GlideProp.GLIDING }), 1)
  for (let i = 0; i < 20; i++) scene.tick(model({ ...air, glideProp: GlideProp.GLIDING, jumpCount: 2, isDoubleJump: true }), 1)
  assert.deepEqual(ringAndSound(scene.heard), [[], []])
})

// The dust's steps without where they land, which a test of its own reads: the clip and the foot of each.
class Steps {
  private readonly steps = new StepsAhead()
  update(...args: Parameters<StepsAhead['update']>): Footstep[] {
    return this.steps.update(...args).map(({ src, foot }) => ({ src, foot }))
  }
}

// A pool that records what is thrown, and throws while `accepting`; the player it is thrown for, and its feet.
const STILL: PlayerMotion = { position: Vector3.create(8, 1, 8), rotation: Quaternion.Identity(), velocity: Vector3.Zero(), frame: DT }
const SOLES = { left: Vector3.create(-0.1, 0, 0.3), right: Vector3.create(0.1, 0, -0.3) }
class Recorder {
  thrown: { burst: Burst; at: Vector3; facing: Quaternion.ReadonlyQuaternion }[] = []
  ticks = 0
  accepting = true
  player = STILL
  readonly vfx = new LocomotionVfx(this, { sole: (foot) => SOLES[foot], landing: (foot) => SOLES[foot] }, () => this.player)
  tick() { this.ticks += 1 }
  throw(burst: Burst, at: Vector3.ReadonlyVector3, facing: Quaternion.ReadonlyQuaternion) {
    if (!this.accepting) return 0
    this.thrown.push({ burst, at: Vector3.clone(at), facing })
    return burst.lumps
  }
  // the effects of a tick at `now`
  update(now: number, events: Partial<MovementEvents>, steps: Puff[] = []): string[] {
    const before = this.thrown.length
    this.vfx.update(now, { ...NONE, ...events }, steps)
    return this.thrown.slice(before).map(({ burst }) => (burst === RING ? 'ring' : 'puff'))
  }
}
// the clock on a tick whose last frame before it, as all before that, took `frame` s
function evenFrames(frame: number) {
  beginTick(frame, frame)
  beginTick(frame, frame)
}
const puff = (src: string, foot: Foot, landsIn = 0): Puff => ({ src, foot, landsIn })

test('dust puffs at most once a DUST_INTERVAL for jumps and for landings apart; the ring every air jump', () => {
  const r = new Recorder()
  assert.deepEqual(r.update(1, { jump: true }), ['puff'])
  assert.deepEqual(r.update(1.1, { landing: true }), ['puff'], "a landing does not wait for the jump's puff")
  assert.deepEqual(r.update(1.2, { jump: true }), [], 'too soon after the last jump puff')
  assert.deepEqual(r.update(1 + DUST_INTERVAL, { jump: true }), ['puff'])
  assert.deepEqual(r.update(1.3, { landing: true }), [], 'too soon after the last landing puff')
  assert.deepEqual(r.update(1.3, { airJump: true }), ['ring'])
  assert.deepEqual(r.update(1.31, { airJump: true }), ['ring'])
  assert.deepEqual(r.update(1.4, {}), [])
  assert.equal(r.ticks, 8, 'the pool advances on every tick, with or without an event')
})

test('a puff the pool has no lump for does not hold the next one back', () => {
  const r = new Recorder()
  r.accepting = false
  assert.deepEqual(r.update(1, { jump: true, landing: true }), [])
  r.accepting = true
  assert.deepEqual(r.update(1.1, { jump: true, landing: true }), ['puff', 'puff'])
})

test('footstep dust puffs for each step taken, on every gait, at any gap, and on no other tick', () => {
  const r = new Recorder()
  assert.deepEqual(r.update(1, {}), [])
  assert.deepEqual(r.update(2, {}, [puff(LOCOMOTION.walk, 'right')]), ['puff'])
  assert.deepEqual(r.update(2.1, {}, [puff(LOCOMOTION.jog, 'left')]), ['puff'])
  assert.deepEqual(r.update(2.2, {}, [puff(LOCOMOTION.run, 'left'), puff(LOCOMOTION.run, 'right')]), ['puff', 'puff'])
  assert.deepEqual(r.update(2.25, {}), [])
  assert.ok(r.thrown.every(({ burst }) => burst === PUFF))
})

// The lumps stay in the world where they are thrown, and the tick reads the player a frame or more before they show.
test('a burst starts where the avatar is on the frame that shows it: a step where its foot lands, the rest at the feet', () => {
  const r = new Recorder()
  const facing = Quaternion.fromEulerDegrees(0, 90, 0)
  // running east, up at 3 m/s
  r.player = { position: Vector3.create(8, 1, 8), rotation: facing, velocity: Vector3.create(10, 3, 0), frame: DT }
  evenFrames(0.01)
  r.update(1, { jump: true, airJump: true }, [puff(LOCOMOTION.run, 'left', 0.03), puff(LOCOMOTION.run, 'right')])
  const at = (i: number, x: number, y: number, z: number) =>
    assert.ok(Vector3.distance(r.thrown[i].at, Vector3.create(x, y, z)) < 1e-6, `${i}: ${JSON.stringify(r.thrown[i].at)}`)
  at(0, 8 + 0.2 - 0.1, 1, 8.3) // the left foot, 0.03 s from landing after a report of its clip 0.01 s older than the player's
  at(1, 8.1, 1, 7.7) // the right foot, down already
  at(2, 8 + 10 * DT, 1, 8) // the jump, a frame on, at the ground it leaves
  at(3, 8 + 10 * DT, 1, 8) // the ring
  assert.ok(r.thrown.every((t) => t.facing === facing))
})

test('a step taken ahead lands when its clip reaches the mark, one taken with its sound has landed', () => {
  const { walk } = LOCOMOTION
  const left = STEP_MARKS[walk][1]
  const steps = new StepsAhead()
  steps.update(soundTick(0, walk, walk, left - 3.5 * DT), undefined)
  const [taken] = steps.update(soundTick(DT, walk, walk, left - 1.5 * DT), undefined)
  assert.equal(taken.foot, 'left')
  assert.ok(Math.abs(taken.landsIn - 1.5 * DT) < 1e-9, `${taken.landsIn}`)
  assert.deepEqual(new StepsAhead().update(soundTick(1, walk, walk, 0.3), step(walk)), [puff(walk, 'right')])
})

// The pose the engine writes back to a foot's attached entity: its position from the player's, not turned into the
// player's facing, and its rotation from the player's.
function writeBack(foot: Entity, position: Vector3.ReadonlyVector3, rotation = Quaternion.Identity()) {
  Transform.createOrReplace(foot, { position: Vector3.clone(position), rotation })
}

test("a foot's sole: under its bone as the engine writes it back, whatever its turn, and not below the player's feet", () => {
  const feet = new Feet()
  feet.init()
  const [left, right] = feet.feet
  assert.equal(AvatarAttach.get(left).anchorPointId, AvatarAnchorPointType.AAPT_LEFT_FOOT)
  assert.equal(AvatarAttach.get(right).anchorPointId, AvatarAnchorPointType.AAPT_RIGHT_FOOT)
  assert.deepEqual(feet.sole('left'), Vector3.Zero(), "the player's feet until the engine has written the pose")
  const at = (foot: Foot, to: Vector3.ReadonlyVector3) => {
    const sole = feet.sole(foot)
    assert.ok(Vector3.distance(sole, to) < 1e-6, `${foot}: ${JSON.stringify(sole)}`)
  }
  // a heel strike: the left foot comes down on its heel, its ankle 0.12 m up; the right pushes off on its toes, its
  // ankle lower
  writeBack(left, Vector3.create(0.35, 0.12, -0.1), Quaternion.fromEulerDegrees(20, 70, -100))
  writeBack(right, Vector3.create(-0.3, 0.08, 0.1), Quaternion.fromEulerDegrees(-35, 10, 80))
  at('left', Vector3.create(0.35, 0.02, -0.1))
  at('right', Vector3.create(-0.3, 0, 0.1))
  // up a stair: the left foot stands a step above the player's feet
  writeBack(left, Vector3.create(0, 0.3, 0.3))
  at('left', Vector3.create(0, 0.3 - ANKLE_HEIGHT, 0.3))
})

// The left foot's bone in each gait's clip, from 6 frames at 60 fps before the foot's mark to 3 after it: its height over
// the player's feet and its reach ahead of them, m.
const SWING = {
  walk: {
    height: [0.149, 0.137, 0.126, 0.118, 0.111, 0.105, 0.098, 0.093, 0.089, 0.085],
    reach: [0.203, 0.233, 0.256, 0.279, 0.288, 0.297, 0.274, 0.252, 0.232, 0.213],
  },
  jog: {
    height: [0.268, 0.236, 0.204, 0.176, 0.152, 0.13, 0.102, 0.081, 0.081, 0.089],
    reach: [0.317, 0.33, 0.331, 0.33, 0.313, 0.296, 0.228, 0.159, 0.085, 0.012],
  },
  run: {
    height: [0.426, 0.404, 0.326, 0.266, 0.194, 0.129, 0.068, 0.082, 0.073, 0.081],
    reach: [0.35, 0.468, 0.481, 0.473, 0.421, 0.364, 0.212, 0.055, -0.053, -0.16],
  },
};
// `values` of a swing at `time` s from the foot's mark
function swung(values: number[], time: number): number {
  const at = 6 + time * 60;
  const i = Math.max(0, Math.min(values.length - 2, Math.floor(at)));
  return values[i] + (values[i + 1] - values[i]) * (at - i);
}

// The player and its foot are reported as the last frame drew them, a frame after the clip's report, and the foot comes
// down and back under the avatar as it lands. The frame after shows the puff.
test("a step's puff starts on the ground where the foot lands, not ahead of the foot on the frame that shows it", () => {
  const feet = new Feet()
  feet.init()
  const facing = Quaternion.fromEulerDegrees(0, 90, 0) // east
  for (const [gait, speed] of [['walk', 1.5], ['jog', 8], ['run', 10]] as const) {
    const src = LOCOMOTION[gait]
    const mark = STEP_MARKS[src][1]
    for (const frame of [1 / 60, 1 / 30]) {
      // the clip's report: how many frames before the mark it stands when the step is taken
      for (const before of [1.05, 1.25, 1.5, 1.75, 1.95]) {
        const recorder = new Recorder()
        const player = { ...STILL, rotation: facing, velocity: Vector3.create(speed, 0, 0), frame }
        evenFrames(frame)
        const vfx = new LocomotionVfx(recorder, feet, () => player)
        const reported = (1 - before) * frame
        writeBack(feet.feet[0], Vector3.create(swung(SWING[gait].reach, reported), swung(SWING[gait].height, reported), 0.08))
        const steps = new StepsAhead()
        steps.update(soundTick(0, src, src, mark - (before + 1) * frame), undefined)
        vfx.update(frame, NONE, steps.update(soundTick(frame, src, src, mark - before * frame), undefined))
        const at = `${gait}, frames of ${frame.toFixed(3)} s, ${before} before the mark`
        assert.equal(recorder.thrown.length, 1, at)
        const [{ at: puff }] = recorder.thrown
        const lands = STILL.position.x - speed * reported + swung(SWING[gait].reach, 0)
        assert.ok(Math.abs(puff.x - lands) < 0.005, `${at}: ${(puff.x - lands).toFixed(3)} m ahead of where the foot lands`)
        assert.ok(Math.abs(puff.z - STILL.position.z - 0.08) < 1e-6, `${at}: at the foot's side`)
        assert.ok(Math.abs(puff.y - STILL.position.y) < 1e-6, `${at}: ${(puff.y - STILL.position.y).toFixed(3)} m above the ground`)
        const drawn = STILL.position.x + speed * frame + swung(SWING[gait].reach, reported + frame)
        assert.ok(puff.x - drawn < 0.03, `${at}: ${(puff.x - drawn).toFixed(3)} m ahead of the foot on the frame that shows it`)
      }
    }
  }
})

// The scene may miss a frame of the engine's, and its next tick then covers two or more. The poses are still one frame
// later than the clip's report, the last one.
test("a step's puff starts where the foot lands on a tick that covers several frames", () => {
  const feet = new Feet()
  feet.init()
  const facing = Quaternion.fromEulerDegrees(0, 90, 0) // east
  for (const [gait, speed] of [['walk', 1.5], ['jog', 8], ['run', 10]] as const) {
    const src = LOCOMOTION[gait]
    const mark = STEP_MARKS[src][1]
    // the frames the tick covers, in 60ths of a second, the previous tick's first
    for (const frames of [[1], [1, 1], [1, 1, 1], [2, 2], [2, 1], [1, 1.4]].map((all) => all.map((n) => n / 60))) {
      const last = frames[frames.length - 1]
      const tick = frames.reduce((a, b) => a + b)
      // the clip's report: how many of the last frames before the mark it stands when the step is taken
      for (const before of [1.25, 1.75, 2.5, 3.5]) {
        // a tick takes the marks up to STEP_LEAD ticks after the report
        if (before * last > STEP_LEAD * tick) continue
        beginTick(frames[0], frames[0])
        beginTick(tick, last)
        const recorder = new Recorder()
        const player = { ...STILL, rotation: facing, velocity: Vector3.create(speed, 0, 0), frame: last }
        const vfx = new LocomotionVfx(recorder, feet, () => player)
        const reported = (1 - before) * last
        writeBack(feet.feet[0], Vector3.create(swung(SWING[gait].reach, reported), swung(SWING[gait].height, reported), 0.08))
        const steps = new StepsAhead()
        steps.update(soundTick(0, src, src, mark - before * last - tick), undefined)
        vfx.update(tick, NONE, steps.update(soundTick(tick, src, src, mark - before * last), undefined))
        const at = `${gait}, a tick of ${frames.map((f) => (f * 1000).toFixed(1)).join(' + ')} ms, ${before} frames before the mark`
        assert.equal(recorder.thrown.length, 1, at)
        const [{ at: puff }] = recorder.thrown
        const lands = STILL.position.x - speed * reported + swung(SWING[gait].reach, 0)
        assert.ok(Math.abs(puff.x - lands) < 0.005, `${at}: ${(puff.x - lands).toFixed(3)} m ahead of where the foot lands`)
        assert.ok(Math.abs(puff.y - STILL.position.y) < 1e-6, `${at}: ${(puff.y - STILL.position.y).toFixed(3)} m above the ground`)
      }
    }
  }
})

// Ticks of 1/30 s that vary by up to 33 ms either way.
const TICK = 1 / 30, JITTER = 0.033

// `seconds` of steady stepping at `gait` and `speed` on ticks of `dt()` s: the scene's animation, sounds and effects
// (scene.ts), wired as index.ts wires them. The ticks that sound a step, and the bursts thrown.
function stepDust(gait: ModelState['gait'], speed: number, dt: () => number, seconds = 20) {
  const thrown = new Recorder()
  const scene = new Scene(thrown.vfx)
  for (let t = 0; t < seconds;) {
    const d = dt()
    scene.tick(model({ gait, horizontalSpeed: speed }), 0, d)
    t += d
  }
  const sounded = scene.heard.filter((h) => h.sounds.some((s) => STEP.test(s)))
  return { heard: scene.heard, sounded, thrown: thrown.thrown }
}

// Each step sound of `heard` paired with its puff: the same foot, on the sound's tick or before it by no more than
// STEP_LEAD ticks of `longest` s and the tick the sound may hear its step late. A puff no sound pairs with comes only
// in the first second, as the avatar starts to move, or in that time before the run ends, before its sound.
function puffsForSounds(heard: Heard[], at: string, longest: number) {
  const lead = (STEP_LEAD + 1) * longest + 1e-9
  const puffs = puffsOf(heard)
  const sounds = heard.flatMap((h, i) => (h.step !== undefined ? [i] : []))
  const paired = new Set<number>()
  let next = 0
  for (const tick of sounds) {
    // the earliest unpaired puff at the sound's foot within the lead
    while (next < puffs.length && heard[tick].clock - heard[puffs[next].tick].clock > lead) next++
    const k = puffs.findIndex((p, j) => j >= next && p.tick <= tick && p.foot === heard[tick].step?.foot)
    assert.ok(k >= 0, `${at}: the step sound on tick ${tick} (${heard[tick].step?.foot}) has no puff within ${lead.toFixed(3)} s before`)
    paired.add(k)
    next = k + 1
  }
  const end = heard[heard.length - 1].clock
  puffs.forEach(({ tick }, k) => {
    if (paired.has(k)) return
    assert.ok(heard[tick].time <= 1 || end - heard[tick].clock <= lead, `${at}: a puff on tick ${tick} with no step sound`)
  })
  return { puffs: [...paired].map((k) => puffs[k].tick), sounds }
}

// The footstep puffs of `heard` in their order: each one's tick, counted from 0, and its foot and gait.
function puffsOf(heard: Heard[]): { tick: number; foot: Foot; src: string }[] {
  return heard.flatMap((h, tick) => h.dust.map(({ foot, src }) => ({ tick, foot, src })))
}

// The walk's, the jog's and the run's step marks (sounds.ts): 0.5, 0.333 and 0.267 s apart. On uneven ticks the sounds
// hear a jog's or a run's steps up to two ticks closer than that, closer than the gait's interval, which counts between
// the marks: a puff held back by its own least time would drop those steps.
test("walking, jogging and running puff for every step sound, at its foot, on its tick or a little before, at 60 Hz and on ticks that vary by up to 33 ms", () => {
  const gaits = [['walk', 1.5, LOCOMOTION.walk], ['jog', 8, LOCOMOTION.jog], ['run', 10, LOCOMOTION.run]] as const
  for (const [gait, speed, clip] of gaits) {
    const length = CHARACTER_ANIMATOR.clips[clip].length
    const schedules: [string, () => number][] = [
      ['60 Hz', () => DT],
      ...Array.from({ length: 20 }, (_, i): [string, () => number] => {
        const random = seeded(i + 1)
        return [`seed ${i + 1}`, () => TICK + (2 * random() - 1) * JITTER]
      }),
    ]
    let closest = Infinity
    let early = 0
    for (const [ticks, dt] of schedules) {
      const { heard, sounded, thrown } = stepDust(gait, speed, dt)
      const at = `${gait} ${ticks}`
      assert.ok(heard.every((h) => (h.step !== undefined) === h.sounds.some((s) => STEP.test(s))),
        `${at}: the sounds hand a step on each tick that sounds one, and on no other`)
      const { puffs, sounds } = puffsForSounds(heard, at, ticks === '60 Hz' ? DT : TICK + JITTER)
      const taken = puffsOf(heard)
      const soles = taken.map((p) => Vector3.add(STILL.position, SOLES[p.foot]))
      assert.deepEqual(thrown.map((t) => t.at), soles, `${at}: the effects puff for each step taken, at its foot`)
      early += sounds.filter((tick, k) => puffs[k] < tick).length
      // after a second to reach the gait
      const steady = sounded.filter((h) => h.time > 1)
      assert.ok(steady.length >= 2 * 19 / length - 1, `${at}: ${steady.length} steps of a ${length} s cycle in 19 s`)
      assert.ok(steady.every((h) => h.played?.src === clip), `${at}: plays ${name(clip)}`)
      assert.ok(steady.every((h, i) => i === 0 || h.step?.foot !== steady[i - 1].step?.foot), `${at}: the feet take turns`)
      const clips = taken.flatMap((p) => (heard[p.tick].time > 1.5 ? [p.src] : []))
      assert.ok(clips.every((src) => src === clip), `${at}: the ${gait}'s steps`)
      if (ticks !== '60 Hz') closest = Math.min(closest, ...steady.slice(1).map((h, i) => h.time - steady[i].time))
    }
    assert.ok(early > 0, `${gait}: some puffs come before their step sounds`)
    if (gait !== 'walk') {
      assert.ok(closest < STEPS[gait].interval, `${gait}: steps heard ${closest.toFixed(3)} s apart at the closest`)
    }
  }
  // a scene's gait five times faster: the clip crosses marks the gait's interval holds back, and the steps puff no more
  // often than it lets them, as often as the sounds play (the puffs and the sounds may pick other marks to keep)
  for (const [gait, speed] of [['walk', 7.5], ['jog', 40], ['run', 50]] as const) {
    const { heard } = stepDust(gait, speed, () => DT, 5)
    const at = `${gait} at ${speed} m/s`
    assert.ok(heard.every((h) => (h.step !== undefined) === h.sounds.some((s) => STEP.test(s))), at)
    const puffs = puffsOf(heard).filter((p) => heard[p.tick].time > 1).map((p) => heard[p.tick].clock)
    const sounds = heard.filter((h) => h.step !== undefined && h.time > 1).length
    assert.ok(Math.abs(puffs.length - sounds) <= 1, `${at}: ${puffs.length} puffs for ${sounds} step sounds`)
    const closest = Math.min(...puffs.slice(1).map((c, i) => c - puffs[i]))
    assert.ok(closest >= STEPS[gait].interval - (STEP_LEAD + 1) * DT, `${at}: puffs ${closest.toFixed(3)} s apart`)
  }
})

// At 60 Hz a step's puff comes STEP_LEAD ticks before its sound, once the gait's clip plays steadily: the clip reaches
// the mark by the frame the burst shows on, STEP_LEAD frames after the report the tick reads.
test('at a steady frame rate each step puffs STEP_LEAD ticks before its sound', () => {
  for (const [gait, speed] of [['walk', 1.5], ['jog', 8], ['run', 10]] as const) {
    const { heard } = stepDust(gait, speed, () => DT, 6)
    const { puffs, sounds } = puffsForSounds(heard, gait, DT)
    const steady = sounds.map((tick, k) => [tick, puffs[k]]).filter(([tick]) => heard[tick].time > 1)
    assert.ok(steady.length >= 8)
    for (const [tick, puff] of steady) assert.equal(tick - puff, STEP_LEAD, `${gait}: the step sounded on tick ${tick}`)
  }
})

// A frame the engine takes long over, or a low frame rate: the lead counts the frames to come no longer than
// LEAD_FRAME, a tick that reaches past two marks takes both, and a mark taken stays taken. A puff comes before its sound
// by no more than that lead and the frame the sound's report covers, over which it may hear its step late.
test('a frame of 100, 150 or 200 ms among frames at 60 Hz, and a steady 6 fps: a puff for each step sound, at its foot, in its order', () => {
  const schedules: [string, () => number][] = [
    // the long frame 3 s in, once the gait's clip plays steadily, at a few points of the step
    ...[0.1, 0.15, 0.2].flatMap((long) => [0, 7, 14, 21].map((after): [string, () => number] => {
      let i = 0
      return [`a ${long * 1000} ms frame ${after} frames after 3 s`, () => (i++ === 180 + after ? long : DT)]
    })),
    ['6 fps', () => 1 / 6],
  ]
  for (const [gait, speed] of [['walk', 1.5], ['jog', 8], ['run', 10]] as const) {
    for (const [ticks, dt] of schedules) {
      const { heard } = stepDust(gait, speed, dt, 6)
      const at = `${gait}, ${ticks}`
      const puffs = puffsOf(heard)
      const sounds = heard.flatMap((h, tick) => (h.step !== undefined ? [{ tick, foot: h.step.foot }] : []))
      // the last step's puff may come before the end and its sound after it
      assert.ok(puffs.length - sounds.length >= 0 && puffs.length - sounds.length <= 1,
        `${at}: ${puffs.length} puffs for ${sounds.length} step sounds`)
      assert.deepEqual(puffs.slice(0, sounds.length).map((p) => p.foot), sounds.map((s) => s.foot), `${at}: the feet of the sounds`)
      sounds.forEach(({ tick }, k) => {
        assert.ok(puffs[k].tick <= tick, `${at}: the puff of the step sounded on tick ${tick} after it`)
        const early = heard[tick].clock - heard[puffs[k].tick].clock
        const frame = heard[tick].clock - heard[tick - 1].clock
        assert.ok(early <= STEP_LEAD * LEAD_FRAME + frame + 1e-9, `${at}: the step sounded on tick ${tick} puffed ${early.toFixed(3)} s before`)
      })
    }
  }
})

// A long frame just before the gait changes: a step taken ahead on the clip the avatar leaves lands its foot, and the
// sounds hear that landing from the clip it changes to. The foot puffs once for it, not again with its sound, and every
// step sound still has its foot's puff. The same foot steps again no sooner than 0.2 s at any of these switches, so two
// puffs of one foot closer than that are one step puffed twice.
test('a frame of 100, 150 or 200 ms as the gait changes: a step taken ahead on the clip it leaves puffs once', () => {
  const switches = [
    [{ gait: 'walk', horizontalSpeed: 2 }, { gait: 'run', horizontalSpeed: 9 }],
    [{ gait: 'jog', horizontalSpeed: 5 }, { gait: 'run', horizontalSpeed: 10 }],
    [{ gait: 'run', horizontalSpeed: 10 }, { gait: 'jog', horizontalSpeed: 6 }],
    [{ gait: 'run', horizontalSpeed: 9 }, { gait: 'walk', horizontalSpeed: 1.2 }],
  ] as const
  for (const [from, to] of switches) {
    for (const long of [0.1, 0.15, 0.2]) {
      for (const change of [3, 3.2, 3.4]) {
        for (let before = 0; before <= 12; before += 2) {
          const scene = new Scene()
          let i = 0
          for (let t = 0; t < 4.5;) {
            const d = i++ === Math.round(change / DT) - before ? long : DT
            scene.tick(model(t < change ? from : to), 0, d)
            t += d
          }
          const at = `${from.gait} to ${to.gait} at ${change} s, a ${long * 1000} ms frame ${before} frames before`
          const { heard } = scene
          const puffs = puffsOf(heard)
          const lastOf = new Map<Foot, number>()
          for (const { tick, foot } of puffs) {
            const last = lastOf.get(foot)
            assert.ok(last === undefined || heard[tick].clock - heard[last].clock >= 0.2,
              `${at}: the ${foot} foot puffed on tick ${last} and again on tick ${tick}`)
            lastOf.set(foot, tick)
          }
          // a puff comes before its step lands by no more than the lead, the step the sounds hear lands within half its
          // gait's least time of the step taken, and the sound plays up to a frame after it lands
          heard.forEach((h, tick) => {
            if (h.step === undefined || h.time <= 1) return
            const gait = h.step.src === LOCOMOTION.run ? 'run' : h.step.src === LOCOMOTION.jog ? 'jog' : 'walk'
            const lead = STEP_LEAD * LEAD_FRAME + STEPS[gait].interval / 2 + (h.clock - heard[tick - 1].clock) + 1e-9
            const foot = h.step.foot
            assert.ok(puffs.some((p) => p.foot === foot && p.tick <= tick && h.clock - heard[p.tick].clock <= lead),
              `${at}: the ${h.step.foot} step sounded on tick ${tick} has no puff`)
          })
        }
      }
    }
  }
})

// A tick of the scene as the dust's steps read it, at `time` on its clock: the Movement state plays `src` at its gait,
// and the engine last reported `played` playing from `at` s into it.
function soundTick(time: number, src: string, played: string, at: number, start?: number): SoundTick {
  return {
    time, pose: { state: 'Movement', scene: 'locomotion', speed: 1, loop: true, blend: 0, entered: false },
    locomotion: { src, speed: 1, transitionSeconds: 0 }, fall: undefined, start,
    played: { src: played, speed: 1, playbackTime: at, duration: CHARACTER_ANIMATOR.clips[played].length },
    gait: src === LOCOMOTION.run ? 'run' : src === LOCOMOTION.jog ? 'jog' : 'walk', moveBlend: 2, jumpingOrFalling: false, newJump: false, height: 0, glideProp: GlideProp.CLOSED,
  }
}

// The walk's right foot is taken ahead and its clip changes before the sounds hear it: the step the jog's right foot
// takes later, which the jog's least time held back from the dust, is another step, and puffs with its sound.
test("a step taken on a clip the sounds leave unheard holds back no step of the clip after it on the same foot", () => {
  const steps = new Steps()
  const { idle, walk, jog } = LOCOMOTION
  // the walk starts from its start, its right foot's mark a frame on
  assert.deepEqual(steps.update(soundTick(0, walk, idle, 0, 0), undefined), [])
  assert.deepEqual(steps.update(soundTick(DT, walk, walk, DT), undefined), [step(walk, 'right')],
    "the walk's right foot, taken ahead")
  // the jog starts part way, its right foot's mark 0.2 s on
  assert.deepEqual(steps.update(soundTick(2 * DT, jog, walk, 2 * DT, 0.5), undefined), [])
  let time = 2 * DT
  let at = 0.5
  const taken: Footstep[] = []
  const rightMark = CHARACTER_ANIMATOR.clips[jog].length + 3 / 60
  while (at + DT < rightMark) {
    time += DT
    at += DT
    taken.push(...steps.update(soundTick(time, jog, jog, at), undefined))
  }
  assert.deepEqual(taken, [], "the jog's least time holds its right foot back from the dust")
  time += DT
  at += DT
  const heard = step(jog, 'right')
  assert.deepEqual(steps.update(soundTick(time, jog, jog, at % CHARACTER_ANIMATOR.clips[jog].length), heard, time - (at - rightMark)),
    [heard], 'the sounds hear it: it puffs with them')
})

// The walk's left foot is taken ahead and its clip changes to the jog before that foot lands. The sounds then hear the
// jog's right foot land within half the jog's least time of the left step taken: that step is the other foot's, not the
// one heard, so the right foot puffs with its sound.
test("a step the sounds hear is not the other foot's step taken ahead, however near the two land", () => {
  const steps = new Steps()
  const { idle, walk, jog } = LOCOMOTION
  const leftMark = STEP_MARKS[walk][1]
  steps.update(soundTick(0, walk, idle, 0, 0), undefined)
  let time = 0
  const taken: Footstep[] = []
  while (!taken.some((s) => s.foot === 'left')) {
    time += DT
    taken.push(...steps.update(soundTick(time, walk, walk, time), undefined))
  }
  assert.deepEqual(taken, [step(walk, 'right'), step(walk, 'left')], "the walk's right foot, then its left, taken ahead")
  const takenAt = time
  // the jog starts part way on the next tick, before the walk reaches its left foot's mark, its right foot's mark 0.147 s on
  time += DT
  assert.ok(time < leftMark)
  const length = CHARACTER_ANIMATOR.clips[jog].length
  const rightMark = length + STEP_MARKS[jog][0]
  let at = rightMark - 0.147
  assert.deepEqual(steps.update(soundTick(time, jog, walk, time, at), undefined), [])
  while (at + DT < rightMark) {
    time += DT
    at += DT
    assert.deepEqual(steps.update(soundTick(time, jog, jog, at % length), undefined), [], "the jog's least time holds its right foot back")
  }
  time += DT
  at += DT
  const heard = step(jog, 'right')
  const heardTime = time - (at - rightMark)
  const near = STEPS.jog.interval / 2
  assert.ok(Math.abs(heardTime - leftMark) < near && time - takenAt >= near, 'the left step taken lands near the one heard')
  assert.deepEqual(steps.update(soundTick(time, jog, jog, at % length), heard, heardTime), [heard], 'the right foot puffs with its sound')
})

// The walk changes to the jog seeked part way, and the engine's report names the walk for two more ticks: those ticks
// keep the seek, so the jog's left foot is taken STEP_LEAD ticks before the clip reaches its mark, not the whole seek
// sooner.
test('a seeked clip the report names late counts its marks from its seek', () => {
  const steps = new Steps()
  const { walk, jog } = LOCOMOTION
  // s into the walk at the switch, s into the jog it seeks to, and the ticks the report names the walk after the switch
  const walked = 0.2
  const seek = 0.25
  const LAG = 2
  const leftMark = STEP_MARKS[jog][1]
  assert.ok(seek > STEP_MARKS[jog][0] && seek < leftMark)
  steps.update(soundTick(0, walk, walk, walked), undefined)
  assert.deepEqual(steps.update(soundTick(DT, jog, walk, walked + DT, seek), undefined), [], 'the switch tick')
  for (let i = 2; i < 2 + LAG; i++) {
    assert.deepEqual(steps.update(soundTick(i * DT, jog, walk, walked + i * DT), undefined), [], `lag tick ${i - 1}`)
  }
  let at = seek
  for (let i = 2 + LAG; at < leftMark; i++) {
    at += DT
    const taken = steps.update(soundTick(i * DT, jog, jog, at), undefined)
    if (taken.length === 0) continue
    assert.deepEqual(taken, [step(jog, 'left')], `taken ${at.toFixed(3)} s into the jog`)
    assert.ok(leftMark - at <= STEP_LEAD * DT + 1e-9, `taken ${(leftMark - at).toFixed(3)} s before its mark`)
    return
  }
  assert.fail('the left foot is never taken')
})

// The jog is tracked at 100 Hz to past half its clip, short of where its left foot is taken, then left for an idle and
// resumed with no start while the engine still reports the idle. The resumed jog counts its marks from its start: its
// first report takes no left foot across the loop from where the old run was left, and its right foot is taken first.
test('the steps taken ahead of a gait clip resumed after a pose without marks count from its start', () => {
  const steps = new Steps()
  const { idle, jog } = LOCOMOTION
  const length = CHARACTER_ANIMATOR.clips[jog].length
  const [rightMark, leftMark] = STEP_MARKS[jog]
  const FRAME = 0.01
  const left = 36 * FRAME
  assert.ok(left > length / 2 + FRAME && left + STEP_LEAD * FRAME < leftMark)
  const idlePose: SoundTick['pose'] = { state: 'Idle', scene: 'clip', speed: 1, loop: true, blend: 0, entered: false }
  let time = 0
  steps.update(soundTick(time, jog, idle, 0, 0), undefined)
  const tracked: Footstep[] = []
  for (let k = 1; k * FRAME <= left + 1e-9; k++) {
    time += FRAME
    tracked.push(...steps.update(soundTick(time, jog, jog, k * FRAME), undefined))
  }
  assert.deepEqual(tracked, [step(jog, 'right')], 'the old run takes its right foot, not its left')
  for (let k = 1; k <= 30; k++) {
    time += FRAME
    const idling = { ...soundTick(time, jog, idle, k * FRAME), pose: idlePose }
    assert.deepEqual(steps.update(idling, undefined), [], 'the idle')
  }
  time += FRAME
  const resumed = soundTick(time, jog, idle, 31 * FRAME)
  assert.deepEqual(steps.update(resumed, undefined), [], 'the jog resumed, reported late')
  for (let k = 1; k * FRAME < rightMark; k++) {
    time += FRAME
    const taken = steps.update(soundTick(time, jog, jog, k * FRAME), undefined)
    if (taken.length === 0) continue
    assert.deepEqual(taken, [step(jog, 'right')], `taken ${(k * FRAME).toFixed(3)} s into the resumed jog`)
    const ahead = rightMark - k * FRAME
    assert.ok(ahead <= STEP_LEAD * FRAME + 1e-9, `taken ${ahead.toFixed(3)} s before its mark`)
    return
  }
  assert.fail('the right foot is never taken')
})

// A run at 60 Hz, then a report a MAX_TICK_TIME frame on: the clip passed the right foot's mark, which the sounds hear,
// and reaches the left foot's within the lead. Both puff on that tick, and neither again.
test('a tick whose report reaches past two marks takes both, and takes neither again', () => {
  const steps = new Steps()
  const { run } = LOCOMOTION
  const length = CHARACTER_ANIMATOR.clips[run].length
  const [right, left] = [length + 1 / 60, length + 17 / 60]
  const puffs: Footstep[][] = []
  let time = 0
  let at = 0.4
  // a report `frame` s on, the sounds hearing the `heard` step land `since` s before it
  const tick = (frame: number, heard?: Footstep, since = 0) => {
    time += frame
    at += frame
    puffs.push(steps.update(soundTick(time, run, run, at % length), heard, time - since))
  }
  steps.update(soundTick(time, run, run, at), undefined)
  tick(DT)
  tick(DT)
  tick(MAX_TICK_TIME, step(run, 'right'), at + MAX_TICK_TIME - right)
  assert.ok(at > right && at < left && at + STEP_LEAD * LEAD_FRAME >= left)
  assert.deepEqual(puffs.pop(), [step(run, 'right'), step(run, 'left')])
  // the sounds hear the left foot as the clip reaches its mark
  while (at + DT < left) tick(DT)
  tick(DT, step(run, 'left'), at + DT - left)
  while (at + (STEP_LEAD + 1) * DT < length + right) tick(DT)
  assert.deepEqual(puffs.flat(), [], 'the left foot heard, and the clip short of the next right foot')
})

// The sounds and the footstep dust take a foot's step by one rule, the sounds' stepAllowed. A walk reported from its
// start crosses its right foot's mark, which both take, then its left foot's on a tick that draws at random its gait,
// move blend, jump and fall state, new jump, height and glider, and how long after the right foot and past its mark
// it lands; its pose, clips and start stay the walk's. Whether that step sounds and whether the dust takes it ahead
// both follow stepAllowed. A rule added to one and not to the other on those fields fails here.
test('the sounds and the footstep dust take a step by one rule, whatever else a tick carries', () => {
  const { walk } = LOCOMOTION
  const length = CHARACTER_ANIMATOR.clips[walk].length
  const [right, left] = STEP_MARKS[walk]
  const random = seeded(4)
  const gaits: Gait[] = ['idle', 'walk', 'jog', 'run']
  const outcomes = new Set<boolean>()
  for (let i = 0; i < 2000; i++) {
    const sounds = new AvatarSounds(() => 0)
    const steps = new Steps()
    const both = (t: SoundTick) => {
      sounds.update(t)
      return { heard: sounds.heardStep, taken: steps.update(t, undefined) }
    }
    both(soundTick(0, walk, walk, 0))
    const atRight = right + 0.01
    const first = both(soundTick(DT, walk, walk, atRight))
    assert.ok(first.heard !== undefined && first.taken.length === 1, 'the right foot steps')
    const lastStep = DT - (atRight - right)
    // the left foot lands `apart` s after the right, the report `past` s after its mark
    const apart = 0.15 + 0.4 * random()
    const past = 0.02 * random()
    const atLeft = left + past
    assert.ok(atLeft + STEP_LEAD * LEAD_FRAME < length + right, 'the report and its lead reach no further mark')
    const t: SoundTick = {
      ...soundTick(lastStep + apart + past, walk, walk, atLeft),
      gait: gaits[Math.floor(random() * gaits.length)],
      moveBlend: 0.3 * random(),
      jumpingOrFalling: random() < 0.3,
      newJump: random() < 0.3,
      height: 3 * random(),
      glideProp: [GlideProp.CLOSED, GlideProp.OPENING, GlideProp.GLIDING, GlideProp.CLOSING][Math.floor(random() * 4)],
    }
    if (Math.abs(apart - STEPS[t.gait].interval) < 1e-6) continue
    const allowed = stepAllowed(t, t.time - past, lastStep)
    outcomes.add(allowed)
    const second = both(t)
    const tick = JSON.stringify({ ...t, pose: undefined, locomotion: undefined, played: undefined, apart })
    assert.equal(second.heard !== undefined, allowed, `the sounds: ${tick}`)
    assert.equal(second.taken.length > 0, allowed, `the dust: ${tick}`)
  }
  assert.deepEqual([...outcomes].sort(), [false, true], 'steps taken and steps held back')
})

// A tick restarts the playing walk while the engine still reports the old run, and the reports after it are of the
// restart. The sounds count the restart from its start; the dust takes the steps they hear. Restarted part way, before
// its left foot's mark, from near the old run's end, the first report of the restart stands more than half the clip
// back, as a loop's wrap would. Restarted from its start just before the old run's left foot lands, a lead over the
// old run would cross that foot's mark.
test('a restart of the playing clip takes the steps the sounds hear, not those of the old run or a loop wrap', () => {
  const { walk } = LOCOMOTION
  const length = CHARACTER_ANIMATOR.clips[walk].length
  const [right, left] = STEP_MARKS[walk]
  const restart = (late: number, start: number) => {
    const sounds = new AvatarSounds(() => 0)
    const steps = new Steps()
    const heard: Foot[] = []
    const puffed: Foot[] = []
    let time = 0
    const tick = (at: number, start?: number) => {
      time += DT
      const t = soundTick(time, walk, walk, at % length, start)
      sounds.update(t)
      if (sounds.heardStep !== undefined) heard.push(sounds.heardStep.foot)
      puffed.push(...steps.update(t, sounds.heardStep, sounds.stepTime).map((s) => s.foot))
    }
    tick(late)
    tick(late + DT, start)
    for (let at = start + DT; at < length + right + 0.2; at += DT) tick(at)
    return { heard, puffed }
  }
  const late = length - 0.05
  assert.ok(late - (left - 0.1) > length / 2 && late > left, 'the old run past the left foot, the restart before it')
  const partWay = restart(late, left - 0.1)
  assert.deepEqual(partWay.heard, ['left', 'right'], 'restarted part way, the sounds: the left foot, then the right')
  assert.deepEqual(partWay.puffed, partWay.heard, 'restarted part way, the dust')
  const fromStart = restart(left - 2 * DT, 0)
  assert.deepEqual(fromStart.heard, ['right', 'left', 'right'], 'restarted from its start, the sounds')
  assert.deepEqual(fromStart.puffed, fromStart.heard, 'restarted from its start, the dust')
})

// The effects of each tick as the scene's tick hands them: its time, events and steps.
class TickRecorder {
  ticks: { now: number; events: MovementEvents; steps: readonly Footstep[] }[] = []
  update(now: number, events: MovementEvents, steps: readonly Footstep[]) {
    this.ticks.push({ now, events, steps })
  }
}

// The scene's tick (soundsThenEffects, which index.ts and scene.ts both call) updates the sounds and then the effects,
// handing the effects the step its StepsAhead takes on that tick: a step handed a tick late, or not at all, fails here.
test("each tick hands the effects the step the dust takes on that tick, at the sounds' clock", () => {
  const vfx = new TickRecorder()
  const scene = new Scene(vfx)
  for (let i = 0; i < 4 * 60; i++) scene.tick(model({ gait: 'walk', horizontalSpeed: 1.5 }))
  assert.equal(vfx.ticks.length, scene.heard.length)
  assert.ok(scene.steps().length >= 4, `${scene.steps().length} steps in 4 s of walking`)
  assert.equal(puffsOf(scene.heard).length, scene.steps().length, 'a step for each step sound')
  scene.heard.forEach((h, i) => {
    assert.deepEqual(vfx.ticks[i].steps, h.dust, `tick ${i}: the steps the dust took`)
    assert.equal(vfx.ticks[i].now, h.clock, `tick ${i}: at the sounds' clock`)
  })
})

// The effects on a steep face follow its sounds: a slide puffs no footstep dust; reaching the ground at its foot is a
// landing, with its dust, after a drop of more than the landing sound's 0.5 m only; a jump pressed on the slide is an
// air jump, with its ring, and one pressed stuck on the face a ground jump, with its dust; getting stuck on the face
// after a slide is a landing, as the animation stands there.
test("a slide down a steep face puffs no footstep dust, and its foot, a jump on it and its ring follow their sounds", () => {
  // running on the ground, then `ticks` sliding down a 60 degree face, then the ground at its foot: drops of 0.46 m
  // and 0.51 m either side of the landing sound's, and a long one
  for (const ticks of [19, 20, 80]) {
    const recorder = new Recorder()
    const player = new EventPlayer(recorder.vfx)
    player.moving = { gait: 'run', horizontalSpeed: 6 }
    player.ticks(120, true)
    const running = recorder.thrown.length
    assert.ok(running > 0, 'running on the ground puffs')
    const top = player.s.y
    player.ticks(ticks, false, on(60))
    assert.equal(recorder.thrown.length, running, `${ticks} ticks of a slide: no footstep puff`)
    player.tick(true)
    const drop = top - player.s.y
    player.ticks(30, true)
    const { jumps, landings } = dustAndSounds(player.scene.heard)
    assert.deepEqual(landings[0], landings[1], `a slide's drop of ${drop.toFixed(2)} m: the landing's dust with its sound`)
    assert.deepEqual(landings[1], drop > 0.5 ? [120 + ticks] : [], `a slide's drop of ${drop.toFixed(2)} m`)
    assert.deepEqual(jumps, [[], []])
    assert.deepEqual(player.ticksOf('airJump'), [])
  }
  for (const stuck of [false, true]) {
    const player = new EventPlayer()
    player.ticks(60, true)
    player.ticks(20, false, on(60, stuck))
    player.press()
    player.tick(false, 1, on(60, stuck))
    player.release()
    player.ticks(40, false, on(60, stuck))
    const { jumps } = dustAndSounds(player.scene.heard)
    const ring = ringAndSound(player.scene.heard)
    assert.deepEqual(jumps[0], jumps[1], 'the jump dust with its sound')
    assert.deepEqual(ring[0], ring[1], 'the ring with its sound')
    assert.deepEqual([jumps[0], ring[0]], stuck ? [[80], []] : [[], [80]], stuck ? 'stuck: a ground jump' : 'sliding: an air jump')
  }
  // stuck on the face after a long slide: the model finds no ground under the avatar, but the animation, reading the
  // slope the scene hands it, stands there, so the scene lands, with the landing's dust and sound, on the first stuck
  // tick
  const player = new EventPlayer()
  player.ticks(60, true)
  player.ticks(80, false, on(60))
  player.ticks(30, false, on(60, true))
  const { landings } = dustAndSounds(player.scene.heard)
  assert.deepEqual(landings[0], landings[1], 'stuck: the landing dust with its sound')
  assert.deepEqual(landings[1], [140], 'stuck after the slide: a landing')
})
