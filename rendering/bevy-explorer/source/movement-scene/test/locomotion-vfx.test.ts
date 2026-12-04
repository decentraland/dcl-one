import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AvatarAnchorPointType, AvatarAttach, engine, Entity, ParticleSystem, PBParticleSystem, PBParticleSystem_PlaybackState,
  PBParticleSystem_SimulationSpace, Transform,
} from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { AnimationParameters } from '../src/animation-parameters'
import {
  ANKLE_HEIGHT, BurstEmitters, BurstPool, DUST, DUST_INTERVAL, Emitter, FOOT_DUST, FootDust, Glide, GLIDER_WING_HEIGHT,
  GliderWind, LocomotionVfx, MovementEventDetector, MovementEvents, MovementTick, movementTick, PublishedAnimation,
  RING, Wind,
} from '../src/locomotion-vfx'
import { LOCOMOTION } from '../src/character-animator'
import { DT, Player } from './player'

const NONE: MovementEvents = { jump: false, airJump: false, landing: false }
// a tick that publishes the idle clip, without a sound, and does not glide
const IDLE: PublishedAnimation = { src: LOCOMOTION.idle, sounds: [] }
const GROUND: Glide = { gliding: false, horizontalSpeed: 0 }
// a tick whose `src` clip plays a footstep sound
const step = (src: string): PublishedAnimation => ({ src, sounds: ['step.wav'] })

// The player with the events as the scene finds them each tick: the model steps, the animation parameters update from
// its state, and the detector reads both through movementTick, as index.ts does. Records the events of every tick.
class EventPlayer extends Player {
  readonly parameters = new AnimationParameters()
  readonly detector = new MovementEventDetector()
  readonly events: MovementEvents[] = []

  override tick(onGround: boolean, frames = 1) {
    super.tick(onGround, frames)
    const model = this.model(onGround)
    const tick = this.parameters.update(model, frames * DT)
    this.events.push(this.detector.update(movementTick(tick, model.isDoubleJump, this.s.y)))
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

// The ticks of a fall: airborne from `top` down to `ground`, then on the ground.
function fall(top: number, ground: number): MovementTick[] {
  const air = (y: number): MovementTick => ({ newJump: false, isDoubleJump: false, airJumpStart: false, airborne: true, y })
  return [
    { newJump: false, isDoubleJump: false, airJumpStart: false, airborne: false, y: ground },
    air(top), air((top + ground) / 2), air(ground),
    { newJump: false, isDoubleJump: false, airJumpStart: false, airborne: false, y: ground },
  ]
}

test('a landing from more than 0.5 m is an event on its touchdown tick; a drop of 0.5 m or less is none', () => {
  const detector = new MovementEventDetector()
  assert.deepEqual(fall(2.6, 2).map((t) => detector.update(t).landing), [false, false, false, false, true])
  assert.deepEqual(fall(2.5, 2).map((t) => detector.update(t).landing), [false, false, false, false, false])
  assert.deepEqual(fall(2.4, 2).map((t) => detector.update(t).landing), [false, false, false, false, false])
})

// An emitter that records its bursts and accepts them while `accepting`.
class Recorder implements Emitter {
  bursts: number[] = []
  ticks = 0
  accepting = true
  tick() { this.ticks += 1 }
  burst(now: number) {
    if (this.accepting) this.bursts.push(now)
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
  vfx.update(1, { ...NONE, jump: true }, IDLE, GROUND)
  vfx.update(1.1, { ...NONE, landing: true }, IDLE, GROUND) // a landing does not wait for the jump's puff
  vfx.update(1.2, { ...NONE, jump: true }, IDLE, GROUND) // too soon after the last jump puff
  vfx.update(1.25, { ...NONE, jump: true }, IDLE, GROUND)
  vfx.update(1.3, { ...NONE, landing: true }, IDLE, GROUND) // too soon after the last landing puff
  vfx.update(1.3, { ...NONE, airJump: true }, IDLE, GROUND)
  vfx.update(1.31, { ...NONE, airJump: true }, IDLE, GROUND)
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
  vfx.update(1, { ...NONE, jump: true }, IDLE, GROUND)
  dust.accepting = true
  vfx.update(1.1, { ...NONE, jump: true }, IDLE, GROUND)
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
  assert.equal(pool.dropped, 3)
})

test('the pool plays as many bursts at once as it has slots and drops the rest', () => {
  const pool = new BurstPool(DUST.poolSize, 0.2)
  pool.tick(0)
  const claimed = Array.from({ length: DUST.poolSize + 2 }, () => pool.claim(0))
  assert.deepEqual(claimed, [...Array.from({ length: DUST.poolSize }, (_, i) => i), undefined, undefined])
  assert.equal(pool.dropped, 2)
})

// The highest and lowest particle counts of a burst effect: its bursts that always play, and all of them.
function counts(particles: PBParticleSystem): [number, number] {
  const bursts = particles.bursts?.values ?? []
  const always = bursts.filter((b) => (b.probability ?? 1) >= 1).reduce((n, b) => n + b.count, 0)
  return [always, bursts.reduce((n, b) => n + b.count, 0)]
}

test('a puff of dust: 2 to 5 particles of 0.06 to 0.22 m that rise 0.3 to 0.7 m and drift back about 1.5 to 2 m/s', () => {
  const { particles, rotation } = DUST
  assert.deepEqual(counts(particles), [2, 5])
  assert.equal(particles.maxParticles, 5)
  assert.deepEqual(particles.initialSize, { start: 0.06, end: 0.22 })
  const lifetime = particles.lifetime!
  assert.equal(lifetime, 0.2)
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

test("an air jump's ring: 20 particles thrown out level at 2 m/s for 0.2 s, about 1.2 m across at 0.18 s", () => {
  const { particles, rotation } = RING
  assert.deepEqual(counts(particles), [20, 20])
  assert.deepEqual(particles.initialVelocitySpeed, { start: 2, end: 2 })
  assert.equal(particles.lifetime, 0.2)
  assert.ok(Vector3.distance(Vector3.rotate(Vector3.Forward(), rotation), Vector3.Up()) < 1e-6, 'a cone turned up')
  assert.ok(particles.shape?.$case === 'cone')
  const { angle, radius } = particles.shape.cone
  assert.equal(angle, 90, 'its rim particles leave level')
  const across = (t: number) => 2 * (radius! + 2 * t)
  assert.ok(Math.abs(across(0.18) - 1.2) <= 0.1, `${across(0.18)} m across`)
})

test('the emitters ride on the player: children of its entity at its feet, and a burst plays them where they are', () => {
  const emitters = new BurstEmitters(RING)
  emitters.init(engine.PlayerEntity)
  const entities = [...engine.getEntitiesWith(ParticleSystem)].map(([entity]) => entity)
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
  assert.equal(ParticleSystem.get(entity).bursts?.values[0].count, 20)

  const lifetime = RING.particles.lifetime!
  emitters.tick(5 + lifetime - 0.01)
  assert.deepEqual(playing(), [entity])
  emitters.tick(5 + lifetime)
  assert.deepEqual(playing(), [])
  assert.equal(ParticleSystem.get(entity).playbackState, PBParticleSystem_PlaybackState.PS_STOPPED)
})

test("footstep dust puffs on the footstep's event, at most once a gait's interval: walk 0.37 s, jog 0.31 s, run 0.25 s", () => {
  const feet = new Recorder()
  const vfx = new LocomotionVfx(new Recorder(), new Recorder(), feet, new WindRecorder())
  vfx.update(1, NONE, { src: LOCOMOTION.walk, sounds: [] }, GROUND) // no footstep this tick
  vfx.update(2, NONE, step(LOCOMOTION.walk), GROUND)
  vfx.update(2.36, NONE, step(LOCOMOTION.walk), GROUND) // too soon for a walk
  vfx.update(2.38, NONE, step(LOCOMOTION.walk), GROUND)
  vfx.update(2.68, NONE, step(LOCOMOTION.jog), GROUND) // too soon for a jog
  vfx.update(2.7, NONE, step(LOCOMOTION.jog), GROUND)
  vfx.update(2.94, NONE, step(LOCOMOTION.run), GROUND) // too soon for a run
  vfx.update(2.96, NONE, step(LOCOMOTION.run), GROUND)
  vfx.update(3.5, NONE, step(LOCOMOTION.idle), GROUND) // a clip without footsteps
  assert.deepEqual(feet.bursts, [2, 2.38, 2.7, 2.96])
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
  vfx.update(1, NONE, IDLE, GROUND)
  vfx.update(1.1, NONE, { src: 'glide.glb', sounds: [] }, { gliding: true, horizontalSpeed: 6 })
  assert.deepEqual(wind.updates, [[1, false, 0], [1.1, true, 6]])
})

// The pose the engine writes back to a foot's attached entity: from the player's position and rotation.
function writeBack(foot: Entity, y: number, rotation: Quaternion.ReadonlyQuaternion) {
  Transform.createOrReplace(foot, { position: Vector3.create(0.1, y, 0.2), rotation })
}

test("a footstep puffs under the lower foot's bone, at its sole, up and back from the avatar whatever the foot's turn", () => {
  const footDust = new FootDust()
  footDust.init()
  const [left, right] = footDust.feet
  assert.equal(AvatarAttach.get(left).anchorPointId, AvatarAnchorPointType.AAPT_LEFT_FOOT)
  assert.equal(AvatarAttach.get(right).anchorPointId, AvatarAnchorPointType.AAPT_RIGHT_FOOT)
  const emitterOf = (foot: Entity) => {
    const children = [...engine.getEntitiesWith(Transform, ParticleSystem)].filter(([, t]) => t.parent === foot)
    assert.equal(children.length, 1, 'one emitter on each foot')
    return children[0][0]
  }
  const playing = (e: Entity) => ParticleSystem.get(e).playbackState === PBParticleSystem_PlaybackState.PS_PLAYING
  // the emitter's place from the player: its own, turned and moved by the foot's
  const puffs = (foot: Entity, emitter: Entity, at: Vector3.ReadonlyVector3) => {
    const bone = Transform.get(foot)
    const { position, rotation } = Transform.get(emitter)
    const axis = Vector3.rotate(Vector3.Forward(), Quaternion.multiply(bone.rotation, rotation))
    const upAndBack = Vector3.create(0, Math.sin(50 * Math.PI / 180), -Math.cos(50 * Math.PI / 180))
    assert.ok(Vector3.distance(axis, upAndBack) < 1e-6, `throws along ${JSON.stringify(axis)}`)
    const start = Vector3.add(bone.position, Vector3.rotate(position, bone.rotation))
    assert.ok(Vector3.distance(start, at) < 1e-6, `starts at ${JSON.stringify(start)}`)
  }

  const leftTurn = Quaternion.fromEulerDegrees(20, 70, -100)
  const rightTurn = Quaternion.fromEulerDegrees(-35, 10, 80)
  writeBack(left, 0.3, leftTurn)
  writeBack(right, 0.08, rightTurn)
  footDust.tick(1)
  assert.ok(footDust.burst(1))
  assert.ok(playing(emitterOf(right)) && !playing(emitterOf(left)), 'the right foot is lower')
  puffs(right, emitterOf(right), Vector3.create(0.1, 0, 0.2)) // planted: on the ground under the foot

  // on stairs: the lower foot stands a step above the player's feet
  writeBack(left, 0.3, leftTurn)
  writeBack(right, 0.5, rightTurn)
  footDust.tick(1.5)
  assert.ok(footDust.burst(1.5))
  assert.ok(playing(emitterOf(left)), 'the left foot is lower')
  puffs(left, emitterOf(left), Vector3.create(0.1, 0.3 - ANKLE_HEIGHT, 0.2))
})

test("a foot's emitter plays one puff at a time: a step on a busy foot is dropped, the other foot's is free", () => {
  const footDust = new FootDust()
  footDust.init()
  const [left, right] = footDust.feet
  writeBack(left, 0.1, Quaternion.Identity())
  writeBack(right, 0.3, Quaternion.Identity())
  footDust.tick(1)
  assert.ok(footDust.burst(1))
  footDust.tick(1.1)
  assert.equal(footDust.burst(1.1), false, 'the left foot is still puffing')
  assert.equal(footDust.emitters[0].pool.dropped, 1)
  writeBack(left, 0.3, Quaternion.Identity())
  writeBack(right, 0.1, Quaternion.Identity())
  assert.ok(footDust.burst(1.1))
})

// The glider wind's emitter state: stopped, or playing and emitting or not.
function windOf(wind: GliderWind): 'stopped' | 'emitting' | 'fading' {
  const { playbackState, active } = ParticleSystem.get(wind.emitter!)
  if (playbackState === PBParticleSystem_PlaybackState.PS_STOPPED) return 'stopped'
  assert.equal(playbackState, PBParticleSystem_PlaybackState.PS_PLAYING)
  return active === true ? 'emitting' : 'fading'
}

test("the glider wind loops at the wing, behind the avatar, on an entity attached to the avatar's position", () => {
  const wind = new GliderWind()
  wind.init()
  const { parent, position, rotation } = Transform.get(wind.emitter!)
  assert.equal(AvatarAttach.get(parent!).anchorPointId, AvatarAnchorPointType.AAPT_POSITION)
  assert.deepEqual(position, Vector3.create(0, GLIDER_WING_HEIGHT, 0))
  const throws = Vector3.rotate(Vector3.Forward(), rotation)
  assert.ok(Vector3.distance(throws, Vector3.Backward()) < 1e-6, 'it throws the wind back')
  const particles = ParticleSystem.get(wind.emitter!)
  assert.equal(particles.loop, true)
  assert.equal(particles.simulationSpace, PBParticleSystem_SimulationSpace.PSS_WORLD)
  assert.equal(windOf(wind), 'stopped', 'it waits stopped')
})

test('the glider wind blows only while the avatar glides faster than 1 m/s across the ground', () => {
  const wind = new GliderWind()
  wind.init()
  wind.update(1, false, 8)
  assert.equal(windOf(wind), 'stopped', 'not gliding')
  wind.update(2, true, 1)
  assert.equal(windOf(wind), 'stopped', 'gliding at 1 m/s')
  wind.update(3, true, 1.1)
  assert.equal(windOf(wind), 'emitting')
  wind.update(4, true, 6)
  assert.equal(windOf(wind), 'emitting')
})

test('once the glider wind stops blowing, its emitter plays on until its last particles are gone, then stops', () => {
  const wind = new GliderWind()
  wind.init()
  wind.update(1, true, 6)
  wind.update(10, true, 0.5) // too slow: the last particles leave now and live 1.6 s
  assert.equal(windOf(wind), 'fading')
  wind.update(11.59, false, 0)
  assert.equal(windOf(wind), 'fading')
  wind.update(11.6, false, 0)
  assert.equal(windOf(wind), 'stopped')
  wind.update(12, true, 6)
  assert.equal(windOf(wind), 'emitting', 'it blows again')
})

test('the glider wind that blows again while it fades keeps playing', () => {
  const wind = new GliderWind()
  wind.init()
  wind.update(1, true, 6)
  wind.update(2, false, 6) // the glider closes
  wind.update(3, true, 6)
  assert.equal(windOf(wind), 'emitting')
  wind.update(4, true, 6)
  assert.equal(windOf(wind), 'emitting', 'the fade that started at 2 s does not stop it')
})
