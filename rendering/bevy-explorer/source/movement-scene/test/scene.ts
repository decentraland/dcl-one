// The scene's animation, its sounds and its effects driven tick by tick as index.ts drives them, with the engine
// playing the clip the scene publishes: the steps the sounds hear and the footstep each hands the effects.
import { AnimationParameters, ModelState, PlayedClip } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { LocomotionVfx, MovementEvents, soundsThenEffects, StepsAhead } from '../src/locomotion-vfx'
import { AvatarSounds, Footstep } from '../src/sounds'
import { DT, model } from './player'

export const name = (src: string) => src.replace(/^.*\//, '')
export const STEP = /^avatar_footstep_(walk|light|run)\d\d\.wav$/

// `clock`: the scene's clock the sounds read on the tick, the time before it: at a lag of 0 that of the report in
// `played`, at 1 a frame ahead of it, as in the engine.
// `clip`: the clip the tick published. `start`: the playback time it published for that clip, when it started the clip
// part way.
// `step`: the footstep the sounds heard on the tick. `dust`, `events`: the footsteps and the events the tick hands the
// effects.
export type Heard = {
  time: number; clock: number; sounds: string[]; played: PlayedClip | undefined; state: string; clip: string | undefined;
  start: number | undefined;
  step: Footstep | undefined; dust: Footstep[]; events: MovementEvents;
}

// The scene's animation, sounds and effects over ticks of 1/60 s, with the engine in the loop: each tick the
// parameters, the base layer, the sounds and the effects (`vfx`, none by default) update as index.ts updates them,
// reading the engine's report, and the engine then plays the published clip for a frame. `lag`: the ticks by which the
// engine's report reaches the scene late. At 0 a tick reads the report of the frame the last tick published for; at 1,
// the one before, so the tick after a switch of clip still reads the old clip, as the engine reports it. The scene's
// clock stays on the time before the tick at any lag, so at 1 it runs a frame ahead of the report, as in the engine: the
// previousStepTime the scene sums (index.ts) covers the frame before the tick, while the clip report it reads with it is
// the engine's playback before that frame.
export class Scene {
  readonly parameters = new AnimationParameters(() => 0)
  readonly animator = new Animator(CHARACTER_ANIMATOR)
  readonly sounds = new AvatarSounds()
  readonly dustSteps = new StepsAhead()
  // the report the next tick reads
  played: PlayedClip | undefined = undefined
  // the clip the engine plays, and its reports the scene has yet to read, oldest first
  private playing: PlayedClip | undefined = undefined
  private readonly reports: (PlayedClip | undefined)[]
  time = 0
  heard: Heard[] = []
  // whether the engine reports the avatar hidden on the ticks to come (AvatarMovementInfo.hidden)
  hidden = false

  // the events and the footsteps the effects took on the last tick
  private events: MovementEvents = { jump: false, airJump: false, landing: false }
  private dust: Footstep[] = []
  private readonly effects: Pick<LocomotionVfx, 'update'>

  constructor(vfx: Pick<LocomotionVfx, 'update'> = { update() {} }, lag = 0) {
    this.reports = Array.from({ length: lag }, () => undefined)
    this.effects = {
      update: (now, events, steps, hidden) => {
        this.events = events
        this.dust = [...steps]
        vfx.update(now, events, steps, hidden)
      },
    }
  }

  tick(m: ModelState, height = 0, dt = DT) {
    this.time += dt
    const tick = this.parameters.update(m, dt, this.played, dt)
    const pose = this.animator.update(tick.params, dt)
    // the clip a fall state plays, its loop or the slide
    const fall = pose.scene === 'fall' ? this.parameters.fallClip(pose.state, pose.entered, tick.params, this.played, dt) : undefined
    const src = pose.scene === 'locomotion' ? tick.locomotion.src : fall?.src ?? pose.clip
    // the start the scene publishes for the clip, as index.ts does
    const start = src !== undefined && pose.entered && pose.seek !== undefined ? pose.seek * CHARACTER_ANIMATOR.clips[src].length
      : pose.scene === 'locomotion' ? tick.locomotion.playbackTime : fall?.playbackTime
    // the sounds' clock is the scene's: the time before this tick, whatever the report's lag
    const sounds = soundsThenEffects(this.sounds, this.dustSteps, this.effects, {
      time: this.time - dt, pose, locomotion: tick.locomotion, fall, start, played: this.played, gait: tick.gait,
      moveBlend: this.parameters.moveBlend, jumpingOrFalling: tick.jumpingOrFalling, newJump: tick.newJump, height,
      glideProp: m.glideProp,
    }, this.hidden)
    this.heard.push({
      time: this.time, clock: this.time - dt, sounds: sounds.map(name), played: this.played, state: pose.state, clip: src,
      start,
      step: this.sounds.heardStep, dust: this.dust, events: this.events,
    })
    const speed = pose.scene === 'locomotion' ? tick.locomotion.speed : (fall?.speed ?? 1) * pose.speed
    this.playing = src === undefined ? undefined : this.play(src, speed, start, dt)
    this.reports.push(this.playing)
    this.played = this.reports.shift()
  }

  // The engine's frame of `dt` s on the published clip: from the start published for it, else on from where the
  // engine plays it, else from its first frame.
  private play(src: string, speed: number, start: number | undefined, dt: number): PlayedClip {
    const clip = CHARACTER_ANIMATOR.clips[src]
    const from = start ?? (this.playing?.src === src ? this.playing.playbackTime : 0)
    const t = from + dt * speed
    return { src, speed, playbackTime: clip.loop ? t % clip.length : Math.min(t, clip.length), duration: clip.length }
  }

  // The steps heard: the ticks with a footstep, with the playback time of the report they read.
  steps(): Heard[] {
    return this.heard.filter((h) => h.sounds.some((s) => STEP.test(s)))
  }
}

// `seconds` at a gait and ground speed, after a second to settle, in ticks of `dt()` s; the steps of that stretch.
export function hold(gait: ModelState['gait'], horizontalSpeed: number, seconds = 3, o: Partial<ModelState> = {}, dt = () => DT): Heard[] {
  const scene = new Scene()
  const run = (s: number, m: () => ModelState) => {
    for (let t = 0; t < s - 1e-9;) {
      const d = dt()
      scene.tick(m(), 0, d)
      t += d
    }
  }
  run(1, () => model({ gait, horizontalSpeed }))
  scene.heard = []
  run(seconds, () => model({ gait, horizontalSpeed, ...o }))
  return scene.steps()
}
