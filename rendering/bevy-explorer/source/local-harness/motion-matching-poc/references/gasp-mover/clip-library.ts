import {mixGaspLocalJoint} from './blend.ts'

export interface GaspSequence {
  path: string
  first: number
  count: number
  duration: number
  rate: number
  markers: readonly {name: string, time: number}[]
  rootMotion: boolean
  forceRootLock: boolean
  rootMotionRootLock: string
  positionQuantizer?: number
}

interface GaspBlendSpace {
  path: string
  targetWeightSpeed: number
  samples: readonly {
    path: string, position: readonly [number, number, number], rate: number, mirror: boolean, singleFrame: number | null
  }[]
}

export interface GaspClipManifest {
  version: 1
  bones: readonly string[]
  parents: readonly number[]
  rate: number
  clips: readonly GaspSequence[]
  blendSpaces: readonly GaspBlendSpace[]
  encoding?: {format: 'i16', positionStepCm: number, positionQuantizers?: readonly PositionQuantizer[]}
}

type PositionQuantizer = number | {
  centerCm: readonly number[]
  stepCm: readonly number[]
}

type GaspClipOptions = {
  asset: string
  phase: number
  mirror?: boolean
  parameters?: readonly [number, number, number]
}

/** Source joint transforms in Unreal local space and centimetres. */
export function createGaspClipLibrary(metadata: Readonly<GaspClipManifest>, bytes: Uint8Array) {
  if (metadata.version !== 1 || metadata.rate <= 0 || !metadata.bones.length ||
      metadata.parents.length !== metadata.bones.length || metadata.parents[0] !== -1 ||
      metadata.parents.slice(1).some((parent, child) => parent < 0 || parent > child)) {
    throw new Error('Invalid GASP clip skeleton')
  }
  const stride = 7 * metadata.bones.length
  const packed = metadata.encoding
  if (packed && (packed.format !== 'i16' || !(packed.positionStepCm > 0) || packed.positionStepCm > .1)) {
    throw new Error('Invalid GASP clip encoding')
  }
  const quantizers = packed ? packed.positionQuantizers ?? [packed.positionStepCm] : []
  const axisCount = 3 * metadata.bones.length
  if (packed && (!quantizers.length || quantizers.some(value => typeof value === 'number'
    ? !(value > 0) || value > .1
    : value.centerCm.length !== axisCount || value.stepCm.length !== axisCount ||
      !value.centerCm.every(Number.isFinite) || !value.stepCm.every(step => step >= 0 && step <= .1)))) {
    throw new Error('Invalid GASP position quantizer')
  }
  const bytesPerValue = packed ? 2 : 4
  const aligned = bytes.byteOffset % bytesPerValue === 0 ? bytes : bytes.slice()
  const data = packed ?
    new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / bytesPerValue) :
    new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / bytesPerValue)
  const nextPose = new Float32Array(stride)
  const frames = data.length / stride
  if (!Number.isInteger(frames) || metadata.clips.some(clip => !clip.path ||
      !Number.isInteger(clip.first) || clip.first < 0 || !Number.isInteger(clip.count) ||
      clip.count <= 0 || clip.first + clip.count > frames || clip.duration < 0 ||
      clip.positionQuantizer !== undefined && (!Number.isInteger(clip.positionQuantizer) ||
        quantizers[clip.positionQuantizer] === undefined))) {
    throw new Error('Invalid GASP clip range')
  }
  const clips = new Map(metadata.clips.map(clip => [clip.path, clip]))
  const flatSamples = new Map<string, GaspSequence>()
  for (const space of metadata.blendSpaces) {
    const center = space.samples.find(sample => sample.position.every(value => value === 0))
    const sequence = center && clips.get(center.path)
    if (sequence && center.rate === 1 && !center.mirror && center.singleFrame === null) {
      flatSamples.set(space.path, sequence)
    }
  }

  function readFrame(start: number, into: Float32Array, quantizer: PositionQuantizer | undefined) {
    const source = data.subarray(start, start + stride)
    if (quantizer === undefined) {
      into.set(source)
      return
    }
    for (let joint = 0, position = 0; joint < stride; joint += 7, position += 3) {
      if (typeof quantizer === 'number') {
        for (let i = joint; i < joint + 3; i++) into[i] = source[i] * quantizer
      } else {
        for (let axis = 0; axis < 3; axis++) {
          into[joint + axis] = source[joint + axis] * quantizer.stepCm[position + axis] + quantizer.centerCm[position + axis]
        }
      }
      let lengthSquared = 0
      for (let i = joint + 3; i < joint + 7; i++) lengthSquared += source[i] ** 2
      const inverse = 1 / Math.sqrt(lengthSquared)
      for (let i = joint + 3; i < joint + 7; i++) into[i] = source[i] * inverse
    }
  }

  function sample({asset, phase, mirror, parameters}: GaspClipOptions, into: Float32Array) {
    const blendSpace = !clips.has(asset)
    const clip = blendSpace ? flatSamples.get(asset) : clips.get(asset)
    if (!clip || mirror || blendSpace && parameters?.some(value => value !== 0)) {
      throw new Error('Unsupported GASP source sample ' + asset)
    }
    if (into.length !== stride || !Number.isFinite(phase)) throw new Error('Invalid GASP sample target')
    const clampedPhase = Math.max(0, Math.min(phase, clip.duration))
    const currentFrame = Math.min(clip.count - 1, Math.floor(clampedPhase * metadata.rate))
    const nextFrame = Math.min(clip.count - 1, currentFrame + 1)
    const start = (clip.first + currentFrame) * stride
    const quantizer = quantizers[clip.positionQuantizer ?? 0]
    readFrame(start, into, quantizer)
    if (currentFrame === nextFrame) return
    const next = (clip.first + nextFrame) * stride
    const leftTime = currentFrame / metadata.rate
    const rightTime = Math.min(clip.duration, nextFrame / metadata.rate)
    if (rightTime <= leftTime) return
    const alpha = (clampedPhase - leftTime) / (rightTime - leftTime)
    if (alpha <= 0) return
    readFrame(next, nextPose, quantizer)
    for (let joint = 0; joint < stride; joint += 7) mixGaspLocalJoint(into, nextPose, joint, alpha)
  }

  return {sample, clips, flatSamples, bones: metadata.bones, parents: metadata.parents}
}

export function composeGaspWorldPose(
  local: Float32Array,
  parents: readonly number[],
  model: ArrayLike<number>,
  output: Float32Array,
) {
  for (let joint = 0; joint < parents.length; joint++) {
    const offset = joint * 7
    const base = parents[joint] < 0 ? model : output
    const i = parents[joint] < 0 ? 0 : parents[joint] * 7
    const px = local[offset], py = local[offset + 1], pz = local[offset + 2]
    const qx = base[i + 3], qy = base[i + 4], qz = base[i + 5], qw = base[i + 6]
    const tx = 2 * (qy * pz - qz * py), ty = 2 * (qz * px - qx * pz), tz = 2 * (qx * py - qy * px)
    output[offset] = base[i] + px + qw * tx + qy * tz - qz * ty
    output[offset + 1] = base[i + 1] + py + qw * ty + qz * tx - qx * tz
    output[offset + 2] = base[i + 2] + pz + qw * tz + qx * ty - qy * tx
    const x = local[offset + 3], y = local[offset + 4], z = local[offset + 5], w = local[offset + 6]
    output[offset + 3] = qw * x + qx * w + qy * z - qz * y
    output[offset + 4] = qw * y - qx * z + qy * w + qz * x
    output[offset + 5] = qw * z + qx * y - qy * x + qz * w
    output[offset + 6] = qw * w - qx * x - qy * y - qz * z
  }
}
