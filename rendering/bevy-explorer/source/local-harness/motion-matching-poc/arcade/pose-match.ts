import data, { features } from './turn-data.ts'

interface PoseRows { first: number; count: number; duration: number; loop: boolean }
const poses: Readonly<Record<string, PoseRows | undefined>> = data.poses
const rowWidth = 10
const weights = [.7, 1.8, 1, .65, .65, .7, 1.8, 1, .65, .65]

export interface Sample { src: string; time: number }

function distance(first: number, second: number): number {
  let result = 0
  for (let i = 0; i < rowWidth; i++) {
    const difference = features[first * rowWidth + i] - features[second * rowWidth + i]
    result += weights[i] * difference * difference
  }
  return result
}

function row(sample: Sample): number | undefined {
  const clip = poses[sample.src]
  if (!clip) return undefined
  const phase = Math.max(0, sample.time) / clip.duration
  const index = clip.loop ? Math.round(phase * clip.count) % clip.count : Math.min(clip.count - 1, Math.round(phase * (clip.count - 1)))
  return clip.first + index
}

export function transitionCost(sample: Sample, target: string): number {
  const from = row(sample)
  const to = poses[target]
  return from === undefined || to === undefined ? 0 : distance(from, to.first)
}

export function matchLoop(sample: Sample, target: string): number {
  const from = row(sample)
  const to = poses[target]
  if (from === undefined || !to?.loop) return 0
  let best = Infinity
  let frame = 0
  for (let i = 0; i < to.count; i++) {
    const cost = distance(from, to.first + i)
    if (cost >= best) continue
    best = cost
    frame = i
  }
  return frame * to.duration / to.count
}
