// What the client holds on the GPU, from the WebGPU objects its workers have.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import type { DclDevClient } from '../../driver/dcl-dev.ts'
import { gpuObjectsProbe, textureBytes, type TextureSize } from '../../profile/gpu-objects.ts'

const texture = (more: Partial<TextureSize>): TextureSize => ({ format: 'rgba8unorm', width: 4, height: 4, layers: 1, dimension: '2d', mips: 1, samples: 1, ...more })

describe("when a texture's bytes are counted", () => {
  for (const [what, given, bytes] of [
    ['four bytes a texel', {}, 64],
    ['every mip, down to one texel', { mips: 3 }, 64 + 16 + 4],
    ['every layer', { layers: 6 }, 384],
    ['every sample', { samples: 4 }, 256],
    ['a 3D texture, whose depth halves too', { dimension: '3d', layers: 4, mips: 2 }, 256 + 32],
    ['a 16 bit float format', { format: 'rgba16float' }, 128],
    ['a depth format', { format: 'depth32float' }, 64],
    ['a compressed format, by its blocks', { format: 'bc7-rgba-unorm-srgb', width: 8 }, 32],
    ['a compressed mip smaller than a block', { format: 'bc1-rgba-unorm', mips: 3 }, 24],
    ['a compressed format with blocks of its own', { format: 'astc-8x5-unorm', width: 16, height: 6 }, 64]
  ] as const) {
    it(`should count ${what}`, () => {
      assert.equal(textureBytes(texture(given)), bytes)
    })
  }

  it('should say nothing of a format it does not know', () => {
    assert.equal(textureBytes(texture({ format: 'depth32float-stencil8' })), undefined)
  })
})

describe("when the GPU's objects are read as a phase ends", () => {
  let held: Record<'GPUBuffer' | 'GPUTexture' | 'GPUBindGroup' | 'GPURenderPipeline' | 'GPUComputePipeline', unknown[]>
  let notes: string[]
  const read = async (): Promise<Record<string, number | null>> => gpuObjectsProbe({ liveObjects: (async () => ({ values: held, silent: 3 })) as unknown as DclDevClient['liveObjects'] }, (note) => notes.push(note)).end!()

  beforeEach(() => {
    notes = []
    held = { GPUBuffer: [1024 ** 2, 1024 ** 2], GPUTexture: [texture({ width: 512, height: 512 })], GPUBindGroup: [1, 1, 1], GPURenderPipeline: [1, 1], GPUComputePipeline: [1] }
  })

  it('should count them and add up their sizes', async () => {
    assert.deepEqual(await read(), { gpuBuffers: 2, gpuBufferMiB: 2, gpuTextures: 1, gpuTextureMiB: 1, gpuBindGroups: 3, gpuPipelines: 3 })
    assert.deepEqual(notes, [])
  })

  describe('and one texture is in a format of unknown size', () => {
    beforeEach(() => {
      held.GPUTexture.push(texture({ format: 'depth32float-stencil8' }))
    })

    it('should give no size rather than one that lacks it', async () => {
      const { gpuTextures, gpuTextureMiB } = await read()
      assert.deepEqual([gpuTextures, gpuTextureMiB], [2, null])
      assert.deepEqual(notes, ['the size of GPU textures in depth32float-stencil8'])
    })
  })

  describe("and the renderer's thread does not answer", () => {
    beforeEach(() => {
      for (const type of Object.keys(held) as (keyof typeof held)[]) held[type] = []
    })

    it('should give null for each, never 0', async () => {
      assert.deepEqual(new Set(Object.values(await read())), new Set([null]))
      assert.equal(notes.length, 1)
    })
  })
})
