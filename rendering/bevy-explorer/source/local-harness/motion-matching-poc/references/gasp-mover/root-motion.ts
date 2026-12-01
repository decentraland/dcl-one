import type {GaspBlendCurve} from './blend.ts'
import {gaspBlendAlpha} from './blend.ts'
import type {GaspClipManifest, GaspSequence} from './clip-library.ts'
import {sampleGaspRichCurve, type GaspRichCurveKey} from './curves.ts'
import {createGaspOffsetRoot, createGaspSteering, type GaspSteeringInput} from './offset-root.ts'

export interface GaspRootMotionTiming {
  rootTrack?: {first: number, count: number, rate: number}
  curves?: Readonly<Record<string, readonly GaspRichCurveKey[]>>
  loop?: boolean
}

type Clip = {sequence: GaspSequence, timing: GaspRootMotionTiming, alias: boolean}
export type GaspRootMotionAttribute = {x: number, y: number, z: number, yaw: number, hasMotion: boolean}
type Motion = GaspRootMotionAttribute
type RootSample = {x: number, y: number, z: number, yaw: number}
const float = Math.fround
const radians = Math.PI / 180
const wrap = (yaw: number) => Math.atan2(Math.sin(yaw), Math.cos(yaw))
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

function emptyMotion(): Motion {
  return {x: 0, y: 0, z: 0, yaw: 0, hasMotion: false}
}

/** Range extraction on the stock mannequin's planar root tracks, using UE local axes and centimetres. */
export function createGaspRootMotionTracks(
  manifest: Readonly<GaspClipManifest>,
  timings: Readonly<Record<string, GaspRootMotionTiming>>,
  bytes: Uint8Array,
) {
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice()
  if (aligned.byteLength % 28 !== 0) throw new RangeError('Truncated GASP root tracks')
  const tracks = new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4)
  const clips = new Map<string, Clip>()
  for (const sequence of manifest.clips) {
    const timing = timings[sequence.path]
    const range = timing?.rootTrack
    if (!range) continue
    if (!Number.isInteger(range.first) || !Number.isInteger(range.count) ||
        range.first < 0 || range.count <= 0 || range.rate <= 0 ||
        (range.first + range.count) * 7 > tracks.length) throw new RangeError('Invalid GASP root-track range')
    const curves = timing.curves && Object.fromEntries(Object.entries(timing.curves).map(([name, keys]) => [name.toLowerCase(), keys]))
    clips.set(sequence.path, {sequence, timing: {...timing, curves}, alias: false})
  }
  for (const blend of manifest.blendSpaces) {
    const center = blend.samples.find(sample => sample.position.every(value => value === 0))
    const clip = center && clips.get(center.path)
    if (clip && center && center.rate === 1 && !center.mirror && center.singleFrame === null) {
      clips.set(blend.path, {sequence: clip.sequence, timing: clip.timing, alias: true})
    }
  }
  const left: RootSample = {x: 0, y: 0, z: 0, yaw: 0}
  const right: RootSample = {...left}

  function sample(time: number, clip: Clip, out: RootSample) {
    const track = clip.timing.rootTrack!
    const duration = clip.sequence.duration
    const phase = clamp(time, 0, duration)
    const from = Math.min(track.count - 1, Math.floor(phase * track.rate))
    const to = Math.min(track.count - 1, from + 1)
    const i = 7 * (track.first + from), j = 7 * (track.first + to)
    const begin = from / track.rate, end = Math.min(duration, to / track.rate)
    const blend = end > begin ? (phase - begin) / (end - begin) : 0
    out.x = tracks[i] + (tracks[j] - tracks[i]) * blend
    out.y = tracks[i + 1] + (tracks[j + 1] - tracks[i + 1]) * blend
    out.z = tracks[i + 2] + (tracks[j + 2] - tracks[i + 2]) * blend
    const dot = tracks[i + 5] * tracks[j + 5] + tracks[i + 6] * tracks[j + 6]
    const signedBlend = dot < 0 ? -blend : blend
    const qz = (1 - blend) * tracks[i + 5] + signedBlend * tracks[j + 5]
    const qw = (1 - blend) * tracks[i + 6] + signedBlend * tracks[j + 6]
    out.yaw = wrap(2 * Math.atan2(qz, qw))
  }

  function extract(asset: string, start: number, duration: number, loop: boolean, out: Motion, forSteering = false) {
    const clip = clips.get(asset)
    if (!clip) throw new RangeError('Missing GASP root track for ' + asset)
    const length = clip.sequence.duration
    out.x = out.y = out.z = out.yaw = 0
    out.hasMotion = clip.sequence.rootMotion
    if (!out.hasMotion || length <= 0 || duration === 0) return out
    let remaining = float(duration)
    let from = float(clamp(start, 0, length))
    if (forSteering) loop = clip.timing.loop ?? loop
    const backward = remaining < 0
    const maxRanges = 2 + Math.ceil(Math.abs(remaining) / length)
    for (let range = 0; range < maxRanges && Math.abs(remaining) > 1e-8; range++) {
      const position = from + remaining
      const to = float(clamp(position, 0, length))
      sample(from, clip, left)
      sample(to, clip, right)
      const orientation = out.yaw - left.yaw
      const sine = Math.sin(orientation), cosine = Math.cos(orientation)
      const dx = right.x - left.x, dy = right.y - left.y
      out.x += cosine * dx - sine * dy
      out.y += sine * dx + cosine * dy
      out.z += right.z - left.z
      out.yaw = wrap(out.yaw + right.yaw - left.yaw)
      if (!loop || (position >= 0 && position <= length)) break
      remaining = float(remaining - (to - from))
      from = backward ? length : 0
    }
    return out
  }

  function curve(asset: string, name: string, phase: number) {
    return sampleGaspRichCurve(clips.get(asset)?.timing.curves?.[name.toLowerCase()], phase)
  }

  return {extract, curve, isSequence: (asset: string) => clips.get(asset)?.alias === false}
}

export interface GaspRootMotionLayer {
  asset: string
  phase: number
  clipSeconds: number
  rate: number
  mirror: boolean
  loop: boolean
  elapsed: number
  delay: number
  seconds: number
  curve: GaspBlendCurve
  boneSeconds?: Readonly<Float32Array>
  stored?: Float32Array
}

interface Settings {
  componentX: number
  componentY: number
  componentYaw: number
  dt: number
  moving: boolean
  facingAt: (seconds: number) => number
  maxTranslationError?: number
}

function mixMotion(base: Motion, layer: Readonly<Motion>, alpha: number) {
  if (!base.hasMotion && !layer.hasMotion) return
  const layerX = layer.hasMotion ? layer.x : 0
  const layerY = layer.hasMotion ? layer.y : 0
  const layerZ = layer.hasMotion ? layer.z : 0
  base.x += (layerX - base.x) * alpha
  base.y += (layerY - base.y) * alpha
  base.z += (layerZ - base.z) * alpha
  const from = base.yaw / 2, to = layer.hasMotion ? layer.yaw / 2 : 0
  const signedAlpha = Math.cos(from - to) < 0 ? -alpha : alpha
  base.yaw = wrap(2 * Math.atan2(
    Math.sin(from) * (1 - alpha) + Math.sin(to) * signedAlpha,
    Math.cos(from) * (1 - alpha) + Math.cos(to) * signedAlpha))
  base.hasMotion = true
}

/** Tracks independent per-player steering history and blends the native root-motion attribute. */
export function createGaspPlanarRootMotionStack(tracks: ReturnType<typeof createGaspRootMotionTracks>) {
  const offset = createGaspOffsetRoot()
  const accumulated = emptyMotion(), ahead = emptyMotion()
  const steering: GaspSteeringInput = {deltaYaw: 0, deltaTravel: 0, lookaheadYaw: 0, visualRootYaw: 0, targetYaw: 0, dt: 0,
    alpha: 0, rootMotionThreshold: radians, minSteeringSpeed: 1, minAdditiveSpeed: -1,
    minScaleRatio: .5, maxScaleRatio: 1.5, proceduralHalfLife: .2}
  type SampleState = {phase: number, motion: Motion, move: ReturnType<typeof createGaspSteering>, idle: ReturnType<typeof createGaspSteering>}
  let samples = new WeakMap<GaspRootMotionLayer, SampleState>()

  function reset(x: number, y: number, yaw: number) {
    samples = new WeakMap()
    return offset.reset(x, y, yaw)
  }

  /** Remember the update-phase before the blend stack advances selected clips. */
  function begin(layers: ReadonlyArray<Readonly<GaspRootMotionLayer>>) {
    for (const layer of layers) {
      let sample = samples.get(layer)
      if (!sample) {
        sample = {phase: layer.phase, motion: emptyMotion(), move: createGaspSteering(), idle: createGaspSteering()}
        samples.set(layer, sample)
      }
      sample.phase = layer.phase
    }
  }

  function step(layers: ReadonlyArray<Readonly<GaspRootMotionLayer>>, settings: Readonly<Settings>,
    processSample?: (layer: Readonly<GaspRootMotionLayer>, motion: GaspRootMotionAttribute, phaseBefore: number) => void,
  ) {
    accumulated.hasMotion = false
    accumulated.x = accumulated.y = accumulated.z = accumulated.yaw = 0
    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index]
      if (layer.delay > 0) continue
      if (layer.mirror) throw new RangeError('Mirrored GASP root motion is outside the stock flat path')
      const state = samples.get(layer)
      if (!state) throw new Error('Call GASP root begin before advancing Blend Stack')
      const alpha = index === layers.length - 1 ? 1 : gaspBlendAlpha(layer.elapsed, layer.boneSeconds?.[0] ?? layer.seconds, layer.delay, layer.curve)
      if (!layer.stored) {
        let travel = layer.phase - state.phase
        if (layer.loop && travel < 0) travel += layer.clipSeconds
        tracks.extract(layer.asset, state.phase, travel, layer.loop, state.motion)
        if (state.motion.hasMotion) {
          const sequence = tracks.isSequence(layer.asset)
          const targetCurve = sequence ? clamp(tracks.curve(layer.asset, 'SteeringTargetTime', state.phase), 0, 1) : 0
          if (sequence) tracks.extract(layer.asset, state.phase, 10, layer.loop, ahead, true)
          steering.visualRootYaw = offset.root.yaw
          steering.targetYaw = settings.facingAt(.1 + 1.4 * targetCurve)
          steering.lookaheadYaw = sequence ? ahead.yaw : 0
          steering.deltaYaw = state.motion.yaw
          steering.deltaTravel = Math.hypot(state.motion.x, state.motion.y, state.motion.z)
          steering.dt = settings.dt
          steering.alpha = Number(settings.moving && (index === 0 || layers[0].loop))
          steering.proceduralHalfLife = .1 + .2 * targetCurve
          steering.minSteeringSpeed = 10
          steering.rootMotionThreshold = sequence ? -radians : Infinity
          state.motion.yaw = state.move.step(steering)
          steering.deltaYaw = state.motion.yaw
          steering.alpha = sequence ? tracks.curve(layer.asset, 'Enable_TurnInPlaceSteering', state.phase) : 0
          steering.proceduralHalfLife = .2
          steering.minSteeringSpeed = -1
          steering.rootMotionThreshold = radians
          state.motion.yaw = state.idle.step(steering)
        }
        processSample?.(layer, state.motion, state.phase)
      }
      mixMotion(accumulated, state.motion, alpha)
    }
    return offset.step({componentX: settings.componentX, componentY: settings.componentY, componentYaw: settings.componentYaw,
      deltaX: accumulated.x, deltaY: accumulated.y, deltaYaw: accumulated.yaw, dt: settings.dt,
      translationMode: settings.moving ? 'interpolate' : 'release', rotationMode: 'accumulate',
      translationHalfLife: settings.moving ? .1 : .3, rotationHalfLife: .2,
      maxTranslationError: settings.maxTranslationError ?? 0, maxRotationError: -1})
  }

  return {reset, begin, step, root: offset.root, motion: accumulated}
}
