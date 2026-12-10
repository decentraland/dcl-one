import { Engine, components, componentDefinitionByName } from '../../../packages/@dcl/ecs/src'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { Tonemapping } from '../../../packages/@dcl/ecs/src/components/generated/pb/decentraland/sdk/components/post_processing.gen'
import { testComponentSerialization } from './assertion'

describe('Generated PostProcessing ProtoBuf', () => {
  it('is the core component 1226', () => {
    const PostProcessing = components.PostProcessing(Engine())
    expect(PostProcessing.componentId).toBe(1226)
    expect(PostProcessing.componentName).toBe('core::PostProcessing')
    expect(componentDefinitionByName['core::PostProcessing']).toBe(components.PostProcessing)
  })

  it('should serialize/deserialize PostProcessing', () => {
    const PostProcessing = components.PostProcessing(Engine())

    testComponentSerialization(PostProcessing, {
      tonemapping: Tonemapping.TONEMAP_ACES,
      exposure: 1.5,
      colorGrading: { saturation: 0.5, contrast: 1.25, hueShift: -1, temperature: 0.25, tint: -0.25 },
      bloomIntensity: 0.5,
      depthOfField: { intensity: 0.75, focusStart: 10, focusEnd: 100 }
    })

    testComponentSerialization(PostProcessing, {
      tonemapping: undefined,
      exposure: undefined,
      colorGrading: undefined,
      bloomIntensity: undefined,
      depthOfField: undefined
    })
  })

  it('writes the fields as the protocol numbers them', () => {
    const PostProcessing = components.PostProcessing(Engine())
    const buffer = new ReadWriteByteBuffer()
    PostProcessing.schema.serialize({ tonemapping: Tonemapping.TONEMAP_NONE, bloomIntensity: 0 }, buffer)
    // tonemapping = 1 (TONEMAP_NONE), bloom_intensity = 4 (float 0, written because it is set)
    expect(Buffer.from(buffer.toBinary()).toString('hex')).toBe('08012500000000')
  })

  it('writes the bytes the Explorer bridge scene sets on a cut-out camera', () => {
    const PostProcessing = components.PostProcessing(Engine())
    const buffer = new ReadWriteByteBuffer()
    PostProcessing.schema.serialize({ tonemapping: Tonemapping.TONEMAP_NONE }, buffer)
    expect(Buffer.from(buffer.toBinary()).toString('hex')).toBe('0801')
  })
})
