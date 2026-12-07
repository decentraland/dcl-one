import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AvatarAnchorPointType, AvatarAttach, AvatarMovementInfo, engine, Entity, Material, MeshRenderer, MoveRotateScale, ParticleSystem,
  PBParticleSystem, PBParticleSystem_PlaybackState, PBParticleSystem_SimulationSpace, Transform, Tween, VisibilityComponent,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion, Vector3 } from '@dcl/sdk/math'
import { ModelState } from '../src/animation-parameters'
import {
  ANKLE_HEIGHT, BurstEmitters, BurstPool, DUST, DUST_INTERVAL, DUST_TICK, EFFECT_WARM_UPS, Emitter, FOOT_DUST, FootDust,
  Glide, GLIDER_RIBBONS, GliderRibbons, LocomotionVfx, MovementEvents, playerInWorld, RING, RUN_DUST, slotsFor,
  STREAKS, UNSEEN_SIZE, Wind,
} from '../src/locomotion-vfx'
import { CHARACTER_ANIMATOR, LOCOMOTION } from '../src/character-animator'
import { AIR_JUMP_SOUND, Foot, Footstep, STEPS } from '../src/sounds'
import { AIR_JUMP_COOLDOWN, MAX_TICK_TIME } from '../src/constants'
import { GlideProp } from '../src/glide-prop'
import { initialVState } from '../src/vertical'
import { linearToSrgb, lumpAlpha, srgbToLinear } from '../tools/textures'
import { DT, Player } from './player'
import { seeded } from './random'
import { Heard, model, name, Scene, STEP } from './scene'

const NONE: MovementEvents = { jump: false, airJump: false, landing: false }
const GROUND: Glide = { gliding: false, horizontalSpeed: 0 }
// a tick on which the `src` clip plays the `foot`'s footstep sound
const step = (src: string, foot: Foot = 'right'): Footstep => ({ src, foot })

// The player with the scene's animation, sounds and effects (scene.ts) each tick, as index.ts drives them: the model
// steps, and the scene reads its state and the feet's height. The events of every tick, as the effects take them.
class EventPlayer extends Player {
  readonly scene = new Scene()

  override tick(onGround: boolean, frames = 1) {
    super.tick(onGround, frames)
    this.scene.tick(this.model(onGround), this.s.y, frames * DT)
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
  player.ground = ground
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
  runs: boolean[] = []
  feet: Foot[] = []
  ticks = 0
  accepting = true
  tick() { this.ticks += 1 }
  burst(now: number, run = false, foot?: Foot) {
    if (this.accepting) {
      this.bursts.push(now)
      this.runs.push(run)
      if (foot !== undefined) this.feet.push(foot)
    }
    return this.accepting
  }
}

// A wind that records the glide of each tick.
class WindRecorder implements Wind {
  updates: [number, boolean, number][] = []
  update(now: number, gliding: boolean, horizontalSpeed: number) { this.updates.push([now, gliding, horizontalSpeed]) }
}

test('dust puffs at most once a DUST_INTERVAL for jumps and for landings apart; the ring every air jump', () => {
  const dust = new Recorder()
  const ring = new Recorder()
  const feet = new Recorder()
  const vfx = new LocomotionVfx(dust, ring, feet, new WindRecorder())
  vfx.update(1, { ...NONE, jump: true }, undefined, GROUND)
  vfx.update(1.1, { ...NONE, landing: true }, undefined, GROUND) // a landing does not wait for the jump's puff
  vfx.update(1.2, { ...NONE, jump: true }, undefined, GROUND) // too soon after the last jump puff
  vfx.update(1.25, { ...NONE, jump: true }, undefined, GROUND)
  vfx.update(1.3, { ...NONE, landing: true }, undefined, GROUND) // too soon after the last landing puff
  vfx.update(1.3, { ...NONE, airJump: true }, undefined, GROUND)
  vfx.update(1.31, { ...NONE, airJump: true }, undefined, GROUND)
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
  vfx.update(1, { ...NONE, jump: true }, undefined, GROUND)
  dust.accepting = true
  vfx.update(1.1, { ...NONE, jump: true }, undefined, GROUND)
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
  assert.equal(slotsFor(0.6, AIR_JUMP_COOLDOWN, MAX_TICK_TIME), 5, 'a longer lifetime takes more slots')
})

test("the ring's pool holds every air jump, and the dust's every jump and landing, on any ticks up to their longest", () => {
  for (const tick of ticksUpTo(MAX_TICK_TIME)) {
    assert.equal(droppedBy(RING.poolSize, RING.particles.lifetime!, AIR_JUMP_COOLDOWN, tick), 0, 'air jumps')
  }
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

// m: the part of a particle at least half opaque, of `size` m: the lump texture's (tools/textures.ts)
function opaqueAcross(size: number): number {
  let r = 0
  while (lumpAlpha(r + 0.001) >= 0.5) r += 0.001
  return size * r
}

// A particle `t` into its life (0 to 1): its alpha and its size over its initial size.
function over(particles: PBParticleSystem, t: number): { alpha: number; size: number } {
  const color = particles.colorOverTime!, size = particles.sizeOverTime!
  return { alpha: color.start!.a + (color.end!.a - color.start!.a) * t, size: size.start + (size.end - size.start) * t }
}

test('a puff of dust: 2 to 5 lumps of 0.12 to 0.26 m that rise 0.3 to 0.7 m and drift back about 1.5 to 2 m/s', () => {
  const { particles, rotation } = DUST
  assert.deepEqual(counts(particles), [2, 5])
  assert.ok(particles.maxParticles! >= counts(particles)[1], 'room for every lump of a burst')
  assert.equal(particles.texture?.src, 'assets/textures/lump.png')
  const { start: small, end: large } = particles.initialSize!
  assert.ok(Math.abs(opaqueAcross(small) - 0.12) < 0.01, `${opaqueAcross(small)} m`)
  assert.ok(Math.abs(opaqueAcross(large) - 0.26) < 0.01, `${opaqueAcross(large)} m`)
  assert.equal(particles.simulationSpace, PBParticleSystem_SimulationSpace.PSS_WORLD, 'left where they were thrown')
  const lifetime = particles.lifetime!
  // along the cone's axis, the emitter's forward turned from the avatar's
  const axis = Vector3.rotate(Vector3.Forward(), rotation)
  const { start, end } = particles.initialVelocitySpeed!
  for (const speed of [start, end]) {
    const rise: number = axis.y * speed * lifetime
    assert.ok(rise >= 0.3 && rise <= 0.7, `rises ${rise} m at ${speed} m/s`)
  }
  const back: number = -axis.z * (start + end) / 2
  assert.ok(back >= 1.5 && back <= 2, `drifts back at ${back} m/s`)
  assert.ok(Math.abs(axis.x) < 1e-6, 'straight back')
  assert.deepEqual(FOOT_DUST.particles, particles, "a footstep's puff is the jump's")
})

test("the ring's lumps stay white and mostly opaque, keeping their shape: 0.7 opaque at 3/4 of their size, 3/4 into their life", () => {
  const { particles } = RING
  assert.deepEqual(over(particles, 0), { alpha: 1, size: 1 })
  const late = over(particles, 0.75)
  assert.ok(Math.abs(late.alpha - 0.7) <= 0.03, `${late.alpha} opaque`)
  assert.ok(Math.abs(late.size - 0.775) <= 0.05, `${late.size} of its size`)
  assert.ok(Math.abs(over(particles, 1).size - 0.7) <= 0.05, 'still 0.7 of its size at its end')
  const { start, end } = particles.colorOverTime!
  assert.deepEqual(start, Color4.White(), 'white')
  // the colour runs in a line from start to end, so a white end keeps every lump white, with no blue
  assert.deepEqual([end!.r, end!.g, end!.b], [1, 1, 1], 'white to its end')
  assert.ok(Math.abs(end!.a - 0.6) <= 0.02, `${end!.a} opaque at its end`)
})

// The on-screen colour (sRGB, 0 to 1) of a particle of `color` over a ground of sRGB `ground`: the engine blends in
// linear light.
function shown(color: Color4.ReadonlyColor4, ground: number): [number, number, number] {
  const mix = (c: number) => linearToSrgb(color.a * srgbToLinear(c) + (1 - color.a) * srgbToLinear(ground))
  return [mix(color.r), mix(color.g), mix(color.b)]
}

// sRGB: the walking track's grey ground, and the band of greys a shaded lump of dust shows over it
const GROUND_GREY = 0.36
const SHADED_LUMP = [0.68, 0.82]

test('a puff of dust shows as grey shaded lumps over the ground, not white, and turns light blue as it fades, keeping its shape', () => {
  const { particles } = DUST
  const { start, end } = particles.colorOverTime!
  const seen = shown(start!, GROUND_GREY)
  for (const c of seen) assert.ok(c >= SHADED_LUMP[0] && c <= SHADED_LUMP[1], `shows as ${seen.map((v) => Math.round(255 * v))}`)
  assert.ok(seen[2] > seen[0], 'a cool grey')
  assert.ok(start!.a < 1, 'not quite opaque')
  assert.ok(end!.b > end!.g && end!.g > end!.r && end!.r > 0.3, 'light blue at its end')
  const late = over(particles, 0.75)
  assert.ok(late.alpha >= 0.5 && late.alpha < start!.a, `${late.alpha} opaque three quarters into its life`)
  assert.ok(Math.abs(late.size - 0.7) <= 0.05, `${late.size} of its size`)
  assert.ok(Math.abs(over(particles, 1).size - 0.6) <= 0.05, 'still 0.6 of its size at its end: a lump, not a dot')
})

test("an air jump's ring: 20 lumps of 0.28 m thrown out level for 0.2 s, 1.15 m across while still 0.7 opaque", () => {
  const { particles, rotation } = RING
  assert.deepEqual(counts(particles), [20, 20])
  const { start: size, end: largest } = particles.initialSize!
  assert.equal(largest, size, 'all of one size')
  assert.ok(Math.abs(opaqueAcross(size) - 0.21) < 0.01, 'lumps opaque across 0.21 m')
  const { start: speed, end } = particles.initialVelocitySpeed!
  assert.equal(end, speed, 'all at one speed')
  const lifetime = particles.lifetime!
  assert.ok(Vector3.distance(Vector3.rotate(Vector3.Forward(), rotation), Vector3.Up()) < 1e-6, 'a cone turned up')
  assert.ok(particles.shape?.$case === 'cone')
  const { angle, radius } = particles.shape.cone
  assert.equal(angle, 90, 'its rim particles leave level')
  const across = (t: number) => 2 * (radius! + speed * t)
  // three quarters into their life the lumps are last seen well (0.7 opaque, at 0.775 of their size)
  assert.ok(over(particles, 0.75).alpha >= 0.7 - 1e-9)
  // 2.45 to 2.55 m/s
  assert.ok(Math.abs(across(0.75 * lifetime) - 1.15) <= 0.015, `${across(0.75 * lifetime)} m across`)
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

test('footstep dust puffs on each tick its step sounds, at any gap the sounds leave, and on no other', () => {
  const feet = new Recorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder())
  vfx.update(1, NONE, undefined, GROUND) // no step this tick
  vfx.update(2, NONE, step(LOCOMOTION.walk, 'right'), GROUND)
  vfx.update(2.1, NONE, step(LOCOMOTION.jog, 'left'), GROUND)
  vfx.update(2.2, NONE, step(LOCOMOTION.run, 'left'), GROUND)
  vfx.update(2.25, NONE, undefined, GROUND)
  assert.deepEqual(feet.bursts, [2, 2.1, 2.2])
  assert.deepEqual(feet.runs, [false, false, true], "the run's puff on a running step")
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

// The walk's, the jog's and the run's step marks (sounds.ts): 0.5, 0.333 and 0.267 s apart. On uneven ticks the sounds
// hear a jog's or a run's steps up to two ticks closer than that, closer than the gait's interval, which counts between
// the marks: a puff held back by its own least time would drop those steps.
test("walking, jogging and running puff at every step sound, on its tick, at 60 Hz and on ticks that vary by up to 33 ms", () => {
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
    for (const [ticks, dt] of schedules) {
      const { heard, sounded, feet } = stepDust(gait, speed, dt)
      const at = `${gait} ${ticks}`
      assert.ok(heard.every((h) => (h.step !== undefined) === h.sounds.some((s) => STEP.test(s))),
        `${at}: the sounds hand a step on each tick that sounds one, and on no other`)
      assert.deepEqual(feet.bursts, sounded.map((h) => h.clock), `${at}: a puff on each step sound's tick`)
      assert.deepEqual(feet.feet, sounded.map((h) => h.step?.foot), `${at}: at the foot of each step`)
      // after a second to reach the gait
      const steady = sounded.filter((h) => h.time > 1)
      assert.ok(steady.length >= 2 * 19 / length - 1, `${at}: ${steady.length} steps of a ${length} s cycle in 19 s`)
      assert.ok(steady.every((h) => h.played?.src === clip), `${at}: plays ${name(clip)}`)
      assert.ok(steady.every((h, i) => i === 0 || h.step?.foot !== steady[i - 1].step?.foot), `${at}: the feet take turns`)
      const runs = feet.runs.slice(sounded.length - steady.length)
      assert.ok(runs.every((run) => run === (clip === LOCOMOTION.run)), `${at}: the run's puffs on the run's steps`)
      if (ticks !== '60 Hz') closest = Math.min(closest, ...steady.slice(1).map((h, i) => h.time - steady[i].time))
    }
    if (gait !== 'walk') {
      assert.ok(closest < STEPS[gait].interval, `${gait}: steps heard ${closest.toFixed(3)} s apart at the closest`)
    }
  }
  // a scene's gait five times faster: the clip crosses marks the sounds' interval holds back, and they puff no more
  for (const [gait, speed] of [['walk', 7.5], ['jog', 40], ['run', 50]] as const) {
    const { heard, sounded, feet } = stepDust(gait, speed, () => DT, 5)
    assert.ok(heard.every((h) => (h.step !== undefined) === h.sounds.some((s) => STEP.test(s))), `${gait} at ${speed} m/s`)
    assert.deepEqual(feet.bursts, sounded.map((h) => h.clock), `${gait} at ${speed} m/s: a puff on each step sound's tick`)
  }
})

// The effects of each tick as the scene's tick hands them: its time, events, step and glide.
class TickRecorder {
  ticks: { now: number; events: MovementEvents; step: Footstep | undefined; glide: Glide }[] = []
  update(now: number, events: MovementEvents, step: Footstep | undefined, glide: Glide) {
    this.ticks.push({ now, events, step, glide })
  }
}

// The scene's tick (soundsThenEffects, which index.ts and scene.ts both call) updates the sounds and then the effects,
// handing the effects the step the sounds heard on that tick: a step handed a tick late, or not at all, fails here.
test("each tick hands the effects the step its sounds heard on that tick, at the sounds' clock", () => {
  const vfx = new TickRecorder()
  const scene = new Scene(vfx)
  for (let i = 0; i < 4 * 60; i++) scene.tick(model({ gait: 'walk', horizontalSpeed: 1.5 }))
  assert.equal(vfx.ticks.length, scene.heard.length)
  assert.ok(scene.steps().length >= 4, `${scene.steps().length} steps in 4 s of walking`)
  scene.heard.forEach((h, i) => {
    assert.equal(vfx.ticks[i].step, h.step, `tick ${i}: the step its sounds heard`)
    assert.equal(vfx.ticks[i].now, h.clock, `tick ${i}: at the sounds' clock`)
  })
})

test("a footstep puff the foot's emitter drops does not hold the next step's back", () => {
  const feet = new Recorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder())
  feet.accepting = false
  vfx.update(1, NONE, step(LOCOMOTION.run), GROUND)
  feet.accepting = true
  vfx.update(1.1, NONE, step(LOCOMOTION.run), GROUND)
  assert.deepEqual(feet.bursts, [1.1])
})

test("the effects hand each tick's glide to the glider wind", () => {
  const wind = new WindRecorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), new Recorder(), wind)
  vfx.update(1, NONE, undefined, GROUND)
  vfx.update(1.1, NONE, undefined, { gliding: true, horizontalSpeed: 6 })
  assert.deepEqual(wind.updates, [[1, false, 0], [1.1, true, 6]])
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
  assert.equal(emittersOf(left).length, FOOT_DUST.poolSize + RUN_DUST.poolSize)
  // the emitter's place from the player: its own, turned and moved by the foot's
  const puffs = (foot: Entity, at: Vector3.ReadonlyVector3) => {
    const [emitter] = puffing(foot)
    const bone = Transform.get(foot)
    const { position, rotation } = Transform.get(emitter)
    const axis = Vector3.rotate(Vector3.Forward(), Quaternion.multiply(bone.rotation, rotation))
    const upAndBack = Vector3.create(0, Math.sin(50 * Math.PI / 180), -Math.cos(50 * Math.PI / 180))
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
  assert.ok(footDust.burst(1, false, 'left'))
  assert.equal(puffing(left).length, 1, "the left foot's step")
  assert.deepEqual(puffing(right), [])
  puffs(left, Vector3.create(0.35, 0.02, -0.1))

  // the next step, the right foot's, facing west, on the ground
  facing(270)
  writeBack(left, Vector3.create(0.3, 0.1, 0), leftTurn)
  writeBack(right, Vector3.create(-0.35, 0.05, 0), rightTurn)
  footDust.tick(1.5)
  assert.ok(footDust.burst(1.5, false, 'right'))
  assert.equal(puffing(right).length, 1, "the right foot's step")
  puffs(right, Vector3.create(-0.35, 0, 0))

  // up a stair: the left foot stands a step above the player's feet
  facing(0)
  writeBack(left, Vector3.create(0, 0.3, 0.3), leftTurn)
  writeBack(right, Vector3.create(0, 0.05, -0.2), rightTurn)
  footDust.tick(2)
  assert.ok(footDust.burst(2, false, 'left'))
  assert.equal(puffing(left).length, 1, "the left foot's step, higher")
  puffs(left, Vector3.create(0, 0.3 - ANKLE_HEIGHT, 0.3))

  // the right foot's step with the left foot further forward: the step's foot, wherever the feet stand
  footDust.tick(2.5)
  assert.ok(footDust.burst(2.5, false, 'right'))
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
  assert.ok(footDust.burst(1, false, 'left'))
  footDust.tick(1.1)
  assert.ok(footDust.burst(1.1, false, 'left'), 'the left foot again, on its second emitter')
  assert.equal(puffing(left).length, 2)
  footDust.tick(1.15)
  assert.equal(footDust.burst(1.15, false, 'left'), false, "both of the left foot's emitters are still puffing")
  assert.ok(footDust.burst(1.15, false, 'right'))
  assert.equal(puffing(right).length, 1)
})

test("a running step's puff has a lump more always, 3 to 6, from the run's own two emitters on the foot", () => {
  const strip = (p: PBParticleSystem) => ({ ...p, bursts: undefined, maxParticles: undefined, initialSize: undefined })
  assert.deepEqual(strip(RUN_DUST.particles), strip(FOOT_DUST.particles), "otherwise the walk's puff")
  // a lump is half opaque across three quarters of its size: the run's 0.165 to 0.255 m, as large as the 0.16 to
  // 0.26 m lumps of the run it matches; the walk's start smaller, at 0.12 m
  const halfOpaque = ({ initialSize }: PBParticleSystem) => [initialSize!.start * 0.75, initialSize!.end * 0.75]
  const [runLeast, runMost] = halfOpaque(RUN_DUST.particles)
  assert.ok(runLeast >= 0.16 && runMost <= 0.26, `the run's lumps, ${runLeast} to ${runMost} m`)
  assert.deepEqual(halfOpaque(FOOT_DUST.particles).map((size) => Math.round(size * 1000) / 1000), [0.12, 0.255])
  assert.deepEqual([RUN_DUST.rotation, RUN_DUST.poolSize], [FOOT_DUST.rotation, FOOT_DUST.poolSize])
  assert.deepEqual(counts(FOOT_DUST.particles), [2, 5])
  assert.deepEqual(counts(RUN_DUST.particles), [3, 6])
  assert.ok(RUN_DUST.particles.maxParticles! >= counts(RUN_DUST.particles)[1], 'room for every lump of a burst')

  const footDust = new FootDust()
  footDust.init()
  const [left, right] = footDust.feet
  facing(0)
  writeBack(left, Vector3.create(0, 0.1, 0.3))
  writeBack(right, Vector3.create(0, 0.1, -0.3))
  const lumps = (entity: Entity) => counts(ParticleSystem.get(entity) as PBParticleSystem)
  footDust.tick(1)
  assert.ok(footDust.burst(1, true, 'left'))
  const [run] = puffing(left)
  assert.deepEqual(lumps(run), [3, 6])
  footDust.tick(1.1)
  assert.ok(footDust.burst(1.1, true, 'left'), "the left foot again, on the run's second emitter")
  footDust.tick(1.15)
  assert.equal(footDust.burst(1.15, true, 'left'), false, "both of the run's emitters on the left foot are still puffing")
  assert.ok(footDust.burst(1.15, false, 'left'), "a walking step's emitters are its own")
  assert.deepEqual(puffing(left).map(lumps).sort(), [[2, 5], [3, 6], [3, 6]])
  for (const t of [1.4, 1.45, 1.5]) footDust.tick(t)
  assert.ok(footDust.burst(1.5, true, 'left'), "the run's emitters play again once their puffs are gone")
})

// A random source that cycles through `values`.
function cycle(values: number[]): () => number {
  let i = 0
  return () => values[i++ % values.length]
}

type StreakState = { visible: boolean; tween?: MoveRotateScale; duration?: number }

function streakOf(entity: Entity): StreakState {
  const visible = VisibilityComponent.get(entity).visible === true
  const tween = Tween.getOrNull(entity)
  if (tween === null) return { visible }
  assert.equal(tween.mode?.$case, 'moveRotateScale')
  return { visible, tween: tween.mode.$case === 'moveRotateScale' ? tween.mode.moveRotateScale : undefined, duration: tween.duration }
}

test("the glider's ribbons wait hidden, without a Tween, in boxes under the glider's wing, 2.6 m up, facing back", () => {
  const ribbons = new GliderRibbons()
  ribbons.init()
  const { parent, position, rotation } = Transform.get(ribbons.wing!)
  assert.equal(AvatarAttach.get(parent!).anchorPointId, AvatarAnchorPointType.AAPT_POSITION)
  assert.deepEqual(position, Vector3.create(0, 2.6, 0))
  assert.ok(Vector3.distance(Vector3.rotate(Vector3.Forward(), rotation), Vector3.Backward()) < 1e-6, 'facing back')
  assert.equal(ribbons.streaks.length, STREAKS)
  for (const { entity } of ribbons.streaks) {
    assert.equal(Transform.get(entity).parent, ribbons.wing)
    assert.equal(MeshRenderer.get(entity).mesh?.$case, 'box')
    const material = Material.get(entity).material
    assert.ok(material?.$case === 'unlit')
    assert.equal(material.unlit.alphaTexture?.tex?.$case, 'texture')
    assert.deepEqual(streakOf(entity), { visible: false })
  }
})

test("the glider's ribbons: three streaks a second while the avatar glides faster than 1 m/s, none otherwise", () => {
  const ribbons = new GliderRibbons(cycle([0.5])) // each lives 1.4 s
  ribbons.init()
  const started = () => ribbons.streaks.filter((s) => streakOf(s.entity).visible).length
  ribbons.update(1, false, 8)
  for (let t = 1.1; t < 1.99; t += 0.05) ribbons.update(t, true, 1)
  assert.equal(started(), 0, 'not gliding, or not fast enough')
  ribbons.update(2, true, 6)
  assert.equal(started(), 1, 'the first starts with the wind')
  for (let t = 2.05; t < 2.9; t += 0.05) ribbons.update(t, true, 6)
  assert.equal(started(), 3, 'three a second')
  ribbons.update(2.95, true, 0.5)
  ribbons.update(3, true, 0.5)
  assert.equal(started(), 3, 'too slow for the wind: no more start, those started live on')
})

test('a glide whose speed dips under 1 m/s on every other tick starts no more than three streaks a second', () => {
  const ribbons = new GliderRibbons(seeded(3))
  ribbons.init()
  let started = 0
  let before = ribbons.streaks.map(({ phase }) => phase)
  for (let i = 0; i < 120; i++) {
    ribbons.update(1 + i / 60, true, i % 2 === 0 ? 0.99 : 1.01)
    started += ribbons.streaks.filter((s, k) => s.phase === 'growing' && before[k] !== 'growing').length
    before = ribbons.streaks.map(({ phase }) => phase)
  }
  // the first with the wind, then three a second
  assert.ok(started <= 1 + GLIDER_RIBBONS.rate * 2, `${started} streaks started in 2 s`)
  assert.ok(started >= GLIDER_RIBBONS.rate * 2 - 1, `${started} streaks started in 2 s: the dips lose none of the rate`)
})

test('a steady glide starts three streaks a second, none dropped, and shows three or four at once, never more than the pool', () => {
  const ribbons = new GliderRibbons(seeded(7))
  ribbons.init()
  const counts: number[] = []
  // a streak starts on a tick it grows on and did not grow on before, or grows to a new end
  let started = 0, last = 1
  let before = ribbons.streaks.map(({ phase, until }) => ({ phase, until }))
  for (let t = 1; t < 30; t += 1 / 30) {
    ribbons.update(t, true, 6)
    last = t
    started += ribbons.streaks.filter((s, i) => s.phase === 'growing' && (before[i].phase !== 'growing' || before[i].until !== s.until)).length
    before = ribbons.streaks.map(({ phase, until }) => ({ phase, until }))
    if (t > 3) counts.push(ribbons.streaks.filter((s) => s.phase !== 'waiting').length)
  }
  // the first with the wind, then three a second
  const due = 1 + GLIDER_RIBBONS.rate * (last - 1)
  assert.ok(started >= due - 1 && started <= due, `${started} streaks started, ${due} due`)
  const mean = counts.reduce((a, b) => a + b, 0) / counts.length
  assert.ok(mean >= 3 && mean <= 4.5, `${mean} at once`)
  assert.ok(Math.max(...counts) <= STREAKS)
})

// The streaks a 30 s glide drops on ticks of `tick()` s: those due, the first with the wind and then `rate` a second,
// that start on no tick.
function streaksDropped(ribbons: GliderRibbons, tick: () => number): number {
  ribbons.init()
  let started = 0, t = 1, last = 1
  let before = ribbons.streaks.map(({ phase, until }) => ({ phase, until }))
  for (; t < 31; t += tick()) {
    ribbons.update(t, true, 6)
    last = t
    started += ribbons.streaks.filter((s, i) => s.phase === 'growing' && (before[i].phase !== 'growing' || before[i].until !== s.until)).length
    before = ribbons.streaks.map(({ phase, until }) => ({ phase, until }))
  }
  // the scene sums the due streaks tick by tick: a streak due at the end may fall a rounding short
  return Math.floor(1 + GLIDER_RIBBONS.rate * (last - 1) - 1e-9) - started
}

// 60 seeded patterns of 2 to 8 ticks up to `longest` s, each over and over: on some, the ticks that turn a streak to
// thinning and end it come late for streak after streak.
function repeating(longest: number): (() => number)[] {
  return Array.from({ length: 60 }, (_, i) => {
    const random = seeded(i + 1)
    const pattern = Array.from({ length: 2 + ((i + 1) % 7) }, () => longest * random())
    let k = 0
    return () => pattern[k++ % pattern.length]
  })
}

test('a glide drops none of its streaks on any ticks up to the longest the scene runs', () => {
  for (const tick of [...ticksUpTo(MAX_TICK_TIME), ...repeating(MAX_TICK_TIME)]) {
    // streaks that all live the longest, and streaks of a seeded life
    assert.equal(streaksDropped(new GliderRibbons(cycle([0.999])), tick), 0, 'the longest lives')
    assert.equal(streaksDropped(new GliderRibbons(seeded(5)), tick), 0, 'seeded lives')
  }
})

test('a glide that stops and starts again starts its streaks afresh: the first with the wind, then three a second', () => {
  const ribbons = new GliderRibbons(cycle([0.5])) // each lives 1.4 s
  ribbons.init()
  const started = () => ribbons.streaks.filter((s) => s.phase !== 'waiting').length
  // s: the time `streaks` streaks come due in
  const after = (streaks: number) => streaks / GLIDER_RIBBONS.rate
  ribbons.update(1, true, 6)
  ribbons.update(1 + after(0.6), true, 6) // 0.6 of a streak due
  assert.equal(started(), 1)
  ribbons.update(1 + after(0.7), false, 6) // the glide stops
  ribbons.update(1.8, false, 6)
  ribbons.update(2.6, false, 6)
  assert.equal(started(), 0, 'the streak has ended')
  ribbons.update(4, true, 6) // it glides again
  ribbons.update(4 + after(0.7), true, 6)
  assert.equal(started(), 1, '0.7 of a streak due since, none left over from the last glide')
  ribbons.update(4 + after(1.2), true, 6)
  assert.equal(started(), 2)
})

test("a streak's start writes its Tween and visibility, not its Transform: the Tween places it", () => {
  const ribbons = new GliderRibbons(cycle([1, 0, 1, 1, 1]))
  ribbons.init()
  const { entity } = ribbons.streaks[0]
  const before = Transform.get(entity)
  ribbons.update(5, true, 6)
  assert.equal(streakOf(entity).visible, true)
  assert.deepEqual(Transform.get(entity), before)
  assert.deepEqual(before.scale, Vector3.Zero(), 'without width until the Tween places it')
})

test("a ribbon streak starts behind the wing's line, grows back over half its life, thins out over the rest, then waits", () => {
  // the draws: across, height, behind, length, life, then its tilt and turn out (1 and 0: up 7 and out 25 degrees)
  const ribbons = new GliderRibbons(cycle([1, 0, 1, 1, 1]))
  ribbons.init()
  ribbons.update(5, true, 6)
  const { entity } = ribbons.streaks[0]
  const { width, span, height, behind, length, life } = GLIDER_RIBBONS
  const front = Vector3.create(span / 2, -height / 2, behind[1])
  const grow = streakOf(entity)
  assert.equal(grow.visible, true)
  assert.equal(grow.duration, life[1] / 2 * 1000)
  assert.deepEqual(grow.tween?.positionStart, front)
  const turn = grow.tween!.rotationEnd!
  assert.deepEqual(grow.tween?.rotationStart, turn)
  const end = Vector3.add(front, Vector3.rotate(Vector3.create(0, 0, length[1] / 2), turn))
  assert.ok(Vector3.distance(grow.tween!.positionEnd!, end) < 1e-9, 'its front end stays')
  assert.deepEqual(grow.tween?.scaleStart, Vector3.create(width, width, 0))
  assert.deepEqual(grow.tween?.scaleEnd, Vector3.create(width, width, length[1]))

  // gliding too slowly for the wind: the streak lives on
  ribbons.update(5 + life[1] / 2 - 0.01, true, 0)
  assert.deepEqual(streakOf(entity), grow, 'still growing')
  ribbons.update(5 + life[1] / 2, true, 0)
  const thin = streakOf(entity)
  assert.deepEqual(thin.tween?.positionStart, grow.tween?.positionEnd)
  assert.deepEqual(thin.tween?.positionEnd, grow.tween?.positionEnd)
  assert.deepEqual(thin.tween?.scaleStart, grow.tween?.scaleEnd)
  assert.deepEqual(thin.tween?.scaleEnd, Vector3.create(0, 0, length[1]))
  assert.deepEqual([thin.tween?.rotationStart, thin.tween?.rotationEnd], [turn, turn], 'it keeps its turn')
  assert.equal(thin.duration, life[1] / 2 * 1000)

  ribbons.update(5 + life[1], true, 0)
  assert.deepEqual(streakOf(entity), { visible: false }, 'hidden, without a Tween')
  assert.equal(ribbons.streaks[0].phase, 'waiting')
})

test('ribbon streaks start within their ranges: across the line, behind it, their length and life, thin', () => {
  const ribbons = new GliderRibbons(cycle([0, 0.13, 0.37, 0.61, 0.88, 1, 0.5]))
  ribbons.init()
  ribbons.update(1, true, 6)
  for (let t = 1.1; t < 2.6; t += 0.1) ribbons.update(t, true, 6)
  const { width, span, height, behind, length, life } = GLIDER_RIBBONS
  assert.ok(width >= 0.025 && width <= 0.035, `${width} m wide: a thin line near the camera too`)
  const within = (v: number, [low, high]: readonly [number, number]) => v >= low - 1e-9 && v <= high + 1e-9
  const streaks = ribbons.streaks.map((s) => streakOf(s.entity)).filter((s) => s.tween !== undefined)
  assert.ok(streaks.length >= 4)
  let across = 0
  for (const { tween, duration } of streaks) {
    const growing = tween!.scaleStart!.z === 0
    const start = growing ? tween!.positionStart! : undefined
    if (start !== undefined) {
      across = Math.max(across, Math.abs(start.x))
      assert.ok(within(start.x, [-span / 2, span / 2]), `x ${start.x}`)
      assert.ok(within(start.y, [-height / 2, height / 2]), `y ${start.y}`)
      assert.ok(within(start.z, behind), `behind ${start.z}`)
      assert.equal(tween!.scaleEnd!.x, width)
    }
    const long = growing ? tween!.scaleEnd!.z : tween!.scaleStart!.z
    assert.ok(within(long, length), `length ${long}`)
    assert.ok(within(duration! * 2 / 1000, life), `life ${duration! * 2 / 1000}`)
  }
  assert.ok(Math.abs(across - 1.75) < 1e-9, `a streak starts at the line's end, ${across} m out`)
})

test("when the glider closes, each streak thins out from where it is in GLIDER_RIBBONS.close, keeping its turn, then waits", () => {
  // the draws of two streaks: across, height, behind, length, life (1.6 s), tilt, turn out
  const ribbons = new GliderRibbons(cycle([1, 0.5, 0, 0, 1, 1, 0.5]))
  ribbons.init()
  ribbons.update(5, true, 6)
  ribbons.update(5.34, true, 6) // a second streak
  ribbons.update(6, true, 6) // the first, grown at 5.8 s, thins out from this tick; the second grows until 6.14 s
  const [first, second] = ribbons.streaks.map((s) => s.entity)
  const before = [first, second].map((e) => streakOf(e).tween!)
  ribbons.update(6.1, false, 6) // the glider closes
  const along = (tween: MoveRotateScale, t: number) => ({
    position: Vector3.lerp(tween.positionStart!, tween.positionEnd!, t), scale: Vector3.lerp(tween.scaleStart!, tween.scaleEnd!, t),
  })
  // where each was: the first 0.1 s into its 0.8 s thinning, the second 0.76 s into its 0.8 s growth
  for (const [entity, tween, t] of [[first, before[0], 0.1 / 0.8], [second, before[1], 0.76 / 0.8]] as const) {
    const was = along(tween, t)
    const close = streakOf(entity)
    assert.equal(close.duration, GLIDER_RIBBONS.close * 1000)
    assert.ok(Vector3.distance(close.tween!.positionStart!, was.position) < 1e-9, 'from where it is')
    assert.deepEqual(close.tween?.positionEnd, close.tween?.positionStart)
    assert.ok(Vector3.distance(close.tween!.scaleStart!, was.scale) < 1e-9, 'at the size it is')
    assert.deepEqual(close.tween?.scaleEnd, Vector3.create(0, 0, was.scale.z))
    assert.deepEqual([close.tween?.rotationStart, close.tween?.rotationEnd], [tween.rotationEnd, tween.rotationEnd])
  }
  ribbons.update(6.1 + GLIDER_RIBBONS.close - 0.01, false, 6)
  assert.deepEqual([first, second].map((e) => streakOf(e).visible), [true, true])
  ribbons.update(6.1 + GLIDER_RIBBONS.close, false, 6)
  assert.deepEqual([first, second].map((e) => streakOf(e)), [{ visible: false }, { visible: false }], 'gone')
})

test('a streak due to end within 0.12 s of the glider closing ends on its own time', () => {
  const ribbons = new GliderRibbons(cycle([0.5])) // each lives 1.4 s, thinning from 5.7 s to 6.4 s
  ribbons.init()
  ribbons.update(5, true, 6)
  ribbons.update(5.7, true, 6)
  ribbons.update(6.3, true, 6)
  const thinning = streakOf(ribbons.streaks[0].entity)
  ribbons.update(6.3, false, 6)
  assert.deepEqual(streakOf(ribbons.streaks[0].entity), thinning)
  ribbons.update(6.4, false, 6)
  assert.deepEqual(streakOf(ribbons.streaks[0].entity), { visible: false })
})

// degrees: a streak's turn out from the wing's forward (to its right, +x, above 0) and its tilt up or down
function fanOf(tween: MoveRotateScale): { out: number; tilt: number } {
  const axis = Vector3.rotate(Vector3.Forward(), tween.rotationEnd!)
  const degrees = (radians: number) => radians * 180 / Math.PI
  return { out: degrees(Math.atan2(axis.x, axis.z)), tilt: degrees(Math.asin(Math.abs(axis.y))) }
}

test('ribbon streaks fan out: each turns 25 to 35 degrees out to the side it starts on, and up or down by up to 7 degrees', () => {
  // the draws of two streaks: across, height, behind, length, life, tilt, turn out
  const ribbons = new GliderRibbons(cycle([0.1, 0.5, 0.5, 0.5, 0.5, 0, 0, 0.9, 0.5, 0.5, 0.5, 0.5, 1, 1]))
  ribbons.init()
  ribbons.update(1, true, 6)
  ribbons.update(1.34, true, 6)
  const [left, right] = ribbons.streaks.map((s) => streakOf(s.entity).tween!)
  assert.ok(left.positionStart!.x < 0 && right.positionStart!.x > 0)
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6
  assert.ok(near(fanOf(left).out, -25) && near(fanOf(left).tilt, 7), JSON.stringify(fanOf(left)))
  assert.ok(near(fanOf(right).out, 35) && near(fanOf(right).tilt, 7), JSON.stringify(fanOf(right)))

  // a steady glide's streaks, each as it starts
  const glide = new GliderRibbons(seeded(11))
  glide.init()
  const fans: { out: number; tilt: number; x: number }[] = []
  let before = glide.streaks.map(({ phase, until }) => ({ phase, until }))
  for (let t = 1; t < 20; t += 1 / 30) {
    glide.update(t, true, 6)
    glide.streaks.forEach((s, i) => {
      if (s.phase !== 'growing' || (before[i].phase === 'growing' && before[i].until === s.until)) return
      const tween = streakOf(s.entity).tween!
      fans.push({ ...fanOf(tween), x: tween.positionStart!.x })
    })
    before = glide.streaks.map(({ phase, until }) => ({ phase, until }))
  }
  assert.ok(fans.length > 50, `${fans.length} streaks`)
  for (const { out, tilt, x } of fans) {
    assert.ok(Math.abs(out) >= 25 - 1e-6 && Math.abs(out) <= 35 + 1e-6, `out ${out}`)
    assert.equal(Math.sign(out), Math.sign(x), 'out to the side it starts on')
    assert.ok(tilt <= 7 + 1e-6, `tilt ${tilt}`)
  }
  const outs = fans.map(({ out }) => Math.abs(out))
  assert.ok(Math.max(...outs) - Math.min(...outs) > 8, 'each its own direction')
})

test('ribbon streaks past the pool are dropped, not queued', () => {
  const ribbons = new GliderRibbons(cycle([0.5])) // each lives 1.4 s
  ribbons.init()
  const visible = () => ribbons.streaks.filter((s) => streakOf(s.entity).visible).length
  ribbons.update(1, true, 6)
  ribbons.update(4, true, 6) // 9 due at once: the first streak thins out, four more start
  assert.equal(visible(), STREAKS)
  ribbons.update(4.75, true, 6) // the first ends and starts again; the four thin out
  ribbons.update(5.5, true, 6) // the four end: the three due since the last tick start, not the ones dropped before
  assert.equal(visible(), 4)
})

// What picks the engine's shaders for a particle system, and its texture.
function shaders(p: PBParticleSystem) {
  const changes = (range?: { start: number; end: number }) => range !== undefined && (range.start !== 1 || range.end !== 1)
  return JSON.stringify([
    p.shape?.$case, p.simulationSpace ?? PBParticleSystem_SimulationSpace.PSS_LOCAL, p.texture?.src, p.billboard ?? true,
    p.faceTravelDirection ?? false, changes(p.sizeOverTime), p.colorOverTime !== undefined, p.spriteSheet !== undefined,
    p.limitVelocity !== undefined, p.rotationOverTime !== undefined, p.blendMode,
  ])
}

test("each effect has an unseen copy that draws as it does: particles transparent and emitting, a streak far under a pixel", () => {
  const copies = EFFECT_WARM_UPS.map((copy) => {
    const entity = engine.addEntity()
    Transform.create(entity)
    copy(entity)
    return entity
  })
  const particles = copies.flatMap((entity) => {
    const copy = ParticleSystem.getOrNull(entity)
    return copy === null ? [] : [copy as PBParticleSystem]
  })
  const warmed = new Set(particles.map(shaders))
  for (const { particles } of [DUST, RING, FOOT_DUST, RUN_DUST]) {
    assert.ok(warmed.has(shaders(particles)), `no copy draws as ${shaders(particles)}`)
  }
  for (const copy of particles) {
    assert.equal(copy.initialColor?.start?.a, 0)
    assert.equal(copy.initialColor?.end?.a, 0)
    assert.equal(copy.loop, true)
    assert.ok((copy.rate ?? 0) > 0, 'it emits all along')
    assert.equal(copy.playbackState, PBParticleSystem_PlaybackState.PS_PLAYING)
    assert.notEqual(copy.active, false)
  }
  // the wind's streak: its box and material
  const ribbons = new GliderRibbons()
  ribbons.init()
  const streak = ribbons.streaks[0].entity
  const boxes = copies.filter((entity) => MeshRenderer.getOrNull(entity) !== null)
  assert.equal(boxes.length, 1, "a copy of the wind's streak")
  assert.deepEqual(Material.get(boxes[0]), Material.get(streak))
  assert.deepEqual(MeshRenderer.get(boxes[0]), MeshRenderer.get(streak))
  assert.deepEqual(Transform.get(boxes[0]).scale, Vector3.create(UNSEEN_SIZE, UNSEEN_SIZE, UNSEEN_SIZE))
  assert.ok(UNSEEN_SIZE <= 0.001, 'far under a pixel')
})

test('the player is in the world once the engine reports the animation the scene publishes for it', () => {
  const info = {
    stepTime: DT, previousStepTime: DT, requestedVelocity: undefined, actualVelocity: undefined,
    externalVelocity: undefined, activeAvatarLocomotionSettings: undefined, activeInputModifier: undefined,
  }
  assert.equal(playerInWorld(), false, 'no movement info')
  AvatarMovementInfo.createOrReplace(engine.PlayerEntity, info)
  assert.equal(playerInWorld(), false, 'movement info without the animation: out of the world')
  AvatarMovementInfo.createOrReplace(engine.PlayerEntity, {
    ...info,
    activeAnimationState: { src: LOCOMOTION.idle, loop: true, speed: 1, idle: true, playbackTime: 0, duration: 1, loopCount: 0 },
  })
  assert.equal(playerInWorld(), true)
  AvatarMovementInfo.deleteFrom(engine.PlayerEntity)
})
