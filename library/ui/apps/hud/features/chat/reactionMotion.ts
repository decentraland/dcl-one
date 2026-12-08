
const START = { x: 40, y: 0 }
const START_SPREAD = { x: 8, y: 4 }
const LIFETIME = { min: 2.04, max: 2.54 }
const SIZE = { min: 30, max: 40 }
const KICK = { min: 40, max: 60 }
const UP = { min: 175, max: 200 }
const LIFT = 201
const PUSH = 1
const DRAG = 1.2
const SWAY_FORCE = 130
const SWAY_FREQUENCY = 1
export const MAX_FLYING = 30

const TURN = 2 * Math.PI
const SWAY_RATE = SWAY_FREQUENCY * TURN
const SWAY_REACH = SWAY_FORCE / (SWAY_RATE * Math.hypot(DRAG, SWAY_RATE))
const SWAY_LAG = Math.atan2(SWAY_RATE, DRAG)

export const SWAY_PERIOD = 1 / SWAY_FREQUENCY
export const SWAY = SWAY_REACH

export interface ReactionFlight {
  x: number
  y: number
  rise: number
  drift: number
  life: number
  size: number
  swayAt: number
}

export function flightEnd(kick: number, up: number, phase: number, life: number): { rise: number; drift: number; sway: number } {
  const slowed = 1 - Math.exp(-DRAG * life)
  const swaySpeed = SWAY_REACH * SWAY_RATE * Math.sin(phase - SWAY_LAG)
  return {
    rise: (LIFT / DRAG) * life + ((up - LIFT / DRAG) / DRAG) * slowed,
    drift: (PUSH / DRAG) * life + ((kick - swaySpeed - PUSH / DRAG) / DRAG) * slowed,
    sway: SWAY_REACH * (Math.cos(phase - SWAY_LAG) - Math.cos(SWAY_RATE * life + phase - SWAY_LAG))
  }
}

export function reactionFlight(random: () => number): ReactionFlight {
  const between = (range: { min: number; max: number }): number => range.min + (range.max - range.min) * random()
  const eitherWay = (reach: number): number => (random() * 2 - 1) * reach
  const life = between(LIFETIME)
  const phase = random() * TURN
  const { rise, drift } = flightEnd(between(KICK), between(UP), phase, life)
  return {
    x: START.x + eitherWay(START_SPREAD.x) + SWAY_REACH * Math.cos(phase - SWAY_LAG),
    y: START.y + eitherWay(START_SPREAD.y),
    rise,
    drift,
    life,
    size: between(SIZE),
    swayAt: (((phase - SWAY_LAG) / TURN) % 1 + 1) % 1 * SWAY_PERIOD
  }
}
