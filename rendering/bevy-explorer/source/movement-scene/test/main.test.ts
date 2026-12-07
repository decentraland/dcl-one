import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AvatarAnchorPointType, AvatarAttach, engine, ParticleSystem, PBParticleSystem_PlaybackState, Transform,
} from '@dcl/sdk/ecs'
import { main } from '../src/index'
import { WIND_PARTICLES } from '../src/locomotion-vfx'

test("the scene's main sets up the glider's wind: its two emitters wait stopped on the avatar", () => {
  main()
  const wind = [...engine.getEntitiesWith(ParticleSystem, Transform)].filter(([, particles]) =>
    particles.texture?.src === WIND_PARTICLES.texture?.src && particles.faceTravelDirection === true)
  assert.equal(wind.length, 2, 'one emitter each side')
  for (const [, particles, transform] of wind) {
    assert.equal(particles.playbackState, PBParticleSystem_PlaybackState.PS_STOPPED)
    assert.equal(AvatarAttach.get(transform.parent!).anchorPointId, AvatarAnchorPointType.AAPT_POSITION)
  }
})
