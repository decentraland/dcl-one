// The scene's start (src/index.ts) sets up the effects, the glider's wind as streaks, and draws their unseen copies
// until WARM_UP_TIME after the player's first tick in the world. Its own file: main() adds the scene's systems to the
// engine.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AvatarAnchorPointType, AvatarAttach, AvatarMovementInfo, engine, MeshRenderer, ParticleSystem, Transform } from '@dcl/sdk/ecs'
import { EFFECT_WARM_UPS, GLIDER_RIBBONS, UNSEEN_SIZE, WARM_UP_TIME } from '../src/locomotion-vfx'
import { LOCOMOTION } from '../src/character-animator'
import { main } from '../src/index'

const DT = 1 / 30
const INFO = {
  stepTime: DT, previousStepTime: DT, requestedVelocity: undefined, actualVelocity: undefined,
  externalVelocity: undefined, activeAvatarLocomotionSettings: undefined, activeInputModifier: undefined,
}

// the scene's unseen copies under the player's entity: transparent particles, and boxes far under a pixel
function unseenCopies(): number {
  let count = 0
  for (const [entity, transform] of engine.getEntitiesWith(Transform)) {
    if (transform.parent !== engine.PlayerEntity) continue
    const particles = ParticleSystem.getOrNull(entity)
    if (particles !== null && particles.initialColor?.start?.a === 0) count++
    else if (MeshRenderer.getOrNull(entity) !== null && transform.scale.x === UNSEEN_SIZE) count++
  }
  return count
}

// The glider's wind: the boxes under an entity under one attached to the avatar's position.
function windStreaks(): number {
  let count = 0
  for (const [, transform] of engine.getEntitiesWith(Transform, MeshRenderer)) {
    const wing = transform.parent === undefined ? null : Transform.getOrNull(transform.parent)
    const avatar = wing?.parent === undefined ? null : AvatarAttach.getOrNull(wing.parent)
    if (avatar?.anchorPointId === AvatarAnchorPointType.AAPT_POSITION) count++
  }
  return count
}

// The particle emitters that loop, but for the unseen copies under the player's entity.
function loopingEmitters(): number {
  let count = 0
  for (const [entity, particles] of engine.getEntitiesWith(ParticleSystem)) {
    if (particles.loop === true && Transform.getOrNull(entity)?.parent !== engine.PlayerEntity) count++
  }
  return count
}

async function ticks(seconds: number) {
  for (let t = 0; t < seconds; t += DT) await engine.update(DT)
}

test("the scene's start sets the glider's wind as streaks and warms the effects up until WARM_UP_TIME after the player's first tick in the world", async () => {
  Transform.create(engine.PlayerEntity)
  Transform.create(engine.CameraEntity)
  AvatarMovementInfo.create(engine.PlayerEntity, INFO)
  main()
  assert.equal(windStreaks(), GLIDER_RIBBONS.count, "the glider's wind is its streaks")
  assert.equal(loopingEmitters(), 0, 'and no looping particles')
  const copies = unseenCopies()
  assert.equal(copies, EFFECT_WARM_UPS.length, `${copies} copies`)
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
