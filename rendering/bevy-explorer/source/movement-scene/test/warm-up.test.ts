// The scene's start (src/index.ts) draws the unseen copies of the effects until WARM_UP_TIME after the player's first
// tick in the world. Its own file: main() adds the scene's systems to the engine.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AvatarMovementInfo, engine, ParticleSystem, Transform } from '@dcl/sdk/ecs'
import { EFFECT_WARM_UPS, WARM_UP_TIME } from '../src/locomotion-vfx'
import { LOCOMOTION } from '../src/character-animator'
import { main } from '../src/index'

const DT = 1 / 30
const INFO = {
  stepTime: DT, previousStepTime: DT, requestedVelocity: undefined, actualVelocity: undefined,
  externalVelocity: undefined, activeAvatarLocomotionSettings: undefined, activeInputModifier: undefined,
}

// the scene's unseen particles: transparent copies under the player's entity
function unseenCopies(): number {
  let count = 0
  for (const [entity, particles] of engine.getEntitiesWith(ParticleSystem)) {
    if (Transform.getOrNull(entity)?.parent === engine.PlayerEntity && particles.initialColor?.start?.a === 0) count++
  }
  return count
}

async function ticks(seconds: number) {
  for (let t = 0; t < seconds; t += DT) await engine.update(DT)
}

test("the scene's start warms the effects up until WARM_UP_TIME after the player's first tick in the world", async () => {
  Transform.create(engine.PlayerEntity)
  Transform.create(engine.CameraEntity)
  AvatarMovementInfo.create(engine.PlayerEntity, INFO)
  main()
  const copies = unseenCopies()
  assert.ok(copies >= EFFECT_WARM_UPS.length, `${copies} copies`)
  await ticks(WARM_UP_TIME + 1) // the realm loads
  assert.equal(unseenCopies(), copies, 'kept while the player is out of the world')
  AvatarMovementInfo.createOrReplace(engine.PlayerEntity, {
    ...INFO,
    activeAnimationState: { src: LOCOMOTION.idle, loop: true, speed: 1, idle: true, playbackTime: 0, duration: 1, loopCount: 0 },
  })
  await ticks(WARM_UP_TIME - 0.5)
  assert.equal(unseenCopies(), copies, 'still warming up')
  await ticks(1)
  assert.equal(unseenCopies(), 0, 'gone')
})
