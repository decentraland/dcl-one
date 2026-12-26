// A stand-in for the engine's half of a lump's flight: it plays each lump's tween, reports its state and draws it.
// `engine.update` runs the scene's half, which includes the SDK's tween system.
import { engine, Entity, PBTween, Tween, TweenSequence, TweenState, TweenStateStatus } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'

export type Drawn = { position: Vector3; scale: number }

export class LumpEngine {
  // each lump's tween, as written and as text, and the share of it played
  private readonly playing = new Map<Entity, { tween: PBTween; written: string; done: number }>()

  constructor(private readonly lumps: readonly Entity[]) {}

  // A scene tick that does `act` before the engine plays a frame of the last tick's tweens, so the next tick reads the
  // same reports.
  async lateTick(dt: number, act: () => void = () => {}) {
    act()
    await engine.update(dt)
  }

  // A frame of `dt` s: the scene's tick does `act` on the reports of the frames before, and then the engine plays the
  // frame. A tween written on the tick stands at its start.
  async frame(dt: number, act: () => void = () => {}) {
    await this.lateTick(dt, act)
    for (const entity of this.lumps) {
      const tween = Tween.getOrNull(entity)
      if (tween === null) {
        // the engine drops a removed tween's state and leaves the lump as it stands
        TweenState.deleteFrom(entity)
        continue
      }
      const written = JSON.stringify(tween)
      const last = this.playing.get(entity)
      const paused = tween.playing === false
      const done = last?.written !== written || paused ? 0 : Math.min(last.done + (dt * 1000) / tween.duration, 1)
      this.playing.set(entity, { tween, written, done })
      const state = paused ? TweenStateStatus.TS_PAUSED : done === 1 ? TweenStateStatus.TS_COMPLETED : TweenStateStatus.TS_ACTIVE
      TweenState.createOrReplace(entity, { state, currentTime: done })
    }
  }

  // Whether the lump has played its last phase to its end, or the scene has taken its tween back after that.
  landed(lump: Entity): boolean {
    const tween = Tween.getOrNull(lump)
    if (tween === null) return this.playing.has(lump)
    if (tween.playing === false) return true
    const played = this.playing.get(lump)
    return TweenSequence.get(lump).sequence.every((next) => next.playing === false)
      && played?.written === JSON.stringify(tween) && played.done === 1
  }

  drawn(lump: Entity): Drawn {
    const { tween, done } = this.playing.get(lump)!
    const m = tween.mode!.$case === 'moveRotateScale' ? tween.mode!.moveRotateScale : undefined
    return {
      position: Vector3.lerp(m!.positionStart!, m!.positionEnd!, done),
      scale: m!.scaleStart!.x + (m!.scaleEnd!.x - m!.scaleStart!.x) * done,
    }
  }
}
