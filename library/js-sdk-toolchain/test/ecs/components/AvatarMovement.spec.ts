import { Engine, components, componentDefinitionByName } from '../../../packages/@dcl/ecs/src'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { testComponentSerialization } from './assertion'

describe('Generated AvatarMovement ProtoBuf', () => {
  it('is the core component 1501', () => {
    const AvatarMovement = components.AvatarMovement(Engine())
    expect(AvatarMovement.componentId).toBe(1501)
    expect(AvatarMovement.componentName).toBe('core::AvatarMovement')
    expect(componentDefinitionByName['core::AvatarMovement']).toBe(components.AvatarMovement)
  })

  it('should serialize/deserialize AvatarMovement', () => {
    const AvatarMovement = components.AvatarMovement(Engine())

    testComponentSerialization(AvatarMovement, {
      velocity: { x: 1, y: 2, z: 3 },
      orientation: 90,
      groundDirection: { x: 0, y: -1, z: 0 },
      walkSuccess: true,
      animation: {
        src: 'assets/Walk.glb',
        loop: true,
        speed: 1.5,
        idle: false,
        transitionSeconds: 0.25,
        playbackTime: 2,
        sounds: ['assets/step.mp3']
      },
      tiltPitch: 10,
      tiltRoll: -5
    })

    testComponentSerialization(AvatarMovement, {
      velocity: undefined,
      orientation: 0,
      groundDirection: undefined,
      walkSuccess: undefined,
      animation: undefined,
      tiltPitch: undefined,
      tiltRoll: undefined
    })
  })

  it('writes the fields as the protocol numbers them', () => {
    const AvatarMovement = components.AvatarMovement(Engine())
    const buffer = new ReadWriteByteBuffer()
    AvatarMovement.schema.serialize({ velocity: { x: 0, y: 0, z: 0 }, orientation: 1, walkSuccess: false }, buffer)
    // velocity = 1 (an empty message), orientation = 2 (float 1), walk_success = 4 (false, written because it is set)
    expect(Buffer.from(buffer.toBinary()).toString('hex')).toBe('0a00150000803f2000')
  })
})
