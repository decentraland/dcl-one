import { Engine, components, componentDefinitionByName } from '../../../packages/@dcl/ecs/src'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { testComponentSerialization } from './assertion'

describe('Generated AvatarMovementInfo ProtoBuf', () => {
  it('is the core component 1500', () => {
    const AvatarMovementInfo = components.AvatarMovementInfo(Engine())
    expect(AvatarMovementInfo.componentId).toBe(1500)
    expect(AvatarMovementInfo.componentName).toBe('core::AvatarMovementInfo')
    expect(componentDefinitionByName['core::AvatarMovementInfo']).toBe(components.AvatarMovementInfo)
  })

  it('should serialize/deserialize AvatarMovementInfo', () => {
    const AvatarMovementInfo = components.AvatarMovementInfo(Engine())

    testComponentSerialization(AvatarMovementInfo, {
      stepTime: 0.016,
      previousStepTime: 0.032,
      requestedVelocity: { x: 1, y: 0, z: 2 },
      actualVelocity: { x: 0.5, y: 0, z: 1 },
      externalVelocity: { x: 0, y: 3, z: 0 },
      activeAvatarLocomotionSettings: {
        walkSpeed: 1,
        jogSpeed: 2,
        runSpeed: 3,
        jumpHeight: 4,
        runJumpHeight: 5,
        hardLandingCooldown: 6,
        doubleJumpHeight: 7,
        glidingSpeed: 8,
        glidingFallingSpeed: 9
      },
      activeInputModifier: {
        mode: {
          $case: 'standard',
          standard: {
            disableAll: false,
            disableWalk: true,
            disableJog: false,
            disableRun: true,
            disableJump: false,
            disableEmote: true,
            disableDoubleJump: false,
            disableGliding: true
          }
        }
      },
      walkTarget: { x: 8, y: 0, z: 8 },
      walkThreshold: 0.5,
      activeAnimationState: {
        src: 'assets/Walk.glb',
        loop: true,
        speed: 1,
        idle: false,
        playbackTime: 0.75,
        duration: 1.5,
        loopCount: 4
      }
    })

    testComponentSerialization(AvatarMovementInfo, {
      stepTime: 0,
      previousStepTime: 0,
      requestedVelocity: undefined,
      actualVelocity: undefined,
      externalVelocity: undefined,
      activeAvatarLocomotionSettings: undefined,
      activeInputModifier: undefined,
      walkTarget: undefined,
      walkThreshold: undefined,
      activeAnimationState: undefined
    })
  })

  it('writes the fields as the protocol numbers them', () => {
    const AvatarMovementInfo = components.AvatarMovementInfo(Engine())
    const buffer = new ReadWriteByteBuffer()
    AvatarMovementInfo.schema.serialize(
      {
        stepTime: 1,
        previousStepTime: 2,
        requestedVelocity: undefined,
        actualVelocity: undefined,
        externalVelocity: undefined,
        activeAvatarLocomotionSettings: undefined,
        activeInputModifier: undefined,
        walkThreshold: 0.5
      },
      buffer
    )
    // step_time = 1 (float 1), previous_step_time = 2 (float 2), walk_threshold = 9 (float 0.5)
    expect(Buffer.from(buffer.toBinary()).toString('hex')).toBe('0d0000803f15000000404d0000003f')
  })
})
