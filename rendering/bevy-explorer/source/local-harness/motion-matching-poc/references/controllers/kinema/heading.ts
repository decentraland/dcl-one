const f = Math.fround
const radiansToDegrees = f(180 / Math.PI)

interface YawRotation { y: number; w: number }

function dot(a: YawRotation, b: YawRotation) {
  return f(f(a.y * b.y) + f(a.w * b.w))
}

function normalize(q: YawRotation) {
  const magnitude = f(Math.sqrt(dot(q, q)))
  q.y = f(q.y / magnitude)
  q.w = f(q.w / magnitude)
}

export function kinemaYaw(q: Readonly<YawRotation>) {
  const angle = Math.atan2(q.y, q.w) * (360 / Math.PI)
  return angle > 180 ? angle - 360 : angle < -180 ? angle + 360 : angle
}

// Planar matrix-to-quaternion form of LookRotation with world up.
function look(out: YawRotation, x: number, z: number) {
  // The provider normalizes its desired direction before LookRotation.
  // LookRotation then builds its own orthonormal forward and right axes.
  const length = (x: number, z: number) => f(Math.sqrt(f(f(x * x) + f(z * z))))
  const originalLength = length(x, z)
  const dx = f(x / originalLength)
  const dz = f(z / originalLength)
  const directionLength = length(dx, dz)
  const fx = f(dx / directionLength)
  const fz = f(dz / directionLength)
  const rightLength = length(fz, -fx)
  const rx = f(fz / rightLength)
  const rz = f(-fx / rightLength)
  const uy = f(f(fz * rx) - f(fx * rz))
  const trace = f(f(rx + uy) + fz)
  if (trace > 0) {
    const root = f(Math.sqrt(f(trace + 1)))
    out.y = f(f(fx - rz) * f(0.5 / root))
    out.w = f(0.5 * root)
  } else {
    const root = f(Math.sqrt(f(f(f(uy - rx) - fz) + 1)))
    out.y = f(0.5 * root)
    out.w = f(f(fx - rz) * f(0.5 / root))
  }
  normalize(out)
}

export function createKinemaHeading() {
  const body: YawRotation = { y: 0, w: 1 }
  const target: YawRotation = { y: 0, w: 1 }

  function reset() {
    body.y = 0
    body.w = 1
  }

  function turn(x: number, z: number, degrees: number) {
    look(target, f(x), f(z))
    const cosine = dot(body, target)
    const absolute = Math.min(1, Math.abs(cosine))
    const theta = f(Math.acos(absolute))
    const angle = f(f(2 * theta) * radiansToDegrees)
    if (absolute > f(1 - 1e-6) || angle <= degrees) {
      body.y = target.y
      body.w = target.w
    } else {
      // SLERP uses the quaternion dot sign at a half turn. An Euler
      // modulo would always take the same side of the wrap boundary.
      const progress = f(degrees / angle)
      const remainder = f(1 - progress)
      let a = remainder
      let b = progress
      // The native player uses normalized linear interpolation for dot > .95.
      if (absolute <= f(0.95)) {
        const inverseSin = f(1 / f(Math.sin(theta)))
        a = f(f(Math.sin(f(remainder * theta))) * inverseSin)
        b = f(f(Math.sin(f(progress * theta))) * inverseSin)
      }
      if (cosine < 0) b = -b
      body.y = f(f(a * body.y) + f(b * target.y))
      body.w = f(f(a * body.w) + f(b * target.w))
    }
    normalize(body)
    return kinemaYaw(body)
  }

  function applyRootRotation(degrees: number) {
    if (!degrees) return
    const radians = degrees * (Math.PI / 360)
    const dy = f(Math.sin(radians))
    const dw = f(Math.cos(radians))
    const y = f(f(dw * body.y) + f(dy * body.w))
    const w = f(f(dw * body.w) - f(dy * body.y))
    body.y = y
    body.w = w
    normalize(body)
  }

  return { reset, turn, applyRootRotation, target, body }
}
