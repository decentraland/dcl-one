export type GaspRootOffsetMode = 'accumulate' | 'interpolate' | 'release'

export interface GaspOffsetRootInput {
  componentX: number
  componentY: number
  componentYaw: number
  deltaX: number
  deltaY: number
  deltaYaw: number
  dt: number
  translationMode: GaspRootOffsetMode
  rotationMode: GaspRootOffsetMode
  translationHalfLife: number
  rotationHalfLife: number
  maxTranslationError: number
  maxRotationError: number
}

const float = Math.fround
const dampingA = float(1.00746054)
const dampingB = float(.45053901)
const dampingC = float(.25724632)
const ln2 = float(.69314718056)

export function gaspInvExp(x: number) {
  const linear = float(dampingA * x)
  const quadratic = float(float(dampingB * x) * x)
  const cubic = float(float(float(dampingC * x) * x) * x)
  return float(1 / float(float(float(1 + linear) + quadratic) + cubic))
}

function wrap(yaw: number) {
  return Math.atan2(Math.sin(yaw), Math.cos(yaw))
}

function dampingAlpha(halfLife: number, dt: number) {
  return float(1 - gaspInvExp(float(float(ln2 * dt) / float(Math.max(halfLife, dt) + 1e-8))))
}

/** Graph-driven Offset Root Bone on static flat ground. Translations in UE centimetres, angles in radians. */
export function createGaspOffsetRoot() {
  const root = {x: 0, y: 0, yaw: 0, offsetX: 0, offsetY: 0, offsetYaw: 0}
  let lastX = 0, lastY = 0, lastYaw = 0

  function reset(x: number, y: number, yaw: number) {
    lastX = root.x = x
    lastY = root.y = y
    lastYaw = root.yaw = yaw
    root.offsetX = root.offsetY = root.offsetYaw = 0
    return root
  }

  function step(input: Readonly<GaspOffsetRootInput>) {
    const dt = float(input.dt)
    const {componentX, componentY, componentYaw, translationMode, rotationMode} = input
    if (translationMode === 'release') {
      root.x += componentX - lastX
      root.y += componentY - lastY
    }
    if (rotationMode === 'release') root.yaw = wrap(root.yaw + componentYaw - lastYaw)
    if (translationMode !== 'release') {
      const sine = Math.sin(root.yaw), cosine = Math.cos(root.yaw)
      root.x += cosine * input.deltaX - sine * input.deltaY
      root.y += sine * input.deltaX + cosine * input.deltaY
    }
    if (rotationMode !== 'release') root.yaw = wrap(root.yaw + input.deltaYaw)
    if (translationMode !== 'accumulate') {
      const alpha = dampingAlpha(input.translationHalfLife, dt)
      root.x += (componentX - root.x) * alpha
      root.y += (componentY - root.y) * alpha
    }
    if (rotationMode !== 'accumulate') {
      const alpha = dampingAlpha(input.rotationHalfLife, dt)
      root.yaw = wrap(root.yaw + wrap(componentYaw - root.yaw) * alpha)
    }
    const x = root.x - componentX, y = root.y - componentY
    const distance = Math.hypot(x, y)
    const scale = input.maxTranslationError >= 0 && distance > input.maxTranslationError ? input.maxTranslationError / distance : 1
    const correctedX = x * scale, correctedY = y * scale
    root.x = componentX + correctedX
    root.y = componentY + correctedY
    const yaw = wrap(root.yaw - componentYaw)
    const radius = input.maxRotationError
    root.offsetYaw = radius >= 0 ? Math.max(-radius, Math.min(radius, yaw)) : yaw
    root.yaw = wrap(componentYaw + root.offsetYaw)
    const sine = Math.sin(componentYaw), cosine = Math.cos(componentYaw)
    root.offsetX = cosine * correctedX + sine * correctedY
    root.offsetY = cosine * correctedY - sine * correctedX
    lastX = componentX
    lastY = componentY
    lastYaw = componentYaw
    return root
  }

  return {root, reset, step}
}

export interface GaspSteeringInput {
  deltaYaw: number
  deltaTravel: number
  lookaheadYaw: number
  visualRootYaw: number
  targetYaw: number
  dt: number
  alpha: number
  rootMotionThreshold: number
  minSteeringSpeed: number
  minAdditiveSpeed: number
  minScaleRatio: number
  maxScaleRatio: number
  proceduralHalfLife: number
}

/** One Blend Stack player's planar Steering node. Create independently for each node in the player graph. */
export function createGaspSteering() {
  let angularVelocity = 0

  function reset() {
    angularVelocity = 0
  }

  function step(input: Readonly<GaspSteeringInput>) {
    const dt = float(input.dt)
    const speed = float(input.deltaTravel / dt)
    if (dt <= 0 || input.alpha <= 0 || speed <= input.minSteeringSpeed) return input.deltaYaw
    let remainingYaw = wrap(input.targetYaw - input.visualRootYaw)
    let deltaYaw = input.deltaYaw
    if (Math.abs(input.lookaheadYaw) > input.rootMotionThreshold) {
      const difference = input.lookaheadYaw - remainingYaw
      if (difference > Math.PI) remainingYaw += 2 * Math.PI
      else if (difference < -Math.PI) remainingYaw -= 2 * Math.PI
      const desiredRatio = remainingYaw / input.lookaheadYaw
      const ratio = desiredRatio < input.minScaleRatio ? input.minScaleRatio
        : desiredRatio < input.maxScaleRatio ? desiredRatio : input.maxScaleRatio
      const scale = float(1 + float(input.alpha * (ratio - 1)))
      deltaYaw *= scale
      remainingYaw = wrap(input.targetYaw - input.visualRootYaw - input.lookaheadYaw * scale)
    }
    if (speed > input.minAdditiveSpeed) {
      const smoothTime = float(input.proceduralHalfLife / ln2)
      if (smoothTime <= 1e-8) {
        deltaYaw += input.alpha * remainingYaw
        angularVelocity = 0
      } else {
        const spring = float(2 / smoothTime)
        const decay = gaspInvExp(float(spring * dt))
        const rate = angularVelocity - remainingYaw * spring
        const correction = remainingYaw + decay * (-remainingYaw + rate * dt)
        angularVelocity = decay * (angularVelocity - rate * spring * dt)
        deltaYaw += input.alpha * correction
      }
    }
    return wrap(deltaYaw)
  }

  return {reset, step}
}
