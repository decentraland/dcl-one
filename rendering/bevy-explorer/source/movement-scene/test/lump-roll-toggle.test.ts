// Revert before merge, with src/lump-roll-toggle.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, Entity, ParticleSystem } from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import { BurstEmitters, DUST, RING } from '../src/locomotion-vfx'
import { lumpRollOn, setLumpRoll } from '../src/lump-roll-toggle'

const startRotations = () =>
  [...engine.getEntitiesWith(ParticleSystem)].map(([entity, particles]): [Entity, Quaternion.ReadonlyQuaternion] =>
    [entity, particles.initialRotation ?? Quaternion.Identity()])

test('the switch turns every emitter upright and gives each its own roll back', () => {
  const parent = engine.addEntity()
  new BurstEmitters(DUST).init(parent)
  new BurstEmitters(RING).init(parent)
  const rolled = startRotations()
  assert.ok(lumpRollOn(), 'the roll is on at the start')
  assert.ok(rolled.some(([, r]) => Math.abs(r.z) > 1e-3), 'the emitters roll their lumps to begin with')

  setLumpRoll(false)
  assert.equal(lumpRollOn(), false)
  for (const [entity, r] of startRotations()) {
    assert.ok(Quaternion.angle(r, Quaternion.Identity()) < 1e-6, `emitter ${entity} starts its lumps upright`)
  }

  setLumpRoll(false)
  setLumpRoll(true)
  assert.ok(lumpRollOn())
  const back = new Map(startRotations())
  for (const [entity, r] of rolled) {
    assert.ok(Quaternion.angle(back.get(entity)!, r) < 1e-6, `emitter ${entity} rolls its lumps as before`)
  }
})
