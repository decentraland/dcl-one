export type GaspMoverAirSettings = {
  jumpSpeed: number
  gravity: number
  airAcceleration: number
  airInputSpeed: number
  terminalSpeed: number
  capsuleHalfHeight: number
  collisionPlaneOffset: number
  spawnHeight: number
  walkingHeight: number
}

export type GaspMoverAirInput = {
  moveX: number
  moveZ: number
}

export type GaspMoverAirState = {
  height: number
  supportHeight:number
  vy: number
  airborne: boolean
  jumped: boolean
  landed: boolean
  impactSpeed: number
  elapsed: number
}

type PlanarState = {
  x: number
  z: number
  vx: number
  vz: number
  yaw: number
  angularVelocity: number
}

// Flat-plane replay of the SandboxCharacter_Mover capsule, measured in metres.
export const gaspMoverFlatAir = {
  jumpSpeed: 5,
  gravity: 9.8,
  airAcceleration: 2.5,
  airInputSpeed: 1.5,
  terminalSpeed: 20,
  capsuleHalfHeight: .86,
  collisionPlaneOffset: .00125,
  spawnHeight: .9,
  walkingHeight: .88275
} satisfies GaspMoverAirSettings

const float = Math.fround

export function createGaspMoverAir(settings: Readonly<GaspMoverAirSettings> = gaspMoverFlatAir) {
  const state: GaspMoverAirState = {height: settings.spawnHeight,supportHeight:0,vy: 0, airborne: false,
    jumped: false, landed: false, impactSpeed: 0, elapsed: 0}
  const saved = {...state}
  let hasFloor=true,savedHasFloor=true

  function reset(floorHeight = 0) {
    hasFloor=true
    state.supportHeight = floorHeight
    state.height = state.supportHeight + settings.spawnHeight
    state.vy = state.impactSpeed = state.elapsed = 0
    state.airborne = state.jumped = state.landed = false
  }

  function clearEvents() {
    state.jumped = state.landed = false
    state.impactSpeed = 0
  }

  function onWalking(moved: boolean) {
    if (moved) state.height = state.supportHeight + settings.walkingHeight
  }

  function jump() {
    state.airborne = state.jumped = true
    state.vy = settings.jumpSpeed
    state.elapsed = 0
  }

  function leaveSupport(height:number,verticalVelocity:number) {
    hasFloor=false
    clearEvents()
    state.height=height
    state.vy=verticalVelocity
    state.airborne=true
    state.elapsed=0
  }

  function observeFloor(height:number) {
    hasFloor=true
    state.supportHeight=height-settings.walkingHeight
    if(!state.airborne)state.height=height
  }

  function applyVelocity(input: Readonly<GaspMoverAirInput>, planar: PlanarState, dt: number) {
    const magnitude = Math.hypot(input.moveX, input.moveZ)
    const limit = Math.max(Math.hypot(planar.vx, planar.vz), settings.airInputSpeed * magnitude)
    const vx = planar.vx + input.moveX * settings.airAcceleration * dt
    const vz = planar.vz + input.moveZ * settings.airAcceleration * dt
    const speed = Math.hypot(vx, vz)
    const cap = speed > limit ? limit / speed : 1
    planar.vx = vx * cap
    planar.vz = vz * cap
    planar.angularVelocity = 0
    state.vy = Math.max(-settings.terminalSpeed, state.vy - settings.gravity * dt)
  }

  /** The stock Mover predictor samples GenerateMove in the same mode without a floor sweep. */
  function predict(input: Readonly<GaspMoverAirInput>, planar: PlanarState, solverDt: number, sampleDt: number) {
    applyVelocity(input, planar, solverDt)
    planar.x += planar.vx * sampleDt
    planar.z += planar.vz * sampleDt
    state.height += state.vy * sampleDt
  }

  /** Advances the air slice and returns the simulation time refunded to walking. */
  function step(input: Readonly<GaspMoverAirInput>, planar: PlanarState, dt: number) {
    if (!state.airborne || !(dt > 0)) return 0
    applyVelocity(input, planar, dt)
    const deltaY = state.vy * dt
    const contactHeight = state.supportHeight + settings.capsuleHalfHeight + settings.collisionPlaneOffset
    state.landed = hasFloor && state.vy < 0 && state.height + deltaY <= contactHeight
    const sweepDistanceCm = Math.hypot(planar.vx, planar.vz, state.vy) * dt * 100
    const pullback = Math.max(.1 / sweepDistanceCm, Math.min(.1, 1 / sweepDistanceCm)) + .001
    const used = state.landed ? float(Math.max(0, (contactHeight - state.height) / deltaY - pullback) * dt) : dt
    planar.x += planar.vx * used
    planar.z += planar.vz * used
    state.height += state.vy * used
    state.elapsed = float(state.elapsed + used)
    if (!state.landed) return 0
    state.impactSpeed = -state.vy
    state.height = state.supportHeight + settings.walkingHeight
    state.vy = 0
    state.airborne = false
    const remaining = float(dt - used)
    return remaining >= .0001 ? remaining : 0
  }

  function save() { Object.assign(saved, state); savedHasFloor=hasFloor }
  function restore() { Object.assign(state, saved); hasFloor=savedHasFloor }

  function applyTraversalHeight(height:number,verticalVelocity:number,supportHeight?:number,falling=false) {
    clearEvents()
    state.height=height
    state.vy=verticalVelocity
    if(falling&&!state.airborne)state.elapsed=0
    state.airborne=falling
    if(supportHeight!==undefined){state.supportHeight=supportHeight;hasFloor=true}
  }

  return {state, reset, clearEvents, onWalking, jump, step, predict, save, restore, applyTraversalHeight,
    leaveSupport,observeFloor,get walkingHeight(){return settings.walkingHeight}}
}
