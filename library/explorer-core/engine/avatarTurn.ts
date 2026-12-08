
export const MAX_ANGULAR_VELOCITY = 900
const DECELERATION = 900
const DRAG_TIMEOUT = 0.1
const INERTIA = 1
const STILL = 0.01

export type Turn = {
  velocity: number
  dragging: boolean
  sinceDrag: number
}

export const restingTurn = (): Turn => ({ velocity: 0, dragging: false, sinceDrag: 0 })

export function dragTurn(turn: Turn, dx: number, seconds: number): Turn {
  if (!Number.isFinite(dx) || !Number.isFinite(seconds) || seconds <= 0) return turn
  const target = -dx / seconds
  const velocity = turn.velocity + (target - turn.velocity) * Math.min(1, seconds / INERTIA)
  return { velocity: Math.min(MAX_ANGULAR_VELOCITY, Math.max(-MAX_ANGULAR_VELOCITY, velocity)), dragging: true, sinceDrag: 0 }
}

export function stepTurn(turn: Turn, dt: number): { turn: Turn; degrees: number } {
  const sinceDrag = turn.sinceDrag + dt
  const dragging = turn.dragging && sinceDrag <= DRAG_TIMEOUT
  let velocity = turn.velocity
  if (!dragging) {
    const speed = Math.abs(velocity) - INERTIA * DECELERATION * dt
    velocity = speed <= 0 ? 0 : Math.sign(velocity) * speed
  }
  return { turn: { velocity, dragging, sinceDrag }, degrees: Math.abs(velocity) > STILL ? velocity * dt : 0 }
}
