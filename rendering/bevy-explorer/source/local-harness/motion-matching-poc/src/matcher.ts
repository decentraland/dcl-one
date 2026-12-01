import { project, type GroundMotion, type MoveIntent } from './dynamics.ts'
import data from './motion-data.ts'

export type Mode = 'matching' | 'simple'
export type Gait = 'walk' | 'run'
type Kind = 'idle' | 'start' | 'run' | 'pivot' | 'turn' | 'stop'
interface Clip {
  name: string
  kind: Kind
  gait: Gait
  loop: boolean
  offset: number
  frames: number
  duration: number
  entry: number
  lastEntry: number
  speed: number
  turn: number
}

export const clips = data.clips as Clip[]
export const clipPath = (clip: Clip): string => `assets/animations/${clip.name}.glb`
const rows = new Float32Array(data.features)
const DIMS = 27
const RATE = 30
const TRAJECTORY_START = 15
const WEIGHT = [
  5, 7, 5, 5, 7, 5, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.7, 0.15, 0.7,
  2.5, 2.5, 1.1, 1.1, 2, 2, 1.2, 1.2, 1.2, 1.2, 1.3, 1.3,
]

export interface ClipFeedback { src: string; playbackTime: number }
export interface Selection { clip: Clip; seek?: number; speed: number; fade: number }
type SearchCause = 'initial' | 'turn' | 'transition' | 'intent' | 'interval'
export interface MotionSearch {
  cause: SearchCause
  kind: Kind
  gait: Gait
  turn: number
  previousClip: string
  clip: string
  time: number
  candidates: number
  poseCost: number | null
  trajectoryCost: number | null
}

function eligible(clip: Clip, kind: Kind, gait: Gait, turn: number): boolean {
  return clip.kind === kind && (kind === 'idle' || clip.gait === gait)
    && ((kind !== 'pivot' && kind !== 'turn') || clip.turn === turn)
}

function cost(target: Float32Array, offset: number, start = 0, end = DIMS): number {
  let total = 0
  for (let i = start; i < end; i++) {
    const difference = target[i] - rows[offset + i]
    total += difference * difference * WEIGHT[i]
  }
  return total
}

export class GroundAnimator {
  private clip = clips[0]
  private time = 0
  private lastSpeed = 1
  private wait = 0
  private pending = true
  private readonly query = new Float32Array(DIMS)
  onSearch?: (search: MotionSearch) => void

  reset(): void {
    this.clip = clips[0]
    this.time = 0
    this.lastSpeed = 1
    this.wait = 0
    this.pending = true
  }

  step(
    mode: Mode, motion: GroundMotion, intent: MoveIntent, dt: number,
    feedback: ClipFeedback | undefined, changedIntent: boolean, turn: number, desiredGait: Gait = 'run',
  ): Selection {
    const previous = this.clip
    this.time = feedback?.src === clipPath(previous) ? feedback.playbackTime : this.time + dt * this.lastSpeed
    this.time = previous.loop ? this.time % previous.duration : Math.min(this.time, previous.duration)
    this.wait -= dt
    const actualSpeed = Math.hypot(motion.vx, motion.vz)
    const desiredSpeed = Math.hypot(intent.vx, intent.vz)
    const wantsMove = desiredSpeed > 0.05
    const gait = wantsMove ? desiredGait : previous.gait
    const dot = (motion.vx * intent.vx + motion.vz * intent.vz) / Math.max(0.01, actualSpeed * desiredSpeed)
    const newTurn = wantsMove && changedIntent && actualSpeed > (gait === 'walk' ? 0.62 : 1.2) && dot < 0.34
    const done = this.time >= previous.duration - 0.12
    let kind: Kind = previous.kind
    if (newTurn) kind = dot < -0.68 ? 'pivot' : 'turn'
    else if (!wantsMove && kind !== 'idle' && kind !== 'stop') kind = actualSpeed > 0.50 ? 'stop' : 'idle'
    else if (wantsMove && (kind === 'idle' || kind === 'stop')) kind = actualSpeed < (gait === 'walk' ? 0.5 : 1.1) ? 'start' : 'run'
    else if (done && (kind === 'pivot' || kind === 'turn' || kind === 'start')) kind = wantsMove ? 'run' : 'idle'
    else if (done && kind === 'stop') kind = 'idle'

    let seek: number | undefined
    let cause: SearchCause | undefined
    if (this.pending) cause = 'initial'
    else if (newTurn) cause = 'turn'
    else if (kind !== previous.kind || (kind === 'run' && previous.gait !== gait)) cause = 'transition'
    else if (kind === 'run' && mode === 'matching') {
      if (changedIntent) cause = 'intent'
      else if (this.wait <= 0) cause = 'interval'
    }
    if (cause) {
      this.wait = 0.12
      const selected = mode === 'matching'
        ? this.match(kind, gait, motion, intent, turn, cause)
        : this.simple(kind, gait, turn)
      if (selected.clip !== previous || this.pending) {
        this.clip = selected.clip
        this.time = selected.time
        seek = selected.time
      }
      this.pending = false
    }

    const active = this.clip
    this.lastSpeed = active.kind === 'run' ? Math.max(0.55, Math.min(1.35, actualSpeed / active.speed))
      : active.kind === 'stop' ? 1.5
      : active.kind === 'pivot' ? (active.gait === 'walk' ? 1.65 : 1.2)
      : active.kind === 'turn' ? (active.gait === 'walk' ? 1.5 : 1.15) : 1
    return { clip: active, seek, speed: this.lastSpeed, fade: active.kind === 'pivot' || active.kind === 'turn' ? 0.10 : 0.14 }
  }

  private simple(kind: Kind, gait: Gait, turn: number): { clip: Clip; time: number } {
    const clip = clips.find(candidate => eligible(candidate, kind, gait, turn)) ?? clips[0]
    return { clip, time: 0 }
  }

  private match(kind: Kind, gait: Gait, motion: GroundMotion, intent: MoveIntent, turn: number,
                cause: SearchCause): { clip: Clip; time: number } {
    const current = Math.min(this.clip.frames - 1, Math.round(this.time * RATE))
    const offset = (this.clip.offset + current) * DIMS
    for (let i = 0; i < 12; i++) this.query[i] = rows[offset + i]
    const cos = Math.cos(motion.yaw)
    const sin = Math.sin(motion.yaw)
    this.query[12] = cos * motion.vx - sin * motion.vz
    this.query[13] = 0
    this.query[14] = sin * motion.vx + cos * motion.vz
    project(motion, intent, this.query, TRAJECTORY_START)

    let best = this.simple(kind, gait, turn)
    let score = Infinity
    let bestOffset = -1
    let candidates = 0
    if (eligible(this.clip, kind, gait, turn)) {
      best = { clip: this.clip, time: this.time }
      score = cost(this.query, offset) * 0.88
      bestOffset = offset
      candidates++
    }
    for (const clip of clips) {
      if (clip === this.clip || !eligible(clip, kind, gait, turn)) continue
      candidates += clip.lastEntry - clip.entry + 1
      for (let frame = clip.entry; frame <= clip.lastEntry; frame++) {
        const candidateOffset = (clip.offset + frame) * DIMS
        const value = cost(this.query, candidateOffset)
        if (value >= score) continue
        score = value
        bestOffset = candidateOffset
        best = { clip, time: frame / RATE }
      }
    }
    this.onSearch?.({
      cause, kind, gait, turn, previousClip: this.clip.name, clip: best.clip.name, time: best.time, candidates,
      poseCost: bestOffset < 0 ? null : cost(this.query, bestOffset, 0, TRAJECTORY_START),
      trajectoryCost: bestOffset < 0 ? null : cost(this.query, bestOffset, TRAJECTORY_START),
    })
    return best
  }
}
