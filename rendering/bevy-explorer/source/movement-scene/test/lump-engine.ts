// The engine's half of a lump's flight, frame by frame: it plays each lump's tween, reports its state and draws the
// lump where the tween has it. The scene's half is its own code and the SDK's systems, the tween system that starts the
// phases of a sequence among them, which `engine.update` runs.
import { engine, Entity, PBTween, Tween, TweenSequence, TweenState, TweenStateStatus } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'

export type Drawn = { position: Vector3; scale: number }

export class LumpEngine {
  // each lump's tween, as written and as text, and the share of it played
  private readonly playing = new Map<Entity, { tween: PBTween; written: string; done: number }>()

  constructor(private readonly lumps: readonly Entity[]) {}

  // A frame of `dt` s, on which the scene runs a tick that does `act`: the tick reads what the frames before reported,
  // and the engine applies its writes and then plays the frame. A tween written on the tick stands at its start.
  async frame(dt: number, act: () => void = () => {}) {
    act()
    await engine.update(dt)
    for (const entity of this.lumps) {
      const tween = Tween.getOrNull(entity)
      if (tween === null) continue
      const written = JSON.stringify(tween)
      const last = this.playing.get(entity)
      const done = last?.written !== written ? 0 : Math.min(last.done + (dt * 1000) / tween.duration, 1)
      this.playing.set(entity, { tween, written, done })
      const state = done === 1 ? TweenStateStatus.TS_COMPLETED : TweenStateStatus.TS_ACTIVE
      TweenState.createOrReplace(entity, { state, currentTime: done })
    }
  }

  // Whether a lump has flown its last phase to its end.
  landed(lump: Entity): boolean {
    return TweenSequence.get(lump).sequence.length === 0 && this.playing.get(lump)?.done === 1
  }

  // Where the last frame drew a lump.
  drawn(lump: Entity): Drawn {
    const { tween, done } = this.playing.get(lump)!
    const m = tween.mode!.$case === 'moveRotateScale' ? tween.mode!.moveRotateScale : undefined
    return {
      position: Vector3.lerp(m!.positionStart!, m!.positionEnd!, done),
      scale: m!.scaleStart!.x + (m!.scaleEnd!.x - m!.scaleStart!.x) * done,
    }
  }
}
