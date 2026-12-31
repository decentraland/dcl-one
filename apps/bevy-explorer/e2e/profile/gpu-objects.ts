// Counts what the client holds on the GPU, from the WebGPU objects of its workers.
import type { DclDevClient } from '../driver/dcl-dev.ts'
import type { Probe } from './measure.ts'

export interface TextureSize {
  format: string
  width: number
  height: number
  /** Array layers, or the depth of a 3D texture. */
  layers: number
  dimension: string
  mips: number
  samples: number
}

/** What a block of texels takes, and how many texels wide and tall it is. Undefined for a format this
 *  does not know, or whose size the browser chooses. */
export function blockOf(format: string): { bytes: number; width: number; height: number } | undefined {
  const plain = /^(r|rg|rgba|bgra)(8|16|32)(unorm|snorm|uint|sint|float)(-srgb)?$/.exec(format)
  if (plain) return { bytes: ({ r: 1, rg: 2, rgba: 4, bgra: 4 }[plain[1]!]! * Number(plain[2])) / 8, width: 1, height: 1 }
  if (/^(rgb9e5|rgb10a2|rg11b10)|^depth32float$|^depth24plus$/.test(format)) return { bytes: 4, width: 1, height: 1 }
  if (format === 'depth16unorm') return { bytes: 2, width: 1, height: 1 }
  if (format === 'stencil8') return { bytes: 1, width: 1, height: 1 }
  if (/^bc[1-7]/.test(format)) return { bytes: /^bc[14]/.test(format) ? 8 : 16, width: 4, height: 4 }
  if (/^(etc2-rgb8|eac-r11)/.test(format)) return { bytes: 8, width: 4, height: 4 }
  if (/^(etc2-rgba8|eac-rg11)/.test(format)) return { bytes: 16, width: 4, height: 4 }
  const astc = /^astc-(\d+)x(\d+)/.exec(format)
  return astc ? { bytes: 16, width: Number(astc[1]), height: Number(astc[2]) } : undefined
}

/** The bytes of a texture's texels, without the padding a GPU adds. */
export function textureBytes({ format, width, height, layers, dimension, mips, samples }: TextureSize): number | undefined {
  const block = blockOf(format)
  if (!block) return undefined
  let total = 0
  for (let mip = 0; mip < mips; mip++) {
    const across = Math.ceil(Math.max(1, width >> mip) / block.width)
    const down = Math.ceil(Math.max(1, height >> mip) / block.height)
    total += across * down * (dimension === '3d' ? Math.max(1, layers >> mip) : layers) * block.bytes * samples
  }
  return total
}

const READS = {
  GPUBuffer: '({ size }) => size',
  GPUTexture: '({ format, width, height, depthOrArrayLayers: layers, dimension, mipLevelCount: mips, sampleCount: samples }) => ({ format, width, height, layers, dimension, mips, samples })',
  GPUBindGroup: '() => 1',
  GPURenderPipeline: '() => 1',
  GPUComputePipeline: '() => 1'
}

/** Read as each phase ends. The browser collects the workers' garbage for it, so it is asked for. */
export function gpuObjectsProbe({ liveObjects }: Pick<DclDevClient, 'liveObjects'>, note?: (problem: string) => void): Probe {
  return {
    async end() {
      const { values } = await liveObjects(READS)
      const buffers = values.GPUBuffer as number[]
      const textures = values.GPUTexture as TextureSize[]
      // the renderer always has buffers: its thread did not answer
      if (buffers.length === 0) {
        note?.("the GPU's objects: the renderer's thread did not answer in time")
        return { gpuBuffers: null, gpuBufferMiB: null, gpuTextures: null, gpuTextureMiB: null, gpuBindGroups: null, gpuPipelines: null }
      }
      const sizes = textures.map(textureBytes)
      const unknown = [...new Set(textures.filter((_, index) => sizes[index] === undefined).map(({ format }) => format))]
      if (unknown.length > 0) note?.(`the size of GPU textures in ${unknown.join(', ')}`)
      const MiB = (bytes: readonly number[]): number => bytes.reduce((sum, value) => sum + value, 0) / 1024 ** 2
      return {
        gpuBuffers: buffers.length,
        gpuBufferMiB: MiB(buffers),
        gpuTextures: textures.length,
        gpuTextureMiB: unknown.length > 0 ? null : MiB(sizes as number[]),
        gpuBindGroups: values.GPUBindGroup.length,
        gpuPipelines: values.GPURenderPipeline.length + values.GPUComputePipeline.length
      }
    }
  }
}
