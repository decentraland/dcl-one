// The vertical model (src/vertical.ts) driven tick by tick as the scene drives it: frames of 1/60 s, the default
// locomotion settings, a jump key press due on the step after it, and the ground found or not as the test says.
import { Vector3 } from '@dcl/sdk/math'
import { ModelState } from '../src/animation-parameters'
import { beginTick } from '../src/clock'
import { initParameters } from '../src/parameters'
import { nextSlope, noSlope, Slope } from '../src/slope'
import { GlideProp, initialVState, vadvance, VState } from '../src/vertical'

export const DT = 1 / 60
const NEVER = initialVState().airLaunchT

// The slope after a tick on a face of `angle` (src/slope.ts, nextSlope), its unit normal that of the face of that angle
// that faces +x unless given, the frame having asked the avatar along the face at `asked` (m/s; by default a slide
// under way).
export function nextSlopeFacingX(s: Slope, angle: number, speed: number, normal?: Vector3, asked = Infinity) {
  const a = angle * Math.PI / 180
  nextSlope(s, angle, speed, normal ?? Vector3.create(Math.sin(a), Math.cos(a), 0), asked)
}

// The slope as the scene finds it after ticks on a face of `angle` degrees that faces +x: sliding, or stuck.
export function on(angle: number, stuck = false): Slope {
  const s = noSlope()
  nextSlopeFacingX(s, angle, 5)
  nextSlopeFacingX(s, angle, stuck ? 0 : 5)
  return s
}

export class Player {
  readonly s: VState = initialVState()
  private held = false
  // the rising jump's launch height, kept as the scene keeps it (src/vertical.ts)
  private jumpStartHeight: number | undefined = undefined

  constructor() {
    initParameters(undefined, undefined)
    beginTick(DT, DT)
  }

  // One tick that covers `frames` frames, each a step of the model, on `slope` (none unless given). The launch flags
  // tell of this tick's launches.
  tick(onGround: boolean, frames = 1, slope: Slope = noSlope()) {
    this.s.launched = false
    this.s.airLaunched = false
    vadvance(this.s, this.held, false, onGround, false, frames * DT, slope)
    if (this.s.launched || this.s.airLaunched) this.jumpStartHeight = this.s.y
    if (this.s.vy <= 0 || this.s.prop === GlideProp.GLIDING) this.jumpStartHeight = undefined
  }

  ticks(n: number, onGround: boolean, slope?: Slope) {
    for (let i = 0; i < n; i++) this.tick(onGround, 1, slope)
  }

  press() {
    this.s.triggerT = this.s.t
    this.held = true
  }

  release() {
    this.held = false
  }

  // The model's state after the last tick as the scene hands it to the animation parameters (src/index.ts), standing
  // still unless `o` says otherwise.
  model(onGround: boolean, o: Partial<ModelState> = {}): ModelState {
    return {
      gait: 'idle',
      horizontalSpeed: 0,
      verticalSpeed: this.s.vy + this.s.ve,
      grounded: onGround,
      jumpCount: this.s.jumpCount,
      isDoubleJump: this.s.airLaunchT !== NEVER && this.s.glideOpenT < this.s.airPressT,
      jumpStartHeight: this.jumpStartHeight,
      glideProp: this.s.prop,
      stunned: this.s.t0 < this.s.stunEndT - 1e-6,
      slope: noSlope(),
      ...o,
    }
  }
}
