// The scene's animation, its sounds and its effects driven tick by tick as index.ts drives them, with the engine
// playing the clip the scene publishes: the steps the sounds hear and the footstep each hands the effects.
import { AnimationParameters, ModelState, PlayedClip } from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { GlideProp } from '../src/glide-prop'
import { LocomotionVfx, MovementEvents, soundsThenEffects } from '../src/locomotion-vfx'
import { AvatarSounds, Footstep } from '../src/sounds'
import { DT } from './player'

export const name = (src: string) => src.replace(/^.*\//, '')
export const STEP = /^avatar_footstep_(walk|light|run)\d\d\.wav$/

// The model standing on the ground, unless `o` says otherwise.
export const model = (o: Partial<ModelState> = {}): ModelState => ({
  gait: 'idle', horizontalSpeed: 0, verticalSpeed: 0, grounded: true, jumpCount: 0, isDoubleJump: false,
  jumpStartHeight: undefined, glideProp: GlideProp.CLOSED, stunned: false, ...o,
})

// `clock`: the scene's clock the sounds read on the tick, that of the report in `played`.
// `start`: the playback time the tick published for its clip, when it started the clip part way.
// `step`, `events`: the footstep and the events the tick hands the effects.
export type Heard = {
  time: number; clock: number; sounds: string[]; played: PlayedClip | undefined; state: string; start: number | undefined;
  step: Footstep | undefined; events: MovementEvents;
}

// The scene's animation, sounds and effects over ticks of 1/60 s, with the engine in the loop: each tick the
// parameters, the base layer, the sounds and the effects (`vfx`, none by default) update as index.ts updates them,
// reading the engine's report of the last frame, and the engine then plays the published clip for a frame.
export class Scene {
  readonly parameters = new AnimationParameters(() => 0)
  readonly animator = new Animator(CHARACTER_ANIMATOR)
  readonly sounds = new AvatarSounds()
  played: PlayedClip | undefined = undefined
  time = 0
  heard: Heard[] = []

  // the events the effects took on the last tick
  private events: MovementEvents = { jump: false, airJump: false, landing: false }
  private readonly effects: Pick<LocomotionVfx, 'update'>

  constructor(vfx: Pick<LocomotionVfx, 'update'> = { update() {} }) {
    this.effects = {
      update: (now, events, step, glide) => {
        this.events = events
        vfx.update(now, events, step, glide)
      },
    }
  }

  tick(m: ModelState, height = 0, dt = DT) {
    this.time += dt
    const tick = this.parameters.update(m, dt, this.played, dt)
    const pose = this.animator.update(tick.params, dt)
    const src = pose.scene === 'locomotion' ? tick.locomotion.src : pose.clip
    // the start the scene publishes for the clip, as index.ts does
    const start = src !== undefined && pose.entered && pose.seek !== undefined ? pose.seek * CHARACTER_ANIMATOR.clips[src].length
      : pose.scene === 'locomotion' ? tick.locomotion.playbackTime : undefined
    // the sounds' clock is that of the engine's report they read, as the scene's is: the time before this tick
    const sounds = soundsThenEffects(this.sounds, this.effects, {
      time: this.time - dt, pose, locomotion: tick.locomotion, start, played: this.played, gait: tick.gait,
      moveBlend: this.parameters.moveBlend, jumpingOrFalling: tick.jumpingOrFalling, newJump: tick.newJump, height,
    }, { gliding: m.glideProp === GlideProp.GLIDING, horizontalSpeed: m.horizontalSpeed })
    this.heard.push({
      time: this.time, clock: this.time - dt, sounds: sounds.map(name), played: this.played, state: pose.state, start,
      step: this.sounds.heardStep, events: this.events,
    })
    if (src === undefined) {
      this.played = undefined
      return
    }
    const clip = CHARACTER_ANIMATOR.clips[src]
    const speed = pose.scene === 'locomotion' ? tick.locomotion.speed : pose.speed
    const from = start ?? (this.played?.src === src ? this.played.playbackTime : 0)
    const t = from + dt * speed
    this.played = { src, speed, playbackTime: clip.loop ? t % clip.length : Math.min(t, clip.length), duration: clip.length }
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
