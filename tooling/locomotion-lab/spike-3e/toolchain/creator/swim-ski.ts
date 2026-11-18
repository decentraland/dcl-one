// Second creator-style cell with the patterns the first one lacks: ?. chains, find/some/map with captures,
// for-of, a class with methods, Record of objects, optional numbers in state, Math.max with 3 args, while.
import { Vector3 } from '@dcl/sdk/math'
import type { MovementInput, MovementIntent, WorldObservation, Zone } from '@dcl/sdk/movement'

type Surface = 'snow' | 'ice' | 'dirt'

interface SurfaceTuning {
  friction: number
  maxSpeed: number
}

const SURFACES: Record<Surface, SurfaceTuning> = {
  snow: { friction: 2.5, maxSpeed: 9 },
  ice: { friction: 0.4, maxSpeed: 14 },
  dirt: { friction: 6, maxSpeed: 6 },
}

class Spring {
  value = 0
  velocity = 0
  constructor(public stiffness: number, public damping: number) {}
  update(target: number, dt: number): number {
    const accel = (target - this.value) * this.stiffness - this.velocity * this.damping
    this.velocity += accel * dt
    this.value += this.velocity * dt
    return this.value
  }
}

export interface State {
  velocity: Vector3.MutableVector3
  yaw: number
  swimming: boolean
  surface: Surface
  skiStartedAt?: number
  time: number
  bob: Spring
  jumpHeld: boolean
}

export function initialState(): State {
  return { velocity: Vector3.Zero(), yaw: 0, swimming: false, surface: 'snow', time: 0, bob: new Spring(40, 6), jumpHeld: false }
}

const surfaceAt = (pos: Vector3): Surface => (pos.x > 12 ? 'ice' : pos.z > 20 ? 'dirt' : 'snow')

function insideZone(z: Zone, p: Vector3): boolean {
  return Vector3.distance(z.center, p) < z.radius
}

export function step(input: MovementInput, world: WorldObservation, prev: State, dt: number): { intent: MovementIntent; next: State } {
  const next: State = { ...prev, velocity: Vector3.clone(prev.velocity), time: prev.time + dt }
  const pos = world.position
  const water = world.zones.find((z) => z.kind === 'water' && insideZone(z, pos))
  next.swimming = water !== undefined
  const boosted = world.zones.some((z) => z.kind === 'boost' && insideZone(z, pos))
  const radii = world.zones.map((z) => z.radius * (boosted ? 2 : 1))
  let largest = 0
  for (const r of radii) largest = Math.max(largest, r)

  next.surface = surfaceAt(pos)
  const tuning = SURFACES[next.surface]
  const platformUp = world.platformVelocity?.y ?? 0

  const yawRad = (input.cameraYaw * Math.PI) / 180
  const wishX = Math.cos(yawRad) * input.move.x + Math.sin(yawRad) * input.move.y
  const wishZ = -Math.sin(yawRad) * input.move.x + Math.cos(yawRad) * input.move.y

  if (next.swimming) {
    const drag = 3 + (water?.strength ?? 0) * 0.1
    next.velocity.x += (wishX * 3 - next.velocity.x * drag) * dt
    next.velocity.z += (wishZ * 3 - next.velocity.z * drag) * dt
    next.velocity.y += ((input.jump ? 4 : -1) - next.velocity.y * drag) * dt
    next.skiStartedAt = undefined
  } else {
    if (next.skiStartedAt === undefined && world.grounded) next.skiStartedAt = next.time
    const skiing = next.skiStartedAt !== undefined ? next.time - next.skiStartedAt : 0
    const push = Math.min(1, skiing * 0.5) * 8
    next.velocity.x += (wishX * push - next.velocity.x * tuning.friction) * dt
    next.velocity.z += (wishZ * push - next.velocity.z * tuning.friction) * dt
    const speed = Math.hypot(next.velocity.x, next.velocity.z)
    const cap = Math.max(tuning.maxSpeed, largest, 1)
    if (speed > cap) {
      next.velocity.x *= cap / speed
      next.velocity.z *= cap / speed
    }
    if (world.grounded) {
      next.velocity.y = Math.max(next.velocity.y, platformUp)
      if (input.jump && !prev.jumpHeld) next.velocity.y = 5.5
    } else next.velocity.y -= 18 * dt
  }
  next.jumpHeld = input.jump

  // settle the yaw in fixed sub-steps
  let remaining = dt
  let yaw = prev.yaw
  const targetYaw = (Math.atan2(next.velocity.x, next.velocity.z) * 180) / Math.PI
  while (remaining > 0) {
    const h = Math.min(remaining, 0.005)
    const d = ((((targetYaw - yaw) % 360) + 540) % 360) - 180
    if (Math.hypot(next.velocity.x, next.velocity.z) > 0.2) yaw += d * Math.min(1, h * 12)
    remaining -= h
  }
  next.yaw = yaw
  const bob = next.bob.update(next.swimming ? 0.3 : 0, dt)

  return {
    intent: {
      velocity: Vector3.create(next.velocity.x, next.velocity.y + bob * 0.01, next.velocity.z),
      yaw: next.yaw,
      animation: next.swimming ? 'walk' : world.grounded ? (Math.hypot(next.velocity.x, next.velocity.z) > 5 ? 'run' : 'jog') : 'fall',
    },
    next,
  }
}
