export type GaspMovementDirection = 0 | 1 | 2 | 4

type CurveKey = readonly [angle: number, offset: number, tangent: number]

// Curve_RotationOffset keys in the ranges reachable by the stock ground chooser.
const back: readonly CurveKey[] = [[-180, 0, 1.1663721], [-135, 45, 2 / 3], [-90, 60, 0],
  [90, -60, 0], [135, -45, 2 / 3], [180, 0, 1.1285274]]
const left: readonly CurveKey[] = [[-90, 0, 0], [-45, 45, 2 / 3], [0, 60, 0]]
const right: readonly CurveKey[] = [[90, 0, 0], [135, 45, 2 / 3], [180, 60, 0]]

function sampleOffset(keys: readonly CurveKey[], angle: number) {
  const index = keys.findIndex(([time]) => angle < time)
  if (index < 0) return keys[keys.length - 1][1]
  if (index === 0) return keys[0][1]
  const [start, a, slopeA] = keys[index - 1], [end, b, slopeB] = keys[index]
  const span = end - start, t = (angle - start) / span
  const t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * a + (t3 - 2 * t2 + t) * span * slopeA +
    (-2 * t3 + 3 * t2) * b + (t3 - t2) * span * slopeB
}

/** Stock AimStyle 0 uses four sectors and StrafeStyle 1 uses only F/B. */
export function gaspMovementDirection(angle: number, previous: GaspMovementDirection, aim: boolean): GaspMovementDirection {
  const absolute = Math.abs(angle)
  if (!aim) return absolute <= (previous === 1 ? 120 : 140) ? 0 : 1
  const side = previous === 2 || previous === 4
  if (absolute <= (side ? 40 : 60)) return 0
  if (absolute > (side ? 140 : 120)) return 1
  return angle < 0 ? 2 : 4
}

export function gaspMovementOffset(angle: number, direction: GaspMovementDirection) {
  switch (direction) {
    case 1: return sampleOffset(back, angle)
    case 2: return sampleOffset(left, angle)
    case 4: return sampleOffset(right, angle)
    default: return Math.max(-135, Math.min(135, angle))
  }
}
