import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AvatarAnchorPointType, AvatarAttach, AvatarMovementInfo, engine, Entity, ParticleSystem, PBParticleSystem,
  PBParticleSystem_PlaybackState, PBParticleSystem_SimulationSpace, Transform,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import { ModelState } from '../src/animation-parameters'
import {
  ANKLE_HEIGHT, BurstEmitters, BurstPool, DUST, DUST_FRAMES, DUST_INTERVAL, DUST_SHEET, DUST_SIDES, DUST_TICK, dustSheet,
  Emitter, FOOT_DUST, FootDust, Glide, GLIDER_WIND, GliderWind, JOG_DUST, LEAD_FRAME, LocomotionVfx, MovementEvents, RING,
  RING_SIDES, ringSheet, ROLL_ARC, RUN_DUST, slotsFor, STEP_LEAD, StepGait, StepsAhead, Wind, WIND_PARTICLES,
} from '../src/locomotion-vfx'
import { CHARACTER_ANIMATOR, LOCOMOTION } from '../src/character-animator'
import { AIR_JUMP_SOUND, Foot, Footstep, SoundTick, STEP_MARKS, STEPS } from '../src/sounds'
import { AIR_JUMP_COOLDOWN, MAX_TICK_TIME } from '../src/constants'
import { GlideProp } from '../src/glide-prop'
import { noSlope, Slope } from '../src/slope'
import { initialVState } from '../src/vertical'
import {
  DUST_SIDES as BAKED_SIDES, DUST_TILES, dustFile, LUMP_OPACITY, LUMP_SIZE, RING_OPACITY, RING_SIDES as BAKED_RING_SIDES,
  RING_SIZE, ringFile,
} from '../tools/textures'
import { DT, model, on, Player } from './player'
import { seeded } from './random'
import { Heard, name, Scene, STEP } from './scene'

const NONE: MovementEvents = { jump: false, airJump: false, landing: false }
const GROUND: Glide = { gliding: false, horizontalSpeed: 0 }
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

// An emitter that records its bursts, and for the feet whether each is the run's, and accepts them while `accepting`.
class Recorder implements Emitter {
  bursts: number[] = []
  gaits: StepGait[] = []
  feet: Foot[] = []
  ticks = 0
  accepting = true
  tick() { this.ticks += 1 }
  burst(now: number, gait?: StepGait, foot?: Foot) {
    if (this.accepting) {
      this.bursts.push(now)
      if (gait !== undefined) this.gaits.push(gait)
      if (foot !== undefined) this.feet.push(foot)
    }
    return this.accepting
  }
}

// A wind that records the glide of each tick.
class WindRecorder implements Wind {
  updates: [boolean, number][] = []
  update(gliding: boolean, horizontalSpeed: number) { this.updates.push([gliding, horizontalSpeed]) }
}

test('dust puffs at most once a DUST_INTERVAL for jumps and for landings apart; the ring every air jump', () => {
  const dust = new Recorder()
  const ring = new Recorder()
  const feet = new Recorder()
  const vfx = new LocomotionVfx(dust, ring, feet, new WindRecorder())
  vfx.update(1, { ...NONE, jump: true }, [], GROUND)
  vfx.update(1.1, { ...NONE, landing: true }, [], GROUND) // a landing does not wait for the jump's puff
  vfx.update(1.2, { ...NONE, jump: true }, [], GROUND) // too soon after the last jump puff
  vfx.update(1.25, { ...NONE, jump: true }, [], GROUND)
  vfx.update(1.3, { ...NONE, landing: true }, [], GROUND) // too soon after the last landing puff
  vfx.update(1.3, { ...NONE, airJump: true }, [], GROUND)
  vfx.update(1.31, { ...NONE, airJump: true }, [], GROUND)
  assert.deepEqual(dust.bursts, [1, 1.1, 1 + DUST_INTERVAL])
  assert.deepEqual(ring.bursts, [1.3, 1.31])
  assert.equal(dust.ticks, 7, 'the pools advance on every tick, with or without an event')
  assert.equal(ring.ticks, 7)
  assert.equal(feet.ticks, 7)
  assert.deepEqual(feet.bursts, [], 'no footstep')
})

test('a puff the pool drops does not hold the next one back', () => {
  const dust = new Recorder()
  const vfx = new LocomotionVfx(dust, new Recorder(), new Recorder(), new WindRecorder())
  dust.accepting = false
  vfx.update(1, { ...NONE, jump: true }, [], GROUND)
  dust.accepting = true
  vfx.update(1.1, { ...NONE, jump: true }, [], GROUND)
  assert.deepEqual(dust.bursts, [1.1])
})

test('a pool slot plays until its particles are gone, stops for two ticks, and is armed again on the third', () => {
  const pool = new BurstPool(1, 0.2)
  assert.deepEqual(pool.tick(0), [])
  assert.equal(pool.claim(0), 0)
  assert.deepEqual(pool.tick(0.1), [])
  assert.equal(pool.claim(0.1), undefined, 'still playing')
  assert.deepEqual(pool.tick(0.2), [0], 'its particles are gone: it stops')
  assert.equal(pool.claim(0.2), undefined, 'stopped on this tick: playing again now would reach the engine with the stop')
  assert.deepEqual(pool.tick(0.25), [])
  assert.equal(pool.claim(0.25), undefined, 'stopped on the last tick: the engine may read both ticks at once')
  assert.deepEqual(pool.tick(0.3), [])
  assert.equal(pool.claim(0.3), 0)
})

test("the pool's slots take turns: a burst takes the first armed slot from the one after the last taken", () => {
  // a burst every half second on ticks of 0.1 s: each slot is armed again long before the next burst
  const pool = new BurstPool(3, 0.2)
  const claims: (number | undefined)[] = []
  for (let k = 0; k <= 25; k++) {
    pool.tick(k / 10)
    if (k % 5 === 0) claims.push(pool.claim(k / 10))
  }
  assert.deepEqual(claims, [0, 1, 2, 0, 1, 2], 'each burst on the next slot, though the first is armed again')
})

test('the pool plays as many bursts at once as it has slots and drops the rest', () => {
  const pool = new BurstPool(DUST.poolSize, 0.2)
  pool.tick(0)
  const claimed = Array.from({ length: DUST.poolSize + 2 }, () => pool.claim(0))
  assert.deepEqual(claimed, [...Array.from({ length: DUST.poolSize }, (_, i) => i), undefined, undefined])
})

// The bursts a pool of `size` slots drops over 20 s for events as often as `interval` allows, `streams` at a time (a
// jump and a landing on one tick), on ticks of `tick()` s.
function droppedBy(size: number, lifetime: number, interval: number, tick: () => number, streams = 1): number {
  const pool = new BurstPool(size, lifetime)
  let last = -Infinity
  let dropped = 0
  for (let now = 0; now < 20; now += tick()) {
    pool.tick(now)
    if (now - last < interval) continue
    last = now
    for (let i = 0; i < streams; i++) if (pool.claim(now) === undefined) dropped += 1
  }
  return dropped
}

// Four ticks of `longest` s at a time, then eight of 1 ms: a slot is held the longest past its burst's lifetime while
// the events come as often as their interval allows.
function bunched(longest: number): () => number {
  let i = 0
  return () => (i++ % 12 < 4 ? longest : 0.001)
}

// Ticks up to `longest` s: even ones, bunched ones, and 20 seeded runs of short ticks and long ones.
function ticksUpTo(longest: number): (() => number)[] {
  const even = [1 / 60, 1 / 30, longest / 2, longest].map((t) => () => t)
  const uneven = Array.from({ length: 20 }, (_, seed) => {
    const random = seeded(seed + 1)
    return () => (random() < 0.5 ? 0.001 : longest * (0.5 + random() / 2))
  })
  return [...even, bunched(longest), ...uneven]
}

test('slotsFor holds every burst of events as often as their interval allows, on any ticks up to its longest', () => {
  const effects: [number, number, number][] = [
    [RING.particles.lifetime!, AIR_JUMP_COOLDOWN, MAX_TICK_TIME],
    [DUST.particles.lifetime!, DUST_INTERVAL, DUST_TICK],
    // a longer lifetime, a shorter interval, a lifetime past a whole tick
    [0.6, AIR_JUMP_COOLDOWN, MAX_TICK_TIME],
    [DUST.particles.lifetime!, 0.1, DUST_TICK],
    [0.3, 0.4, MAX_TICK_TIME],
  ]
  for (const [lifetime, interval, longest] of effects) {
    const slots = slotsFor(lifetime, interval, longest)
    for (const tick of ticksUpTo(longest)) {
      assert.equal(droppedBy(slots, lifetime, interval, tick), 0, `${slots} slots: ${lifetime} s every ${interval} s`)
    }
  }
  // the jump's dust: a slot fewer drops some, on ticks short enough for the events to come their interval apart
  const [lifetime, interval, longest] = effects[1]
  assert.ok(droppedBy(slotsFor(lifetime, interval, longest) - 1, lifetime, interval, () => 0.001) > 0, 'a slot fewer drops some')
  assert.equal(slotsFor(0.6, AIR_JUMP_COOLDOWN, MAX_TICK_TIME), 4, 'a longer lifetime takes more slots')
})

// The bursts a pool of `size` slots drops over 20 s for events made as often as `interval` allows by a clock that runs
// within the ticks of `tick()` s, each burst on the tick its event falls in, from each of 25 starts within a tick.
function droppedWithin(size: number, lifetime: number, interval: number, tick: () => number): number {
  let dropped = 0
  for (let start = 0; start < 0.25; start += 0.01) {
    const pool = new BurstPool(size, lifetime)
    let next = start
    for (let now = 0; now < 20;) {
      now += tick()
      pool.tick(now)
      for (; next <= now; next += interval) if (pool.claim(now) === undefined) dropped += 1
    }
  }
  return dropped
}

test("the ring's pool holds every air jump, and the dust's every jump and landing, on any ticks up to their longest", () => {
  // air jumps as close as their cooldown by the model's clock, each ring on the tick its press falls in
  const ring = (size: number, tick: () => number) => droppedWithin(size, RING.particles.lifetime!, AIR_JUMP_COOLDOWN, tick)
  for (const tick of ticksUpTo(MAX_TICK_TIME)) assert.equal(ring(RING.poolSize, tick), 0, 'air jumps')
  assert.equal(RING.poolSize % RING_SIDES, 0, "whole rounds of the ring's sides")
  assert.ok(ring(RING.poolSize - RING_SIDES, () => MAX_TICK_TIME) > 0, 'a round fewer drops some')
  const dust = (size: number, tick: () => number) => droppedBy(size, DUST.particles.lifetime!, DUST_INTERVAL, tick, 2)
  for (const tick of ticksUpTo(DUST_TICK)) assert.equal(dust(DUST.poolSize, tick), 0, 'a jump and a landing on each tick')
  assert.ok(dust(DUST.poolSize - 1, bunched(DUST_TICK)) > 0, 'a slot fewer drops some')
})

// The highest and lowest particle counts of a burst effect: its bursts that always play, and all of them.
function counts(particles: PBParticleSystem): [number, number] {
  const bursts = particles.bursts?.values ?? []
  const always = bursts.filter((b) => (b.probability ?? 1) >= 1).reduce((n, b) => n + b.count, 0)
  return [always, bursts.reduce((n, b) => n + b.count, 0)]
}

// The frame of the dust's sheet a particle shows `t` into its life (0 to 1), as the engine picks it: from its age,
// wrapping past the last frame (crates/particle_system, sprite_sheet.wgsl).
const frameAt = (particles: PBParticleSystem, t: number) =>
  Math.floor(t * particles.lifetime! * particles.spriteSheet!.framesPerSecond!) % DUST_FRAMES

// The frame a lump is last drawn in at `fps` frames a second, its frames drawn `phase` (0 to 1) of a frame after its
// birth: the engine draws a particle while its age is under its lifetime.
function lastFrameDrawn(particles: PBParticleSystem, fps: number, phase: number): number {
  const lifetime = particles.lifetime!
  let age = phase / fps
  while (age + 1 / fps < lifetime) age += 1 / fps
  return frameAt(particles, age / lifetime)
}

// The lumps' sizes against the reference's are locomotion-vfx-reference.test.ts's; how high they rise and how far
// they drift next to the avatar show only in the running client.
test("a puff of dust: two or more lumps of unlike sizes thrown up and straight back across a wide cone, left where they were thrown; a jump's and a landing's thrown faster across a wider one, and longer lived", () => {
  const axis = ({ rotation }: { rotation: Quaternion.ReadonlyQuaternion }) => Vector3.rotate(Vector3.Forward(), rotation)
  const cone = ({ particles }: typeof DUST) => (particles.shape?.$case === 'cone' ? particles.shape.cone : {})
  assert.deepEqual(counts(FOOT_DUST.particles), [2, 4], "a walking step's: two lumps, and up to two more")
  assert.deepEqual(counts(DUST.particles), [2, 3], "a jump's and a landing's: two, and up to one more")
  for (const effect of [DUST, FOOT_DUST]) {
    const { particles } = effect
    assert.ok(particles.maxParticles! >= counts(particles)[1], 'room for every lump of a burst')
    assert.equal(particles.simulationSpace, PBParticleSystem_SimulationSpace.PSS_WORLD, 'left where they were thrown')
    // along the cone's axis, the emitter's forward turned from the avatar's
    const a = axis(effect)
    assert.ok(a.y > 0 && a.z < 0, `up and back: ${JSON.stringify(a)}`)
    assert.ok(Math.abs(a.x) < 1e-6, 'straight back')
    // the cone throws a lump further from its axis the further out on its disc it starts: from the axis to its rim's
    // angle, wide enough that one lump rises while another skims back near the ground
    const { angle = 0 } = cone(effect)
    const elevation = (Math.asin(a.y) * 180) / Math.PI
    assert.ok(elevation - angle <= 10 && elevation + angle >= 80, `from ${elevation - angle} to ${elevation + angle} degrees up`)
    const { start, end } = particles.initialSize!
    assert.ok(end >= 1.25 * start, `lumps of ${start} to ${end} m: unlike in size`)
  }
  const strip = (p: PBParticleSystem) => ({
    ...p, initialVelocitySpeed: undefined, initialSize: undefined, shape: undefined, maxParticles: undefined, bursts: undefined,
    lifetime: undefined, spriteSheet: undefined,
  })
  assert.deepEqual(strip(DUST.particles), strip(FOOT_DUST.particles), "a jump's lumps: a step's, otherwise")
  const speed = ({ particles }: typeof DUST) => particles.initialVelocitySpeed!
  assert.ok(speed(DUST).start > speed(FOOT_DUST).start, "a jump's faster")
  assert.ok(cone(DUST).angle! > cone(FOOT_DUST).angle!, "a jump's wider")
  assert.ok(DUST.particles.lifetime! > FOOT_DUST.particles.lifetime!, "a jump's longer lived")
})

test("every lump plays a sheet once over its life, grown at once, held, then melting away: the dust's, and the ring's that holds for longer", () => {
  assert.equal(DUST_SIDES, BAKED_SIDES, 'a sheet for each side the tool bakes')
  assert.equal(RING_SIDES, BAKED_RING_SIDES, "a ring's sheet for each side the tool bakes")
  for (let side = 0; side < DUST_SIDES; side++) assert.equal(dustSheet(side), `assets/textures/${dustFile(side)}`)
  for (let side = 0; side < RING_SIDES; side++) assert.equal(ringSheet(side), `assets/textures/${ringFile(side)}`)
  assert.equal(dustSheet(DUST_SIDES + 1), dustSheet(1), 'the sides go round')
  assert.equal(ringSheet(RING_SIDES + 1), ringSheet(1))
  for (const { particles, sheet } of [DUST, RING, FOOT_DUST, JOG_DUST, RUN_DUST]) {
    assert.equal(particles.texture?.src, sheet(0))
    const { tilesX, tilesY, framesPerSecond } = particles.spriteSheet!
    assert.deepEqual([tilesX, tilesY], [DUST_TILES.x, DUST_TILES.y], "the baked sheet's tiles")
    assert.ok(Math.abs(framesPerSecond! * particles.lifetime! - DUST_FRAMES) < 1e-9, 'every frame once over its life')
    assert.equal(particles.sizeOverTime, undefined, 'the sheet shrinks the lump')
    assert.equal(frameAt(particles, 0), 0)
    assert.equal(frameAt(particles, 0.999), DUST_FRAMES - 1)
  }
  assert.equal(RING.sheet, ringSheet)
  for (const { sheet } of [DUST, FOOT_DUST, JOG_DUST, RUN_DUST]) assert.equal(sheet, dustSheet)
  for (const [size, opacity] of [[LUMP_SIZE, LUMP_OPACITY], [RING_SIZE, RING_OPACITY]]) {
    assert.equal(DUST_FRAMES, size.length)
    assert.ok(size[0] >= 0.8, 'a lump from its first frame')
    assert.equal(Math.max(...size), 1)
    assert.ok(opacity.slice(0, DUST_FRAMES / 2).every((a) => a === 1), 'opaque through the first half of its life')
    for (let f = 1; f < DUST_FRAMES; f++) assert.ok(opacity[f] <= opacity[f - 1], `no brighter at frame ${f}`)
  }
  // the ring's lump whole for longer: at full size through the first five of its frames, and still most of it in the
  // sixth
  assert.ok(RING_SIZE.slice(1, 5).every((x) => x === 1) && RING_SIZE[5] >= 0.8 && RING_OPACITY[5] >= 0.9)
  for (let f = 0; f < DUST_FRAMES; f++) assert.ok(RING_SIZE[f] >= LUMP_SIZE[f] || f >= DUST_FRAMES - 2, `frame ${f}`)
})

test('a lump melts away by its end at any frame rate from 20 fps: the last frame drawn shows it small and faint', () => {
  for (const { particles, sheet } of [DUST, RING, FOOT_DUST, JOG_DUST, RUN_DUST]) {
    const [size, opacity] = sheet === ringSheet ? [RING_SIZE, RING_OPACITY] : [LUMP_SIZE, LUMP_OPACITY]
    for (const fps of [20, 24, 30, 40, 60, 144]) {
      for (let phase = 0; phase < 1; phase += 0.05) {
        const last = lastFrameDrawn(particles, fps, phase)
        assert.ok(last >= DUST_FRAMES - 2, `at ${fps} fps the last frame drawn is ${last}, not a wrapped first frame`)
        assert.ok(size[last] <= 0.3 && opacity[last] <= 0.2,
          `at ${fps} fps, phase ${phase.toFixed(2)}: last drawn at frame ${last}, ${size[last]} its size, ${opacity[last]} opaque`)
      }
    }
  }
})

test("the dust is white, turning light blue as it goes, and opaque: the sheet's lumps carry the shading and the fade", () => {
  const { start, end } = DUST.particles.colorOverTime!
  assert.deepEqual(start, Color4.White())
  assert.ok(end!.b > end!.g && end!.g > end!.r && end!.r >= 0.7, 'light blue at its end')
  assert.equal(end!.a, 1)
})

// How wide the ring grows over time shows only in the running client: its lumps melt as it widens.
test("an air jump's ring: a dozen white lumps, smaller and larger, thrown out level from a disc at one speed", () => {
  const { particles, rotation } = RING
  assert.deepEqual(counts(particles), [12, 12])
  assert.ok(particles.maxParticles! >= 12, 'room for every lump')
  const { start: smallest, end: largest } = particles.initialSize!
  assert.ok(largest >= 1.5 * smallest, `lumps of ${smallest} to ${largest} m: unlike enough to read one by one`)
  assert.equal(particles.colorOverTime, undefined, 'white to the end: the engine keeps a particle white without one')
  const { start: speed, end: fastest } = particles.initialVelocitySpeed!
  assert.equal(fastest, speed, 'all at one speed')
  assert.ok(Vector3.distance(Vector3.rotate(Vector3.Forward(), rotation), Vector3.Up()) < 1e-6, 'a cone turned up')
  assert.ok(particles.shape?.$case === 'cone')
  assert.equal(particles.shape.cone.angle, 90, 'its rim particles leave level')
})

test('the emitters ride on the player: children of its entity at its feet, and a burst plays them where they are', () => {
  const emitters = new BurstEmitters(RING)
  // the emitters this pool's init adds, whatever other tests left in the engine
  const before = new Set([...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity))
  emitters.init(engine.PlayerEntity)
  const entities = [...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity).filter((e) => !before.has(e))
  assert.equal(entities.length, RING.poolSize)
  const atFeet = (entity: Entity) => {
    const { parent, position } = Transform.get(entity)
    assert.equal(parent, engine.PlayerEntity, 'parented to the player, so the engine places it where the player is now')
    assert.deepEqual(position, Vector3.Zero(), "at the player's origin, its feet")
  }
  entities.forEach(atFeet)
  const playing = () => entities.filter((e) => ParticleSystem.get(e).playbackState === PBParticleSystem_PlaybackState.PS_PLAYING)
  assert.deepEqual(playing(), [], 'the pool waits stopped')

  // the player has moved since the scene last read its position: the burst writes none
  Transform.createOrReplace(engine.PlayerEntity, { position: Vector3.create(3, 1, 4) })
  emitters.tick(5)
  assert.ok(emitters.burst(5))
  const [entity] = playing()
  assert.deepEqual(playing(), [entity])
  atFeet(entity)

  const lifetime = RING.particles.lifetime!
  emitters.tick(5 + lifetime - 0.01)
  assert.deepEqual(playing(), [entity])
  emitters.tick(5 + lifetime)
  assert.deepEqual(playing(), [])
  assert.equal(ParticleSystem.get(entity).playbackState, PBParticleSystem_PlaybackState.PS_STOPPED)
})

test("a pool's emitters show the lump from their own sides in turn, so one puff or ring after another shows another side", () => {
  const pools = [
    ['jump dust', DUST, DUST_SIDES, DUST_INTERVAL],
    ['air jump ring', RING, RING_SIDES, AIR_JUMP_COOLDOWN],
  ] as const
  for (const [effect, pool, sides, interval] of pools) {
    const emitters = new BurstEmitters(pool)
    const before = new Set([...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity))
    emitters.init(engine.PlayerEntity, 1)
    const entities = [...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity).filter((e) => !before.has(e))
    const sheet = (e: Entity) => ParticleSystem.get(e).texture?.src
    assert.deepEqual(entities.map(sheet), entities.map((_, i) => pool.sheet(1 + i)), `${effect}: from the side it starts at, each the next`)
    assert.equal(new Set(entities.map(sheet)).size, Math.min(pool.poolSize, sides))
    const playing = (e: Entity) => ParticleSystem.get(e).playbackState === PBParticleSystem_PlaybackState.PS_PLAYING
    // the sheet of each burst, one every interval on ticks at 60 Hz, round the pool twice
    const shown: (string | undefined)[] = []
    for (let k = 0; k < 2 * pool.poolSize; k++) {
      const now = 10 + k * interval
      if (k > 0) for (let t = now - interval + DT; t < now; t += DT) emitters.tick(t)
      emitters.tick(now)
      const was = entities.filter(playing)
      assert.ok(emitters.burst(now))
      shown.push(...entities.filter((e) => playing(e) && !was.includes(e)).map(sheet))
    }
    assert.equal(shown.length, 2 * pool.poolSize)
    for (let i = 1; i < shown.length; i++) assert.notEqual(shown[i], shown[i - 1], `${effect}: bursts ${i - 1} and ${i} from one side`)
    assert.equal(new Set(shown).size, Math.min(pool.poolSize, sides), `${effect}: every side in turn`)
  }
})

test('footstep dust puffs on each tick its step sounds, at any gap the sounds leave, and on no other', () => {
  const feet = new Recorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder())
  vfx.update(1, NONE, [], GROUND) // no step this tick
  vfx.update(2, NONE, [step(LOCOMOTION.walk, 'right')], GROUND)
  vfx.update(2.1, NONE, [step(LOCOMOTION.jog, 'left')], GROUND)
  vfx.update(2.2, NONE, [step(LOCOMOTION.run, 'left')], GROUND)
  vfx.update(2.25, NONE, [], GROUND)
  assert.deepEqual(feet.bursts, [2, 2.1, 2.2])
  assert.deepEqual(feet.gaits, ['walk', 'jog', 'run'], "each gait's puff on its step")
  assert.deepEqual(feet.feet, ['right', 'left', 'left'], 'at the foot the step names')
})

// Ticks of 1/30 s that vary by up to 33 ms either way.
const TICK = 1 / 30, JITTER = 0.033

// `seconds` of steady stepping at `gait` and `speed` on ticks of `dt()` s: the scene's animation, sounds and effects
// (scene.ts), wired as index.ts wires them. The ticks that sound a step, and the feet's puffs.
function stepDust(gait: ModelState['gait'], speed: number, dt: () => number, seconds = 20) {
  const feet = new Recorder()
  const scene = new Scene(new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder()))
  for (let t = 0; t < seconds;) {
    const d = dt()
    scene.tick(model({ gait, horizontalSpeed: speed }), 0, d)
    t += d
  }
  const sounded = scene.heard.filter((h) => h.sounds.some((s) => STEP.test(s)))
  return { heard: scene.heard, sounded, feet }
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
      const { heard, sounded, feet } = stepDust(gait, speed, dt)
      const at = `${gait} ${ticks}`
      assert.ok(heard.every((h) => (h.step !== undefined) === h.sounds.some((s) => STEP.test(s))),
        `${at}: the sounds hand a step on each tick that sounds one, and on no other`)
      const { puffs, sounds } = puffsForSounds(heard, at, ticks === '60 Hz' ? DT : TICK + JITTER)
      const taken = puffsOf(heard)
      assert.deepEqual(feet.bursts, taken.map((p) => heard[p.tick].clock), `${at}: the effects puff on the ticks they take a step`)
      assert.deepEqual(feet.feet, taken.map((p) => p.foot), `${at}: at the foot of each step`)
      early += sounds.filter((tick, k) => puffs[k] < tick).length
      // after a second to reach the gait
      const steady = sounded.filter((h) => h.time > 1)
      assert.ok(steady.length >= 2 * 19 / length - 1, `${at}: ${steady.length} steps of a ${length} s cycle in 19 s`)
      assert.ok(steady.every((h) => h.played?.src === clip), `${at}: plays ${name(clip)}`)
      assert.ok(steady.every((h, i) => i === 0 || h.step?.foot !== steady[i - 1].step?.foot), `${at}: the feet take turns`)
      const gaitsSteady = taken.flatMap((p, i) => (heard[p.tick].time > 1.5 ? [feet.gaits[i]] : []))
      assert.ok(gaitsSteady.every((g) => g === gait), `${at}: the ${gait}'s puffs on the ${gait}'s steps`)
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
  const steps = new StepsAhead()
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
  const steps = new StepsAhead()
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

// A run at 60 Hz, then a report a MAX_TICK_TIME frame on: the clip passed the right foot's mark, which the sounds hear,
// and reaches the left foot's within the lead. Both puff on that tick, and neither again.
test('a tick whose report reaches past two marks takes both, and takes neither again', () => {
  const steps = new StepsAhead()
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

// The effects of each tick as the scene's tick hands them: its time, events, step and glide.
class TickRecorder {
  ticks: { now: number; events: MovementEvents; steps: readonly Footstep[]; glide: Glide }[] = []
  update(now: number, events: MovementEvents, steps: readonly Footstep[], glide: Glide) {
    this.ticks.push({ now, events, steps, glide })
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

test("a footstep puff the foot's emitter drops does not hold the next step's back", () => {
  const feet = new Recorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder())
  feet.accepting = false
  vfx.update(1, NONE, [step(LOCOMOTION.run)], GROUND)
  feet.accepting = true
  vfx.update(1.1, NONE, [step(LOCOMOTION.run)], GROUND)
  assert.deepEqual(feet.bursts, [1.1])
})

test("the effects hand each tick's glide to the glider wind", () => {
  const wind = new WindRecorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), new Recorder(), wind)
  vfx.update(1, NONE, [], GROUND)
  vfx.update(1.1, NONE, [], { gliding: true, horizontalSpeed: 6 })
  assert.deepEqual(wind.updates, [[false, 0], [true, 6]])
})

// The pose the engine writes back to a foot's attached entity: its position from the player's, not turned into the
// player's facing, and its rotation from the player's.
function writeBack(foot: Entity, position: Vector3.ReadonlyVector3, rotation = Quaternion.Identity()) {
  Transform.createOrReplace(foot, { position: Vector3.clone(position), rotation })
}

// The player's entity facing `heading` degrees about the vertical, as the engine writes it.
function facing(heading: number) {
  Transform.createOrReplace(engine.PlayerEntity, { position: Vector3.create(8, 0, 8), rotation: Quaternion.fromEulerDegrees(0, heading, 0) })
}

// A foot's emitters, under its attached entity.
function emittersOf(foot: Entity): Entity[] {
  return [...engine.getEntitiesWith(Transform, ParticleSystem)].filter(([, t]) => t.parent === foot).map(([e]) => e)
}
const playing = (e: Entity) => ParticleSystem.get(e).playbackState === PBParticleSystem_PlaybackState.PS_PLAYING
const puffing = (foot: Entity) => emittersOf(foot).filter(playing)

test("a footstep puffs at the foot its step names, at its sole, up and back whatever the foot's turn", () => {
  const footDust = new FootDust()
  footDust.init()
  const [left, right] = footDust.feet
  assert.equal(AvatarAttach.get(left).anchorPointId, AvatarAnchorPointType.AAPT_LEFT_FOOT)
  assert.equal(AvatarAttach.get(right).anchorPointId, AvatarAnchorPointType.AAPT_RIGHT_FOOT)
  assert.equal(emittersOf(left).length, FOOT_DUST.poolSize + JOG_DUST.poolSize + RUN_DUST.poolSize)
  // the emitter's place from the player: its own, turned and moved by the foot's
  const puffs = (foot: Entity, at: Vector3.ReadonlyVector3) => {
    const [emitter] = puffing(foot)
    const bone = Transform.get(foot)
    const { position, rotation } = Transform.get(emitter)
    const axis = Vector3.rotate(Vector3.Forward(), Quaternion.multiply(bone.rotation, rotation))
    // the walk's axis from the player, up and back
    const upAndBack = Vector3.rotate(Vector3.Forward(), FOOT_DUST.rotation)
    assert.ok(upAndBack.y > 0 && upAndBack.z < 0 && Math.abs(upAndBack.x) < 1e-6)
    assert.ok(Vector3.distance(axis, upAndBack) < 1e-6, `throws along ${JSON.stringify(axis)}`)
    const start = Vector3.add(bone.position, Vector3.rotate(position, bone.rotation))
    assert.ok(Vector3.distance(start, at) < 1e-6, `starts at ${JSON.stringify(start)}`)
  }

  // a heel strike, walking east: the left foot comes down 0.35 m ahead on its heel, its ankle 0.12 m up; the right
  // pushes off 0.3 m behind on its toes, its ankle lower
  facing(90)
  const leftTurn = Quaternion.fromEulerDegrees(20, 70, -100)
  const rightTurn = Quaternion.fromEulerDegrees(-35, 10, 80)
  writeBack(left, Vector3.create(0.35, 0.12, -0.1), leftTurn)
  writeBack(right, Vector3.create(-0.3, 0.08, 0.1), rightTurn)
  footDust.tick(1)
  assert.ok(footDust.burst(1, 'walk', 'left'))
  assert.equal(puffing(left).length, 1, "the left foot's step")
  assert.deepEqual(puffing(right), [])
  puffs(left, Vector3.create(0.35, 0.02, -0.1))

  // the next step, the right foot's, facing west, on the ground
  facing(270)
  writeBack(left, Vector3.create(0.3, 0.1, 0), leftTurn)
  writeBack(right, Vector3.create(-0.35, 0.05, 0), rightTurn)
  footDust.tick(1.5)
  assert.ok(footDust.burst(1.5, 'walk', 'right'))
  assert.equal(puffing(right).length, 1, "the right foot's step")
  puffs(right, Vector3.create(-0.35, 0, 0))

  // up a stair: the left foot stands a step above the player's feet
  facing(0)
  writeBack(left, Vector3.create(0, 0.3, 0.3), leftTurn)
  writeBack(right, Vector3.create(0, 0.05, -0.2), rightTurn)
  footDust.tick(2)
  assert.ok(footDust.burst(2, 'walk', 'left'))
  assert.equal(puffing(left).length, 1, "the left foot's step, higher")
  puffs(left, Vector3.create(0, 0.3 - ANKLE_HEIGHT, 0.3))

  // the right foot's step with the left foot further forward: the step's foot, wherever the feet stand
  footDust.tick(2.5)
  assert.ok(footDust.burst(2.5, 'walk', 'right'))
  assert.equal(puffing(right).length, 1, "the right foot's step, behind")
  puffs(right, Vector3.create(0, 0, -0.2))
})

test("a foot's two emitters play two puffs at a time: a third step on the same foot is dropped, the other foot's is free", () => {
  const footDust = new FootDust()
  footDust.init()
  const [left, right] = footDust.feet
  facing(0)
  writeBack(left, Vector3.create(0, 0.1, 0.3))
  writeBack(right, Vector3.create(0, 0.1, -0.3))
  footDust.tick(1)
  assert.ok(footDust.burst(1, 'walk', 'left'))
  footDust.tick(1.1)
  assert.ok(footDust.burst(1.1, 'walk', 'left'), 'the left foot again, on its second emitter')
  assert.equal(puffing(left).length, 2)
  footDust.tick(1.15)
  assert.equal(footDust.burst(1.15, 'walk', 'left'), false, "both of the left foot's emitters are still puffing")
  assert.ok(footDust.burst(1.15, 'walk', 'right'))
  assert.equal(puffing(right).length, 1)
})

test("a jogging and a running step's puffs: lumps kicked back low along the ground, each gait from its own two emitters on the foot", () => {
  const axis = ({ rotation }: { rotation: Quaternion.ReadonlyQuaternion }) => Vector3.rotate(Vector3.Forward(), rotation)
  for (const effect of [JOG_DUST, RUN_DUST]) {
    assert.equal(effect.poolSize, FOOT_DUST.poolSize)
    const a = axis(effect)
    assert.ok(a.z < 0 && a.y >= 0 && Math.abs(a.x) < 1e-6, `back: ${JSON.stringify(a)}`)
    assert.ok(a.y < axis(FOOT_DUST).y, "lower than a walking step's")
    const { angle } = effect.particles.shape!.$case === 'cone' ? effect.particles.shape!.cone : { angle: 0 }
    // the highest a lump of the puff is thrown, above the ground
    const highest = (Math.asin(a.y) * 180) / Math.PI + angle!
    assert.ok(highest <= 25, `thrown at most ${highest.toFixed(1)} degrees up`)
    assert.ok(effect.particles.initialVelocitySpeed!.start >= FOOT_DUST.particles.initialVelocitySpeed!.start, 'no slower')
  }
  // its lumps' sizes against the reference's run and jog are locomotion-vfx-reference.test.ts's
  const largest = ({ particles }: typeof FOOT_DUST) => particles.initialSize!.end
  assert.ok(largest(RUN_DUST) > largest(JOG_DUST), "a running step's lumps larger than a jogging step's")
  assert.ok(RUN_DUST.particles.initialVelocitySpeed!.end > JOG_DUST.particles.initialVelocitySpeed!.end, 'and kicked faster')

  const footDust = new FootDust()
  footDust.init()
  const [left, right] = footDust.feet
  facing(0)
  writeBack(left, Vector3.create(0, 0.1, 0.3))
  writeBack(right, Vector3.create(0, 0.1, -0.3))
  // which puff an emitter plays, by its largest lump
  const lumps = (entity: Entity) => ParticleSystem.get(entity).initialSize!.end
  footDust.tick(1)
  assert.ok(footDust.burst(1, 'run', 'left'))
  const [run] = puffing(left)
  assert.equal(lumps(run), largest(RUN_DUST))
  footDust.tick(1.1)
  assert.ok(footDust.burst(1.1, 'run', 'left'), "the left foot again, on the run's second emitter")
  footDust.tick(1.15)
  assert.equal(footDust.burst(1.15, 'run', 'left'), false, "both of the run's emitters on the left foot are still puffing")
  assert.ok(footDust.burst(1.15, 'jog', 'left'), "a jogging step's emitters are its own")
  assert.ok(footDust.burst(1.15, 'walk', 'left'), "and a walking step's")
  assert.deepEqual(puffing(left).map(lumps).sort(), [largest(FOOT_DUST), largest(JOG_DUST), largest(RUN_DUST), largest(RUN_DUST)].sort())
  for (const t of [1.4, 1.45, 1.5]) footDust.tick(t)
  assert.ok(footDust.burst(1.5, 'run', 'left'), "the run's emitters play again once their puffs are gone")
})

const isPlaying = (e: Entity) => ParticleSystem.get(e).playbackState === PBParticleSystem_PlaybackState.PS_PLAYING
const emitting = (e: Entity) => isPlaying(e) && ParticleSystem.get(e).active !== false

// degrees clockwise on screen: the roll the engine gives a camera-facing particle of `entity` at its start, the Euler Z
// angle of its start rotation, in (-180, 180]
function rollOf(entity: Entity): number {
  const { x, y, z, w } = ParticleSystem.get(entity).initialRotation ?? Quaternion.Identity()
  return (Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z)) * 180) / Math.PI
}
// how far apart two rolls are, in degrees
const rollGap = (a: number, b: number) => Math.abs(a - b)

// The rolls of the emitters `burst` plays in turn, one burst at a time, each after the last one's particles are gone,
// round the emitters twice: `burst(k, now)` plays the kth burst at `now` and returns the emitter that started playing.
function rollsInTurn(count: number, tick: (now: number) => void, burst: (k: number, now: number) => Entity): number[] {
  const rolls: number[] = []
  for (let k = 0; k < 2 * count; k++) {
    const now = 10 + k
    for (let t = now - 1 + DT; t < now; t += DT) tick(t)
    tick(now)
    rolls.push(rollOf(burst(k, now)))
  }
  return rolls
}

// Each set of emitters that take turns: n rolls spread evenly across ROLL_ARC about upright; each burst's at least a
// third of the arc from the one before it, round to the first again, and of two turns in a row at least one more than
// that, so the rolls never creep one way like a slow spin; and each burst's across upright from the one two before it,
// so a foot's emitters, which take every other turn, and the emitters that share a sheet roll both ways.
function assertRolledApart(effect: string, rolls: number[], n: number) {
  const set = [...new Set(rolls.map((r) => r.toFixed(6)))].map(Number).sort((a, b) => a - b)
  assert.equal(set.length, n, `${effect}: a roll of its own for each of ${n} emitters, rolls ${rolls.map((r) => r.toFixed(1))}`)
  set.forEach((r, i) => assert.ok(Math.abs(r - ROLL_ARC * (i / (n - 1) - 0.5)) < 1e-6,
    `${effect}: rolls ${set.map((x) => x.toFixed(1))} spread evenly across ${ROLL_ARC} degrees about upright`))
  const rolled = (k: number) =>
    `${effect}: bursts up to ${k} rolled ${rolls.slice(Math.max(k - 2, 0), k + 1).map((r) => r.toFixed(1))} degrees`
  for (let k = 1; k < rolls.length; k++) {
    assert.ok(rollGap(rolls[k], rolls[k - 1]) >= ROLL_ARC / 3 - 1e-6, rolled(k))
    if (k < 2) continue
    const turns = [rollGap(rolls[k], rolls[k - 1]), rollGap(rolls[k - 1], rolls[k - 2])]
    assert.ok(Math.max(...turns) > ROLL_ARC / 3 + 1e-6, rolled(k))
    assert.ok(rolls[k] * rolls[k - 2] < 0, rolled(k))
  }
}

test("each emitter rolls its lumps its own way, apart from the emitters before and after it in turn, and none spins, as the reference client's lumps do not", () => {
  // the reference client's lumps are meshes all turned the same way, none spinning: no emitter sets a spin
  const pools = [['jump dust', DUST], ['air jump ring', RING]] as const
  for (const [effect, pool] of pools) {
    const emitters = new BurstEmitters(pool)
    const before = new Set([...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity))
    emitters.init(engine.PlayerEntity)
    const entities = [...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity).filter((e) => !before.has(e))
    for (const e of entities) assert.equal(ParticleSystem.get(e).rotationOverTime, undefined, `${effect}: no spin`)
    const rolls = rollsInTurn(pool.poolSize, (now) => emitters.tick(now), (_, now) => {
      const was = entities.filter(playing)
      assert.ok(emitters.burst(now))
      const [started] = entities.filter((e) => playing(e) && !was.includes(e))
      return started
    })
    assertRolledApart(effect, rolls, pool.poolSize)
  }
  // a gait's footstep dust: the feet take turns, so its emitters on both feet take turns
  for (const gait of ['walk', 'jog', 'run'] as const) {
    const footDust = new FootDust()
    footDust.init()
    const [left, right] = footDust.feet
    for (const foot of [left, right]) {
      for (const e of emittersOf(foot)) assert.equal(ParticleSystem.get(e).rotationOverTime, undefined, `${gait}: no spin`)
    }
    facing(0)
    writeBack(left, Vector3.create(0, 0.1, 0.3))
    writeBack(right, Vector3.create(0, 0.1, -0.3))
    const effect = { walk: FOOT_DUST, jog: JOG_DUST, run: RUN_DUST }[gait]
    const rolls = rollsInTurn(2 * effect.poolSize, (now) => footDust.tick(now), (k, now) => {
      const foot = k % 2 === 0 ? left : right
      const was = puffing(foot)
      assert.ok(footDust.burst(now, gait, k % 2 === 0 ? 'left' : 'right'))
      const [started] = puffing(foot).filter((e) => !was.includes(e))
      return started
    })
    assertRolledApart(`${gait} footsteps`, rolls, 2 * effect.poolSize)
  }
})

test("the glider's wind waits stopped in two emitters by the glider's wing, 2.6 m up, facing back and turned out to each side", () => {
  const wind = new GliderWind()
  wind.init()
  assert.equal(wind.emitters.length, 2)
  const sides = wind.emitters.map((entity) => {
    const { parent, position, rotation, scale } = Transform.get(entity)
    assert.equal(AvatarAttach.get(parent!).anchorPointId, AvatarAnchorPointType.AAPT_POSITION, 'it moves with the avatar')
    assert.equal(position.y, GLIDER_WIND.wing)
    assert.ok(position.z < 0, 'behind the avatar')
    const axis = Vector3.rotate(Vector3.Forward(), rotation)
    assert.ok(Math.abs(axis.y) < 1e-6, 'level')
    assert.ok(axis.z < 0, 'back')
    assert.ok(Math.sign(axis.x) === Math.sign(position.x), 'out to its side')
    const out = (Math.atan2(Math.abs(axis.x), -axis.z) * 180) / Math.PI
    assert.ok(Math.abs(out - GLIDER_WIND.out) < 1e-6, `turned out ${out} degrees`)
    assert.ok(scale.y < 1 && scale.x === 1 && scale.z === 1, 'its disc flattened up and down')
    const particles = ParticleSystem.get(entity)
    assert.equal(particles.playbackState, PBParticleSystem_PlaybackState.PS_STOPPED)
    assert.equal(particles.simulationSpace, PBParticleSystem_SimulationSpace.PSS_LOCAL, 'its streaks move with the avatar')
    assert.equal(particles.faceTravelDirection, true, 'each streak along its travel')
    assert.equal(particles.texture?.src, 'assets/textures/streak.png')
    return position.x
  })
  assert.deepEqual(sides, [-GLIDER_WIND.side, GLIDER_WIND.side])
})

test("the glider's wind blows its rate from both sides, the first streak as it starts, and holds every streak it blows", () => {
  const { rate, bursts, lifetime, maxParticles, loop } = WIND_PARTICLES
  assert.equal(2 * rate!, GLIDER_WIND.rate)
  assert.deepEqual(bursts?.values, [{ time: 0, count: 1 }], 'the first streak as the wind starts')
  assert.equal(loop, true)
  assert.ok(maxParticles! >= Math.ceil(rate! * lifetime!) + 1, 'room for every streak of its life and the first')
})

test("each streak of the glider's wind fades from its start to clear at its end", () => {
  const { start, end } = WIND_PARTICLES.colorOverTime!
  assert.ok(start!.a >= 0.9, `${start!.a} opaque at its start`)
  assert.equal(end!.a, 0, 'clear at its end')
  assert.deepEqual([start!.r, start!.g, start!.b, end!.r, end!.g, end!.b], [1, 1, 1, 1, 1, 1], 'white: the texture is the streak')
})

test("the glider's wind plays while the avatar glides, blows only faster than 1 m/s across the ground, and stops at once when the glider closes", () => {
  const wind = new GliderWind()
  wind.init()
  const states = () => wind.emitters.map((e) => [isPlaying(e), emitting(e)])
  wind.update(false, 8)
  assert.deepEqual(states(), [[false, false], [false, false]], 'not gliding')
  wind.update(true, 1)
  assert.deepEqual(states(), [[true, false], [true, false]], 'gliding, too slow for the wind')
  wind.update(true, 6)
  assert.deepEqual(states(), [[true, true], [true, true]], 'the wind blows')
  wind.update(true, 0.5)
  assert.deepEqual(states(), [[true, false], [true, false]], 'too slow: no more streaks, those blown live on')
  wind.update(false, 6)
  assert.deepEqual(states(), [[false, false], [false, false]], 'the glider closes: stopped, which clears the streaks')
})

test('a glide whose speed dips under 1 m/s on every other tick keeps its emitters playing: the first streak plays once', () => {
  const wind = new GliderWind()
  wind.init()
  wind.update(true, 6)
  for (let i = 1; i < 120; i++) {
    wind.update(true, i % 2 === 0 ? 0.99 : 1.01)
    // a restart from stopped would play the first streak's burst again
    for (const entity of wind.emitters) assert.ok(isPlaying(entity), `stopped on tick ${i}`)
  }
})

// Where a streak shows next to the glider's wing depends on the avatar and the glide clip it plays, which only the
// running client shows; here, the streak in its emitter's own terms.
test("a streak's front end stays where its emitter starts it as it grows back and drifts, at every length", () => {
  const { initialSize, sizeOverTime, initialVelocitySpeed, lifetime } = WIND_PARTICLES
  for (const length of [initialSize!.start, initialSize!.end]) {
    // the streak's middle travels from the emitter along its axis; its front end is half its length ahead
    const { start: grow, end: grown } = sizeOverTime!
    const sizeAt = (t: number) => length * (grow + ((grown - grow) * t) / lifetime!)
    const frontAt = (t: number) => initialVelocitySpeed!.start * t - sizeAt(t) / 2
    for (let t = 0; t <= lifetime!; t += lifetime! / 10) {
      const moved = frontAt(t) - frontAt(0)
      assert.ok(Math.abs(moved) < 0.05, `${moved} m from where it started at ${t} s, ${length} m long`)
    }
  }
})

// The effects on a steep face follow its sounds: a slide puffs no footstep dust; reaching the ground at its foot is a
// landing, with its dust, after a drop of more than the landing sound's 0.5 m only; a jump pressed on the slide is an
// air jump, with its ring, and one pressed stuck on the face a ground jump, with its dust; getting stuck on the face
// after a slide is a landing, as the animation stands there.
test("a slide down a steep face puffs no footstep dust, and its foot, a jump on it and its ring follow their sounds", () => {
  // running on the ground, then `ticks` sliding down a 60 degree face, then the ground at its foot: drops of 0.46 m
  // and 0.51 m either side of the landing sound's, and a long one
  for (const ticks of [19, 20, 80]) {
    const feet = new Recorder()
    const player = new EventPlayer(new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder()))
    player.moving = { gait: 'run', horizontalSpeed: 6 }
    player.ticks(120, true)
    const running = feet.bursts.length
    assert.ok(running > 0, 'running on the ground puffs')
    const top = player.s.y
    player.ticks(ticks, false, on(60))
    assert.equal(feet.bursts.length, running, `${ticks} ticks of a slide: no footstep puff`)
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
