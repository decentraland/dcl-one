// S5-cpu run C: a portable with no movement code. The SDK still runs its tick (CRDT in/out, the runtime's ops) every
// frame, so C is the floor of any scene; the avatar does not move (no AvatarMovement). The engine has no switch to
// run without a movement scene: ?portables= empty falls back to basiccontroller.dcl.eth.
// run.mjs finds this scene's worker by the function name s5EmptyPortableMarker (V8 coverage), and reads its tick
// count from the worker global (a bare `self` resolves to the real worker global, see sandbox_worker.js jsProxy),
// because C is not the movement controller and so has no reply frames in the movement trace.
import { engine } from '@dcl/sdk/ecs'

declare const self: any
let ticks = 0

export function s5EmptyPortableMarker() {
  return 'S5-cpu empty portable'
}

export function main() {
  s5EmptyPortableMarker()
  engine.addSystem(() => {
    ticks++
    try { self.__s5Ticks = ticks } catch {}
  })
}
