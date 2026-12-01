import {createGaspMoverAir, type GaspMoverAirSettings} from './air.ts'
import {gaspMovementDirection, gaspMovementOffset, type GaspMovementDirection} from './ground-facing.ts'

export interface GaspMoverGroundSettings {
  acceleration: number
  deceleration: number
  directionalAcceleration: number
  turningStrength: number
  accelerationSmoothing: number
  decelerationSmoothing: number
  accelerationCompensation: number
  decelerationCompensation: number
  velocityDeadzone: number
  accelerationDeadzone: number
  outsideInfluenceSmoothing: number
  facingSmoothing: number
  doubleFacingSpring: boolean
  facingDeadzone: number
  angularVelocityDeadzone: number
}

export interface GaspMoverGroundInput {
  moveX: number
  moveZ: number
  facingX: number
  facingZ: number
  speedMps: number
  dt: number
  integrationDt?: number
  acceleration?: number
  deceleration?: number
  turningStrength?: number
  facingSmoothing?: number
  minAngularVelocity?: number
  maxAngularVelocity?: number
}

export interface GaspMoverControl {
  right: number
  forward: number
  cameraYaw: number // radians
  walk: boolean
  sprint: boolean
  jump?: boolean
  rotationMode?: GaspMoverRotationMode
}

export type GaspMoverWalkControl = 'requested-gait' | 'physical-key'
export type GaspMoverRotationMode = 'movement' | 'strafe' | 'aim'

export interface GaspMoverGroundCommand {
  moveX: number
  moveZ: number
  facingX: number
  facingZ: number
  gait: 0 | 1 | 2
  rotationOffset: number // degrees
  controlRotationRate: number // degrees per second
  rotationMode?: GaspMoverRotationMode
  movementDirection?: GaspMovementDirection
}

/** Enhanced Input updates the pawn after the frame's Mover simulation. */
export function createGaspMoverGroundIntent(walkControl: GaspMoverWalkControl = 'requested-gait') {
  const command: GaspMoverGroundCommand = {moveX: 0, moveZ: 0, facingX: 0, facingZ: 1, gait: 0,
    rotationOffset: 0, controlRotationRate: 0}
  let right = 0, forward = 0, cameraYaw = 0, walk = false, sprint = false
  let rotationMode: GaspMoverRotationMode = 'movement'
  let walkRequest = false, walkPulse = false
  let analogInput = 0, cameraRate = 0

  function reset(yaw = 0, camera = 0) {
    right = forward = command.moveX = command.moveZ = 0
    cameraYaw = camera
    rotationMode = command.rotationMode = 'movement'
    command.movementDirection = command.rotationOffset = 0
    walk = sprint = walkRequest = walkPulse = false
    analogInput = cameraRate = 0
    command.gait = 0
    command.controlRotationRate = 0
    command.facingX = Math.sin(yaw)
    command.facingZ = Math.cos(yaw)
  }

  function sampleCached(out: GaspMoverGroundCommand, actorYaw = Math.atan2(command.facingX, command.facingZ)) {
    const scale = 1 / Math.max(1, Math.hypot(right, forward))
    const sine = Math.sin(cameraYaw), cosine = Math.cos(cameraYaw)
    out.moveX = Math.round(100 * scale * (cosine * right + sine * forward)) / 100
    out.moveZ = Math.round(100 * scale * (cosine * forward - sine * right)) / 100
    const magnitude = Math.hypot(out.moveX, out.moveZ)
    const aiming = rotationMode === 'aim'
    const holdsFacing = rotationMode !== 'movement'
    // Stock strafe sprint requires input within the camera-facing hemisphere,
    // with an authored -0.1 dot tolerance. Aim keeps run gait while Shift is held.
    const sprinting = sprint && (!holdsFacing || !aiming && forward * scale > -.1)
    const previousDirection = command.movementDirection ?? 0
    out.rotationMode = rotationMode
    out.movementDirection = 0
    out.rotationOffset = 0
    if (magnitude > 0 && !holdsFacing) {
      out.facingX = out.moveX
      out.facingZ = out.moveZ
    } else if (holdsFacing && (magnitude > 0 || aiming && Math.abs(angleDistance(actorYaw, cameraYaw)) > 60 * radians)) {
      out.facingX = sine
      out.facingZ = cosine
    } else {
      const lastMagnitude = Math.hypot(command.facingX, command.facingZ)
      out.facingX = command.facingX / lastMagnitude
      out.facingZ = command.facingZ / lastMagnitude
    }
    if (magnitude > 0 && holdsFacing) {
      const angle = Math.atan2(right,forward) / radians
      out.movementDirection = sprinting ? 0 : gaspMovementDirection(angle, previousDirection, aiming)
      out.rotationOffset = gaspMovementOffset(angle, out.movementDirection)
    }
    out.gait = sprint ? sprinting ? 2 : 1 : walk || analogInput <= .7 ? 0 : 1
    out.controlRotationRate = cameraRate
    return out
  }

  function read(control: Readonly<GaspMoverControl>, dt: number, actorYaw?: number) {
    sampleCached(command, actorYaw)
    const analogTarget = Math.hypot(control.right, control.forward)
    const analogDelta = analogTarget - analogInput
    const analogStep = (analogDelta > 0 ? 100 : 2) * float(dt)
    analogInput += Math.max(-analogStep, Math.min(analogStep, analogDelta))
    cameraRate = normalizedDegrees((control.cameraYaw - cameraYaw) / radians) / float(dt)
    right = control.right
    forward = control.forward
    cameraYaw = control.cameraYaw
    rotationMode = control.rotationMode ?? 'movement'
    const pulse = walkControl === 'physical-key' ? control.walk : control.walk !== walkRequest
    if (pulse && !walkPulse && !sprint) walk = !walk
    // Both sprint edges clear WantsToWalk in the stock Enhanced Input graph.
    if (control.sprint !== sprint) walk = false
    walkRequest = control.walk
    walkPulse = pulse
    sprint = control.sprint
    return command
  }

  return {reset, read, sampleCached}
}

const float = Math.fround
const small = 1e-8
const smoothingEpsilon = float(1e-4)
const radians = Math.PI / 180
const expA = float(1.00746054)
const expB = float(.45053901)
const expC = float(.25724632)

function normalizedDegrees(degrees: number) {
  const positive = (degrees % 360 + 360) % 360
  return positive > 180 ? positive - 360 : positive
}

function clamp(value: number, min: number, max: number) {
  return value < min ? min : value < max ? value : max
}

function decay(time: number, damping: number) {
  const x = float(time * damping)
  const linear = float(expA * x)
  const quadratic = float(float(expB * x) * x)
  const cubic = float(float(float(expC * x) * x) * x)
  return float(1 / float(float(float(1 + linear) + quadratic) + cubic))
}

function angleDistance(a: number, b: number) {
  return 2 * Math.atan2(Math.sin((a - b) / 2), Math.cos((a - b) / 2))
}

function shortestAngle(a: number, b: number) {
  const d = angleDistance(a, b)
  return d < -Math.PI ? d + 2 * Math.PI : d > Math.PI ? d - 2 * Math.PI : d
}

function limitScale(x: number, z: number, speed: number) {
  const length = Math.hypot(x, z)
  return length > speed ? speed / length : 1
}

/** Planar solver for the Smooth Walking springs, with SDK metres and +Z forward. */
export function createGaspMoverGround(settings: Readonly<GaspMoverGroundSettings>) {
  const state = {x: 0, z: 0, vx: 0, vz: 0, yaw: 0, angularVelocity: 0}
  const spring = {x: 0, z: 0, ax: 0, az: 0, facing: 0, turn: 0}
  const savedState = {...state}, savedSpring = {...spring}

  function reset(x = 0, z = 0, yaw = 0) {
    state.x = x
    state.z = z
    state.yaw = spring.facing = yaw
    state.vx = state.vz = state.angularVelocity = spring.x = spring.z = spring.ax = spring.az = spring.turn = 0
    return state
  }

  function step(input: Readonly<GaspMoverGroundInput>) {
    const dt = float(input.dt)
    if (dt <= 1.1920929e-7) return state

    const desiredX = input.moveX * input.speedMps
    const desiredZ = input.moveZ * input.speedMps
    const speed = Math.hypot(state.vx, state.vz)
    const targetSpeed = Math.hypot(desiredX, desiredZ)
    const velocityMatch = float(Math.min(1, speed * speed / (small * .0001)))
    const outsideDamping = float((1 - velocityMatch) / float(settings.outsideInfluenceSmoothing + smoothingEpsilon))
    const recover = decay(dt, outsideDamping)
    spring.x = state.vx + (spring.x - state.vx) * recover
    spring.z = state.vz + (spring.z - state.vz) * recover

    const directionX = targetSpeed > 0 ? desiredX / targetSpeed : 0
    const directionZ = targetSpeed > 0 ? desiredZ / targetSpeed : 0
    const turningStrength = input.turningStrength ?? settings.turningStrength
    if (turningStrength > 0 && targetSpeed > .000001) {
      const currentSpeed = Math.hypot(spring.x, spring.z)
      const targetX = directionX * currentSpeed
      const targetZ = directionZ * currentSpeed
      const turnDecay = decay(dt, float(1 / float(2 / turningStrength)))
      spring.x = targetX + (spring.x - targetX) * turnDecay
      spring.z = targetZ + (spring.z - targetZ) * turnDecay
    }

    const speedingUp = float(1.01) * targetSpeed ** 2 > speed ** 2
    const acceleration = input.acceleration ?? settings.acceleration
    const lateralAcceleration = speedingUp ? float(float(1 - settings.directionalAcceleration) * acceleration) : input.deceleration ?? settings.deceleration
    const forwardsAcceleration = speedingUp ? float(settings.directionalAcceleration * acceleration) : 0
    const dx = desiredX - spring.x, dz = desiredZ - spring.z
    const distance = Math.hypot(dx, dz)
    const lateral = distance * distance >= small * .0001 ? Math.min(lateralAcceleration, distance / dt) / distance : 0
    const ax = dx * lateral + directionX * forwardsAcceleration
    const az = dz * lateral + directionZ * forwardsAcceleration
    const distanceSquared = dx * dx + dz * dz
    const closing = dx * ax + dz * az
    const speedLimit = Math.max(Math.hypot(spring.x, spring.z), targetSpeed)
    const smoothTime = speedingUp ? settings.accelerationSmoothing : settings.decelerationSmoothing
    const compensation = speedingUp ? settings.accelerationCompensation : settings.decelerationCompensation
    const lag = float(dt + float(compensation * smoothTime))
    const followX = closing * lag < distanceSquared ? spring.x + ax * lag : desiredX
    const followZ = closing * lag < distanceSquared ? spring.z + az * lag : desiredZ
    const followScale = limitScale(followX, followZ, speedLimit)
    const targetX = followX * followScale, targetZ = followZ * followScale
    const nextX = closing * dt < distanceSquared ? spring.x + ax * dt : desiredX
    const nextZ = closing * dt < distanceSquared ? spring.z + az * dt : desiredZ
    const nextScale = limitScale(nextX, nextZ, speedLimit)
    spring.x = nextX * nextScale
    spring.z = nextZ * nextScale

    if (smoothTime < small) {
      state.vx = targetX
      state.vz = targetZ
      spring.ax = spring.az = 0
    } else {
      const scale = float(2 / smoothTime)
      const damping = decay(dt, scale)
      const errorX = state.vx - targetX, errorZ = state.vz - targetZ
      const rateX = spring.ax + errorX * scale, rateZ = spring.az + errorZ * scale
      state.vx = targetX + damping * (errorX + rateX * dt)
      state.vz = targetZ + damping * (errorZ + rateZ * dt)
      spring.ax = damping * (spring.ax - rateX * scale * dt)
      spring.az = damping * (spring.az - rateZ * scale * dt)
    }
    if (Math.hypot(state.vx - desiredX, state.vz - desiredZ) < settings.velocityDeadzone) {
      state.vx = desiredX
      state.vz = desiredZ
      if (Math.hypot(spring.ax, spring.az) < settings.accelerationDeadzone) spring.ax = spring.az = 0
    }

    const target = Math.hypot(input.facingX, input.facingZ) <= small ? state.yaw : Math.atan2(input.facingX, input.facingZ)
    const smooth = input.facingSmoothing ?? settings.facingSmoothing
    const smoothFacing = settings.doubleFacingSpring ? float(smooth / 2) : smooth
    const yawScale = smoothFacing < small ? 0 : float(2 / smoothFacing)
    const yawDecay = smoothFacing < small ? 0 : decay(dt, yawScale)
    if (settings.doubleFacingSpring) {
      const error = shortestAngle(spring.facing, target)
      const rate = spring.turn + error * yawScale
      spring.facing = target + yawDecay * (error + rate * dt)
      spring.turn = yawDecay * (spring.turn - rate * yawScale * dt)
    } else {
      spring.facing = target
      spring.turn = state.angularVelocity
    }
    const yawError = shortestAngle(state.yaw, spring.facing)
    const yawRate = state.angularVelocity + yawError * yawScale
    const updatedFacing = spring.facing + yawDecay * (yawError + yawRate * dt)
    state.angularVelocity = yawDecay * (state.angularVelocity - yawRate * yawScale * dt)
    if (Math.abs(shortestAngle(updatedFacing, target)) < settings.facingDeadzone * radians) {
      state.angularVelocity = shortestAngle(updatedFacing, state.yaw) / dt
      spring.facing = target
      if (Math.abs(state.angularVelocity) < settings.angularVelocityDeadzone * radians) spring.turn = 0
    }
    state.angularVelocity = clamp(state.angularVelocity, input.minAngularVelocity ?? -Infinity, input.maxAngularVelocity ?? Infinity)
    const integrationDt = input.integrationDt ?? dt
    state.yaw = shortestAngle(state.yaw + state.angularVelocity * integrationDt, 0)
    state.x += state.vx * integrationDt
    state.z += state.vz * integrationDt
    return state
  }

  function save() {
    Object.assign(savedState, state)
    Object.assign(savedSpring, spring)
  }

  function restore() {
    Object.assign(state, savedState)
    Object.assign(spring, savedSpring)
  }

  function resumeWalking() {
    spring.x = state.vx
    spring.z = state.vz
    spring.ax = spring.az = spring.turn = 0
    spring.facing = state.yaw
  }

  return {state, reset, step, save, restore, resumeWalking}
}

// Static Defaults from BP_MovementMode_Walking and its native SmoothWalkingMode parent.
const flatWalkingSettings: Readonly<GaspMoverGroundSettings> = {
  acceleration: 5,
  deceleration: 10,
  directionalAcceleration: 1,
  turningStrength: 8,
  accelerationSmoothing: float(.1),
  decelerationSmoothing: float(.1),
  accelerationCompensation: 0,
  decelerationCompensation: 0,
  velocityDeadzone: float(.01) / 100,
  accelerationDeadzone: float(.001) / 100,
  outsideInfluenceSmoothing: float(.05),
  facingSmoothing: float(.2),
  doubleFacingSpring: false,
  facingDeadzone: float(.1),
  angularVelocityDeadzone: float(.01)
}

const gaitSpeed = [1.65, 3.75, 5.85] as const
const predictorStep = float(1 / 60)
const predictorStepMs = float(predictorStep * 1000)
const predictorSolverDt = float(predictorStepMs * float(.001))

export type GaspTraversalDriveStep={
  x:number,z:number,yaw:number, vx:number,vz:number,angularVelocity:number,
  height:number,vy:number,supportHeight?:number,falling?:boolean,
}

/** UE 5.8 GASP walking Blueprint on static flat ground. */
export function createGaspMoverGroundDrive(walkControl: GaspMoverWalkControl = 'requested-gait',
  options?: {air?: true | Readonly<GaspMoverAirSettings>}) {
  const motor = createGaspMoverGround(flatWalkingSettings)
  const air = options?.air ? createGaspMoverAir(options.air === true ? undefined : options.air) : undefined
  const intent = createGaspMoverGroundIntent(walkControl)
  let maxSpeed: number = gaitSpeed[0]
  let unspentMilliseconds = 0
  let renderDt = predictorStep
  let jumpHeld = false, queuedJump = false
  const input: GaspMoverGroundInput = {moveX: 0, moveZ: 0, facingX: 0, facingZ: 1, dt: 0, speedMps: maxSpeed}
  const lastCommand: GaspMoverGroundCommand = {moveX: 0, moveZ: 0, facingX: 0, facingZ: 1, gait: 0,
    rotationOffset: 0, controlRotationRate: 0}
  const nextCommand = {...lastCommand}

  function reset(x = 0, z = 0, yaw = 0, camera = 0, clockBootFrames = 0) {
    maxSpeed = gaitSpeed[0]
    unspentMilliseconds = 0
    // Stock Network Prediction's variable clock can already have ticked before
    // the first observed animation frame. Keep its fractional carry at reset.
    for (let i = 0; i < clockBootFrames; i++) consumeMilliseconds(predictorStep)
    renderDt = predictorStep
    jumpHeld = queuedJump = false
    air?.reset()
    intent.reset(yaw, camera)
    lastCommand.moveX = lastCommand.moveZ = lastCommand.gait = lastCommand.rotationOffset = lastCommand.controlRotationRate = 0
    lastCommand.rotationMode = 'movement'
    lastCommand.movementDirection = 0
    lastCommand.facingX = Math.sin(yaw)
    lastCommand.facingZ = Math.cos(yaw)
    return motor.reset(x, z, yaw)
  }

  function advance(command: Readonly<GaspMoverGroundCommand>, simulationDt: number, integrationDt = simulationDt) {
    const speed = Math.hypot(motor.state.vx, motor.state.vz)
    const sprintAlpha = clamp((speed - gaitSpeed[1]) / (gaitSpeed[2] - gaitSpeed[1]), 0, 1)
    const desiredYaw = Math.atan2(command.facingX, command.facingZ)
    const currentOffset = normalizedDegrees((motor.state.yaw - desiredYaw) / radians)
    const rotationOffset = clamp(command.rotationOffset, currentOffset - 179, currentOffset + 179)
    const facingYaw = desiredYaw + rotationOffset * radians
    const idle = command.moveX === 0 && command.moveZ === 0
    const pivotAlpha = clamp((Math.abs(currentOffset) - 90) / 45, 0, 1)
    const movingFacingTime = .4 + .4 * sprintAlpha
    const moveLengthSquared = command.moveX * command.moveX + command.moveZ * command.moveZ
    const magnitude = float(Math.sqrt(moveLengthSquared))
    const planeMagnitude = float(Math.sqrt(float(moveLengthSquared)))
    const planeScale = planeMagnitude > 0 ? float(magnitude / planeMagnitude) : 1

    input.moveX = command.moveX * planeScale
    input.moveZ = command.moveZ * planeScale
    input.facingX = Math.sin(facingYaw)
    input.facingZ = Math.cos(facingYaw)
    input.speedMps = maxSpeed // SimpleWalkingMode computes DesiredVelocity before the Blueprint sets MaxSpeedOverride.
    input.dt = simulationDt
    input.integrationDt = integrationDt
    input.acceleration = command.gait === 0 ? 5 : command.gait === 2 && speed > gaitSpeed[1] ? 3 : 8
    input.deceleration = idle ? 10 : 3
    input.turningStrength = float(8 - 4 * sprintAlpha)
    input.facingSmoothing = float(idle ? .2 : movingFacingTime + (.2 - movingFacingTime) * pivotAlpha)
    // The high-angle turn bounds stay ordered even when a sudden camera
    // movement arrives faster than the motor's ±1000°/s ceiling.
    const cameraTurnRate = clamp(command.controlRotationRate, -1000, 1000)
    input.minAngularVelocity = (currentOffset <= -135 ? cameraTurnRate : currentOffset >= 135 ? -1000 : -Infinity) * radians
    input.maxAngularVelocity = (currentOffset >= 135 ? cameraTurnRate : currentOffset <= -135 ? 1000 : Infinity) * radians
    maxSpeed = gaitSpeed[command.gait]
    return motor.step(input)
  }

  function advanceModes(command: Readonly<GaspMoverGroundCommand>, simulationDt: number,
    integrationDt = simulationDt, jumpPressed = false) {
    if (!air) return advance(command, simulationDt, integrationDt)
    air.clearEvents()
    if (jumpPressed && !air.state.airborne) air.jump()
    if (air.state.airborne) {
      const remaining = air.step(command, motor.state, integrationDt)
      if (air.state.landed) motor.resumeWalking()
      if (remaining > 0) {
        // The falling input has already been produced for this step. Facing
        // continues to use the cached airborne direction for the refund.
        const yaw = motor.state.yaw
        return advance({...command, facingX: Math.sin(yaw), facingZ: Math.cos(yaw),
          rotationOffset: 0, controlRotationRate: 0}, remaining)
      }
      return motor.state
    }
    const state = advance(command, simulationDt, integrationDt)
    air.onWalking(Boolean(state.vx || state.vz || state.angularVelocity))
    return state
  }

  function rememberCommand(command: Readonly<GaspMoverGroundCommand>) {
    Object.assign(lastCommand, command)
    lastCommand.rotationMode = command.rotationMode ?? 'movement'
    lastCommand.movementDirection = command.movementDirection ?? 0
  }

  function stepConsumed(command: Readonly<GaspMoverGroundCommand>, simulationDt: number, jumpPressed = false) {
    rememberCommand(command)
    return advanceModes(command, simulationDt, simulationDt, jumpPressed)
  }

  function accumulatedMilliseconds(dt: number) {
    return float(unspentMilliseconds + float(dt * 1000))
  }

  function consumeMilliseconds(dt: number) {
    const accumulated = accumulatedMilliseconds(dt)
    const milliseconds = Math.floor(accumulated)
    unspentMilliseconds = float(accumulated - milliseconds)
    return milliseconds
  }

  function solverSeconds(milliseconds: number) {
    return float(clamp(milliseconds, 1, 100) * float(.001))
  }

  function step(control: Readonly<GaspMoverControl>, dt: number,
    traversal?:(stepMilliseconds:number)=>GaspTraversalDriveStep|undefined) {
    if (!(dt > 0) || !Number.isFinite(dt)) return motor.state
    renderDt = float(dt)
    const milliseconds = consumeMilliseconds(renderDt)
    const jumpPressed = queuedJump
    if (air) {
      queuedJump = Boolean(control.jump) && !jumpHeld
      jumpHeld = Boolean(control.jump)
    }
    const command=intent.read(control,dt,motor.state.yaw)
    const override=traversal?.(milliseconds)
    if(!override)return stepConsumed(command,solverSeconds(milliseconds),jumpPressed)
    const {x,z,yaw,vx,vz,angularVelocity,height,vy,supportHeight,falling}=override
    rememberCommand(command)
    Object.assign(motor.state,{x,z,yaw,vx,vz,angularVelocity})
    air?.applyTraversalHeight(height,vy,supportHeight,falling)
    queuedJump=false
    if(supportHeight!==undefined&&!falling)motor.resumeWalking()
    return motor.state
  }

  /** One Mover step in scene metres, using the last sampled input. */
  function predictStepDisplacement(dt: number, out: {x: number; z: number; y?: number; speed?:number}) {
    out.x = out.z = 0
    if(out.y!==undefined)out.y=0
    if(out.speed!==undefined)out.speed=Math.hypot(motor.state.vx,motor.state.vz)
    if (!(dt > 0) || !Number.isFinite(dt)) return out

    const {x, z} = motor.state
    const height=air?.state.height
    const savedMaxSpeed = maxSpeed
    motor.save()
    air?.save()
    try {
      const simulationDt = solverSeconds(Math.floor(accumulatedMilliseconds(float(dt))))
      const predicted = advanceModes(intent.sampleCached(nextCommand, motor.state.yaw), simulationDt, simulationDt, queuedJump)
      out.x = predicted.x - x
      out.z = predicted.z - z
      if(out.y!==undefined&&height!==undefined)out.y=air!.state.height-height
      if(out.speed!==undefined)out.speed=Math.hypot(predicted.vx,predicted.vz)
    } finally {
      maxSpeed = savedMaxSpeed
      motor.restore()
      air?.restore()
    }
    return out
  }

  /** Current pose and predicted absolute x/z/yaw triples, optionally including capsule heights. */
  function predictTrajectory(out: Float64Array, count = 15, secondsPerSample = .1, heights?: Float64Array) {
    const {state} = motor
    const sampleStep = float(secondsPerSample)
    if (!Number.isInteger(count) || count < 0 || !Number.isFinite(sampleStep) || sampleStep <= 0 ||
        out.length < 3 * (count + 1) || heights && (!air || heights.length <= count)) {
      throw new RangeError('Invalid GASP Mover trajectory sample configuration')
    }
    out[0] = state.x
    out[1] = state.z
    out[2] = state.yaw
    if (heights) heights[0] = air!.state.height
    const savedMaxSpeed = maxSpeed
    const airborne = air?.state.airborne
    // On the floor-contact tick the native trajectory already predicts walking velocity,
    // while facing retains the falling direction until the first full walking tick.
    const landingYaw = air?.state.landed ? state.yaw : undefined
    motor.save()
    air?.save()
    try {
      let lowerTime = renderDt, upperTime = renderDt
      let lowerX = state.x, lowerZ = state.z, lowerYaw = state.yaw
      let lowerHeight = air?.state.height ?? 0
      let sampleTime = renderDt
      let stepIndex = 0
      for (let i = 1; i <= count; i++) {
        sampleTime = float(sampleTime + sampleStep)
        while (sampleTime > upperTime) {
          lowerTime = upperTime
          lowerX = state.x
          lowerZ = state.z
          lowerYaw = state.yaw
          if (heights) lowerHeight = air!.state.height
          if (airborne) air!.predict(lastCommand, state, predictorSolverDt, predictorStep)
          else advanceModes(lastCommand, predictorSolverDt, predictorStep)
          upperTime = float(++stepIndex * predictorStepMs * float(.001) + renderDt)
        }
        const weight = clamp(float(float(sampleTime - lowerTime) / float(upperTime - lowerTime)), 0, 1)
        out[3 * i] = lowerX + (state.x - lowerX) * weight
        out[3 * i + 1] = lowerZ + (state.z - lowerZ) * weight
        out[3 * i + 2] = landingYaw ?? shortestAngle(lowerYaw + shortestAngle(state.yaw, lowerYaw) * weight, 0)
        if (heights) heights[i] = lowerHeight + (air!.state.height - lowerHeight) * weight
      }
    } finally {
      maxSpeed = savedMaxSpeed
      motor.restore()
      air?.restore()
    }
    return out
  }

  return {state: motor.state, airState: air?.state, leaveSupport:air?.leaveSupport,observeFloor:air?.observeFloor,
    walkingHeight:air?.walkingHeight,command: lastCommand as Readonly<GaspMoverGroundCommand>, step, stepConsumed, reset,
    predictStepDisplacement, predictTrajectory}
}
