export type GaspRichCurveKey = readonly [time: number, value: number, mode?: number,
  arriveTangent?: number, leaveTangent?: number, arriveWeight?: number, leaveWeight?: number, weightMode?: number]

const float = Math.fround

function bezier(p0: number, p1: number, p2: number, p3: number, t: number) {
  const a = float(p0 + float((p1 - p0) * t))
  const b = float(p1 + float((p2 - p1) * t))
  const c = float(p2 + float((p3 - p2) * t))
  const first = float(a + float((b - a) * t)), second = float(b + float((c - b) * t))
  return float(first + float((second - first) * t))
}

function latestTimeRoot(x1: number, x2: number, target: number) {
  const a = 1 - 3 * x2 + 3 * x1, b = 3 * x2 - 6 * x1, c = 3 * x1
  const critical = [0, 1]
  const discriminant = b * b - 3 * a * c
  if (Math.abs(a) > 1e-12 && discriminant > 0) {
    const root = Math.sqrt(discriminant)
    for (const point of [(-b - root) / (3 * a), (-b + root) / (3 * a)]) {
      if (point > 0 && point < 1) critical.push(point)
    }
  } else if (Math.abs(a) <= 1e-12 && Math.abs(b) > 1e-12) {
    const point = -c / (2 * b)
    if (point > 0 && point < 1) critical.push(point)
  }
  critical.sort((left, right) => left - right)
  const difference = (t: number) => ((a * t + b) * t + c) * t - target
  for (let i = critical.length - 1; i > 0; i--) {
    let left = critical[i - 1], right = critical[i]
    const lower = difference(left), upper = difference(right)
    if (Math.abs(upper) < 1e-12) return right
    if (Math.abs(lower) < 1e-12) return left
    if (lower * upper > 0) continue
    for (let j = 0; j < 32; j++) {
      const mid = (left + right) / 2
      if (difference(mid) * lower > 0) left = mid
      else right = mid
    }
    return (left + right) / 2
  }
  return 0
}

/** Evaluates UE animation keys, including held values and authored cubic tangents. */
export function sampleGaspRichCurve(keys: readonly GaspRichCurveKey[] | undefined, phase: number) {
  if (!keys?.length) return 0
  const time = float(phase)
  let lower = 0, upper = keys.length - 1
  if (time <= keys[lower][0]) return keys[lower][1]
  if (time >= keys[upper][0]) return keys[upper][1]
  while (upper - lower > 1) {
    const mid = (lower + upper) >> 1
    if (keys[mid][0] <= time) lower = mid
    else upper = mid
  }
  const [startTime, startValue, mode = 0, , leaveTangent = 0, , leaveWeight = 0, leftWeightMode = 0] = keys[lower]
  const [endTime, endValue, , arriveTangent = 0, , arriveWeight = 0, , rightWeightMode = 0] = keys[upper]
  if (mode === 1) return startValue
  const duration = float(endTime - startTime), alpha = float(float(time - startTime) / duration)
  if (mode === 0) return float(startValue + float((endValue - startValue) * alpha))
  const dx1 = leftWeightMode & 2 ? leaveWeight / Math.hypot(1, leaveTangent) : duration / 3
  const dx2 = rightWeightMode & 1 ? arriveWeight / Math.hypot(1, arriveTangent) : duration / 3
  const t = (leftWeightMode & 2) || (rightWeightMode & 1) ? latestTimeRoot(dx1 / duration, 1 - dx2 / duration, alpha) : alpha
  return bezier(startValue, float(startValue + dx1 * leaveTangent), float(endValue - dx2 * arriveTangent), endValue, float(t))
}
