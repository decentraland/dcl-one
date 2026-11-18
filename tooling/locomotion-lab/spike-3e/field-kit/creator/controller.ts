// Creator-style movement cell: plain SDK7-flavoured TypeScript (walk/jog/run, jump, coyote, jetpack).
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import type { AnimationName, MovementInput, MovementIntent, WorldObservation } from '@dcl/sdk/movement'

type Gait = 'walk' | 'jog' | 'run'
type Mode = 'ground' | 'air' | 'jetpack'

export interface State {
  mode: Mode
  gait: Gait
  velocity: Vector3.MutableVector3
  yaw: number
  jumpHeld: boolean
  jetpackHeld: boolean
  fuel: number
  airTime: number
  time: number
  lastGroundedAt?: number
}

const SPEED: Record<Gait, number> = { walk: 1.5, jog: 4.5, run: 8 }

const TUNING = {
  accelGround: 22,
  accelAir: 5,
  stopDecel: 60,
  turnRate: 720,
  jumpSpeed: 6.2,
  gravity: -18,
  coyoteTime: 0.12,
  jetThrust: 26,
  jetMaxFuel: 3,
  jetBurn: 1,
  jetRefill: 0.5,
  maxRise: 8,
} as const

export function initialState(): State {
  return {
    mode: 'ground',
    gait: 'jog',
    velocity: Vector3.Zero(),
    yaw: 0,
    jumpHeld: false,
    jetpackHeld: false,
    fuel: TUNING.jetMaxFuel,
    airTime: 0,
    time: 0,
  }
}

function moveTowards(current: number, target: number, maxDelta: number): number {
  if (Math.abs(target - current) <= maxDelta) return target
  return current + Math.sign(target - current) * maxDelta
}

function moveTowardsAngle(current: number, target: number, maxDelta: number) {
  const delta = ((((target - current) % 360) + 540) % 360) - 180
  return Math.abs(delta) <= maxDelta ? target : current + Math.sign(delta) * maxDelta
}

const pickGait = (input: MovementInput): Gait => (input.sprint ? 'run' : input.walk ? 'walk' : 'jog')

function wishDirection(input: MovementInput) {
  const len = Math.hypot(input.move.x, input.move.y)
  if (len < 0.01) return { dir: Vector3.Zero(), amount: 0 }
  const camera = Quaternion.fromEulerDegrees(0, input.cameraYaw, 0)
  const local = Vector3.create(input.move.x / len, 0, input.move.y / len)
  return { dir: Vector3.rotate(local, camera), amount: Math.min(len, 1) }
}

export function step(
  input: MovementInput,
  world: WorldObservation,
  prev: State,
  dt: number,
): { intent: MovementIntent; next: State } {
  const next: State = { ...prev, velocity: Vector3.clone(prev.velocity), time: prev.time + dt }
  const { dir, amount } = wishDirection(input)
  next.gait = pickGait(input)

  // edge-triggered: a held button fires once, even across catch-up ticks
  const jumpPressed = input.jump && !prev.jumpHeld
  next.jumpHeld = input.jump
  const jetToggle = input.jetpack && !prev.jetpackHeld
  next.jetpackHeld = input.jetpack

  if (world.grounded) next.lastGroundedAt = next.time
  const coyote = next.lastGroundedAt !== undefined && next.time - next.lastGroundedAt <= TUNING.coyoteTime

  if (jetToggle) next.mode = prev.mode === 'jetpack' ? 'air' : 'jetpack'
  else if (next.mode !== 'jetpack') next.mode = world.grounded ? 'ground' : 'air'
  if (next.mode === 'jetpack' && next.fuel <= 0) next.mode = 'air'

  // horizontal, relative to a moving platform
  const target = Vector3.scale(dir, SPEED[next.gait] * amount)
  const accel = next.mode === 'ground' ? (amount > 0 ? TUNING.accelGround : TUNING.stopDecel) : TUNING.accelAir
  const platform = world.platformVelocity ?? Vector3.Zero()
  const rel = Vector3.subtract(next.velocity, platform)
  rel.x = moveTowards(rel.x, target.x, accel * dt)
  rel.z = moveTowards(rel.z, target.z, accel * dt)

  let vy = rel.y
  switch (next.mode) {
    case 'ground':
      vy = Math.max(vy, 0)
      next.airTime = 0
      next.fuel = Math.min(TUNING.jetMaxFuel, next.fuel + TUNING.jetRefill * dt)
      break
    case 'air':
      vy += TUNING.gravity * dt
      next.airTime += dt
      break
    case 'jetpack': {
      const burn = input.jump ? TUNING.jetBurn * dt : 0
      next.fuel = Math.max(0, next.fuel - burn)
      vy += ((input.jump ? TUNING.jetThrust : 0) + TUNING.gravity) * dt
      vy = Math.min(vy, TUNING.maxRise)
      next.airTime += dt
      break
    }
  }
  if (jumpPressed && (world.grounded || coyote) && next.mode !== 'jetpack') {
    vy = TUNING.jumpSpeed
    next.mode = 'air'
    next.lastGroundedAt = undefined
  }
  rel.y = vy

  // boost pads: callbacks that capture locals
  const boosts = world.zones.filter((z) => z.kind === 'boost' && Vector3.distance(z.center, world.position) < z.radius)
  boosts.forEach((z) => {
    rel.y += z.strength * dt
  })

  next.velocity = Vector3.add(rel, platform)

  if (amount > 0) {
    const targetYaw = (Math.atan2(dir.x, dir.z) * 180) / Math.PI
    next.yaw = moveTowardsAngle(prev.yaw, targetYaw, TUNING.turnRate * dt)
  }
  const [vx, vz] = [next.velocity.x, next.velocity.z]
  const speed = Math.sqrt(vx * vx + vz * vz)

  return {
    intent: { velocity: next.velocity, yaw: next.yaw, animation: animationFor(next, speed) },
    next,
  }
}

function animationFor(s: State, speed: number): AnimationName {
  if (s.mode === 'jetpack') return 'jetpack'
  if (s.mode === 'air') return s.airTime > 0.4 ? 'fall' : 'jump'
  return speed < 0.1 ? 'idle' : s.gait
}
