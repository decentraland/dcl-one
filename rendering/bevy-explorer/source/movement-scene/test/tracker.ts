// The scene's clip tracker (src/sounds.ts, ClipTracker) driven report by report.
import { PlayedClip } from '../src/animation-parameters'
import { GlideProp } from '../src/glide-prop'
import { ClipTracker, SoundTick, STEP_MARKS } from '../src/sounds'

// A tick at `time` s on which the Movement state plays `src`, published from `start` when given, over the engine's
// report `played`.
export function movementTick(time: number, src: string, played: PlayedClip | undefined, start?: number): SoundTick {
  return {
    time, pose: { state: 'Movement', scene: 'locomotion', speed: 1, loop: true, blend: 0, entered: false },
    locomotion: { src, speed: 1, transitionSeconds: 0 }, fall: undefined, start, played, gait: 'walk', moveBlend: 2,
    jumpingOrFalling: false, newJump: false, height: 0, glideProp: GlideProp.CLOSED,
  }
}

// The latest of `marks` (s into a clip of `duration` s) the sounds' tracker takes on a report at `cur` after one at
// `prev`: its index and the playback time (s) since it, or undefined when it takes none.
export function latestMarkCrossed(
  prev: number, cur: number, duration: number, marks: number[],
): { mark: number; since: number } | undefined {
  const src = 'a clip of the test'
  STEP_MARKS[src] = marks
  try {
    const tracker = new ClipTracker()
    tracker.crossed(movementTick(0, src, undefined, prev))
    const latest = tracker.crossed(movementTick(1, src, { src, speed: 1, playbackTime: cur, duration })).pop()
    return latest && { mark: latest.mark, since: latest.since }
  } finally {
    delete STEP_MARKS[src]
  }
}
