export type GaspBlendCurve = 'linear' | 'quadratic-in-out'

export interface GaspBlendCommand<Asset> {
  asset: Asset
  phase: number
  clipSeconds: number
  rate: number
  mirror: boolean
  loop: boolean
  floatPhase?: boolean
  seconds: number
  curve: GaspBlendCurve
  activationDelay?: number
  boneSeconds?: Readonly<Float32Array>
}

interface GaspBlendPlayer<Asset> extends GaspBlendCommand<Asset> {
  elapsed: number
  delay: number
  baseRate: number
  slot: number
  stored?: Float32Array
}

export interface GaspBlendOptions {
  boneCount: number
  maxActiveBlends: number
  depthTimeMultiplier: number
  overrideBefore: number
  storeOverflow: boolean
}

export function gaspBlendAlpha(elapsed: number, seconds: number, delay: number, curve: GaspBlendCurve) {
  if (delay > 0) return 0
  if (seconds <= 0) return 1
  const fraction = Math.min(1, elapsed / seconds)
  if (curve === 'linear') return fraction
  return fraction < .5 ? 2 * fraction * fraction : 1 - 2 * (1 - fraction) ** 2
}

/** Evaluates local-space translation and rotation for each active animation layer. */
export function createGaspBlendStack<Asset>(options: Readonly<GaspBlendOptions>) {
  if (!Number.isInteger(options.boneCount) || options.boneCount <= 0 || !Number.isInteger(options.maxActiveBlends) ||
      options.maxActiveBlends < 1 || options.depthTimeMultiplier <= 0 || options.overrideBefore < 0) {
    throw new RangeError('Invalid GASP Blend Stack settings')
  }
  const layers: GaspBlendPlayer<Asset>[] = []
  let latestSlot=-1
  const poseSize = options.boneCount * 7
  const sample = new Float32Array(poseSize)
  const depthTimeScale = Array.from({length: options.maxActiveBlends + 2}, (_, depth) => {
    return depth === 0 ? 1 : options.depthTimeMultiplier ** (depth + 1)
  })

  function reset() {
    layers.length = 0
    latestSlot=-1
  }

  function blendTo(command: Readonly<GaspBlendCommand<Asset>>) {
    if (command.boneSeconds && command.boneSeconds.length !== options.boneCount) {
      throw new RangeError('GASP blend profile does not match the sampled skeleton')
    }
    if (!Number.isFinite(command.seconds) || command.seconds < 0 ||
        (command.curve !== 'linear' && command.curve !== 'quadratic-in-out')) {
      throw new RangeError('Unsupported GASP blend request')
    }
    const first = layers[0]
    const layer: GaspBlendPlayer<Asset> = {
      ...command, elapsed: 0, delay: command.activationDelay ?? 0, baseRate: command.rate, slot:latestSlot,
    }
    if (!first) {
      layer.seconds = 0
      layer.boneSeconds = undefined
      layer.slot=latestSlot=0
      layers.push(layer)
    } else if (first.delay > 0 || (first.elapsed < options.overrideBefore && first.elapsed < first.seconds) ||
        layers.length >= depthTimeScale.length) {
      layers[0] = layer
    } else {
      layer.slot=latestSlot=(latestSlot+1)%(options.maxActiveBlends+1)
      layers.unshift(layer)
    }
  }

  function advance(dt: number) {
    if (!(dt > 0)) return
    let remaining = 1
    for (let depth = 0; depth < layers.length; depth++) {
      const layer = layers[depth]
      const alpha = gaspBlendAlpha(layer.elapsed, layer.seconds, layer.delay, layer.curve)
      const time = Math.max(0, dt - layer.delay)
      layer.delay = Math.max(0, layer.delay - dt)
      layer.elapsed += time * depthTimeScale[depth]
      if (!layer.stored && time > 0) {
        // UE sequence players store and advance the phase as a float, including before stepped curves.
        const phase = layer.floatPhase ? Math.fround(Math.fround(layer.phase) + Math.fround(Math.fround(time) * Math.fround(layer.rate))) :
          layer.phase + time * layer.rate
        layer.phase = layer.loop && layer.clipSeconds > 0 ?
          ((phase % layer.clipSeconds) + layer.clipSeconds) % layer.clipSeconds :
          Math.max(0, Math.min(phase, layer.clipSeconds))
      }
      remaining *= 1 - alpha
      if (remaining < .0001) {
        layers.length = depth + 1
        break
      }
    }
  }

  function setRate(rate: number) {
    if (layers.length) layers[0].rate = layers[0].baseRate = rate
  }

  function updateRates(multiplier: (layer:Readonly<GaspBlendPlayer<Asset>>)=>number) {
    for (const layer of layers) if (!layer.stored) layer.rate=layer.baseRate*multiplier(layer)
  }

  function compose(
    samplePose: (layer: Readonly<GaspBlendPlayer<Asset>>, into: Float32Array) => void,
    output: Float32Array,
  ) {
    if (output.length !== poseSize) throw new RangeError('Unexpected GASP pose size')
    const base = layers[layers.length-1]
    if (!base) return false
    if (base.stored) output.set(base.stored)
    else samplePose(base, output)

    for (let index = layers.length - 2; index >= 0; index--) {
      const layer = layers[index]
      if (layer.delay <= 0) {
        samplePose(layer, sample)
        const alpha = gaspBlendAlpha(layer.elapsed, layer.seconds, layer.delay, layer.curve)
        for (let i = 0; i < options.boneCount; i++) {
          const boneAlpha = layer.boneSeconds ?
            gaspBlendAlpha(layer.elapsed, layer.boneSeconds[i], layer.delay, layer.curve) : alpha
          mixGaspLocalJoint(output, sample, i * 7, boneAlpha)
        }
      }
      if (index >= options.maxActiveBlends) layers.pop()
      if (index === options.maxActiveBlends - 1 && options.storeOverflow && layers.length > options.maxActiveBlends) {
        const oldest = layers[options.maxActiveBlends]
        if (!oldest.stored && index < layers.length - 1) oldest.stored = output.slice()
      }
    }
    return true
  }

  return {reset, blendTo, advance, setRate, updateRates, compose,
    get layers(): ReadonlyArray<Readonly<GaspBlendPlayer<Asset>>> { return layers }}
}

export function mixGaspLocalJoint(output: Float32Array, pose: Float32Array, start: number, alpha: number) {
  const rotation = start + 3
  for (let i = start; i < rotation; i++) output[i] += (pose[i] - output[i]) * alpha
  const dot = output[rotation] * pose[rotation] + output[rotation + 1] * pose[rotation + 1] +
    output[rotation + 2] * pose[rotation + 2] + output[rotation + 3] * pose[rotation + 3]
  const incoming = dot < 0 ? -alpha : alpha
  const outgoing = 1 - alpha
  let lengthSquared = 0
  for (let i = rotation; i < rotation + 4; i++) {
    output[i] = output[i] * outgoing + pose[i] * incoming
    lengthSquared += output[i] * output[i]
  }
  const inverse = 1 / Math.sqrt(lengthSquared)
  for (let i = rotation; i < rotation + 4; i++) output[i] *= inverse
}
