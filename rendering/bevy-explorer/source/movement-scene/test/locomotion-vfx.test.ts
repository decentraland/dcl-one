import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, Entity, ParticleSystem, PBParticleSystem_PlaybackState, Transform } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { AnimationParameters } from '../src/animation-parameters'
import {
  BurstEmitters, BurstPool, DUST, DUST_INTERVAL, Emitter, LocomotionVfx, MovementEventDetector, MovementEvents,
  MovementTick, movementTick, RING,
} from '../src/locomotion-vfx'
import { DT, Player } from './player'

const NONE: MovementEvents = { jump: false, airJump: false, landing: false }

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

test('dust puffs at most once a DUST_INTERVAL for jumps and for landings apart; the ring every air jump', () => {
  const dust = new Recorder()
  const ring = new Recorder()
  const vfx = new LocomotionVfx(dust, ring)
  vfx.update(1, { ...NONE, jump: true })
  vfx.update(1.1, { ...NONE, landing: true }) // a landing does not wait for the jump's puff
  vfx.update(1.2, { ...NONE, jump: true }) // too soon after the last jump puff
  vfx.update(1.25, { ...NONE, jump: true })
  vfx.update(1.3, { ...NONE, landing: true }) // too soon after the last landing puff
  vfx.update(1.3, { ...NONE, airJump: true })
  vfx.update(1.31, { ...NONE, airJump: true })
  assert.deepEqual(dust.bursts, [1, 1.1, 1 + DUST_INTERVAL])
  assert.deepEqual(ring.bursts, [1.3, 1.31])
  assert.equal(dust.ticks, 7, 'the pools advance on every tick, with or without an event')
})

test('a puff the pool drops does not hold the next one back', () => {
  const dust = new Recorder()
  const vfx = new LocomotionVfx(dust, new Recorder())
  dust.accepting = false
  vfx.update(1, { ...NONE, jump: true })
  dust.accepting = true
  vfx.update(1.1, { ...NONE, jump: true })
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
