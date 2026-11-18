// AssemblyScript port of the used subset of @dcl/ecs-math (Apache-2.0), shapes kept: static functions on
// field-only classes, so `Vector3.add(a, b)` and `{ x, y, z }` literals keep working.
const DEG2RAD: f64 = Math.PI / 180.0
const RAD2DEG: f64 = 360.0 / (Math.PI * 2.0)

export class Vector3 {
  x: f64 = 0
  y: f64 = 0
  z: f64 = 0
  static create(x: f64 = 0, y: f64 = 0, z: f64 = 0): Vector3 { const r = new Vector3(); r.x = x; r.y = y; r.z = z; return r }
  static Zero(): Vector3 { return Vector3.create(0, 0, 0) }
  static One(): Vector3 { return Vector3.create(1, 1, 1) }
  static Up(): Vector3 { return Vector3.create(0, 1, 0) }
  static Down(): Vector3 { return Vector3.create(0, -1, 0) }
  static Forward(): Vector3 { return Vector3.create(0, 0, 1) }
  static Backward(): Vector3 { return Vector3.create(0, 0, -1) }
  static Right(): Vector3 { return Vector3.create(1, 0, 0) }
  static Left(): Vector3 { return Vector3.create(-1, 0, 0) }
  static clone(s: Vector3): Vector3 { return Vector3.create(s.x, s.y, s.z) }
  static copyFrom(s: Vector3, d: Vector3): void { d.x = s.x; d.y = s.y; d.z = s.z }
  static copyFromFloats(x: f64, y: f64, z: f64, d: Vector3): void { d.x = x; d.y = y; d.z = z }
  static add(a: Vector3, b: Vector3): Vector3 { return Vector3.create(a.x + b.x, a.y + b.y, a.z + b.z) }
  static addToRef(a: Vector3, b: Vector3, r: Vector3): void { r.x = a.x + b.x; r.y = a.y + b.y; r.z = a.z + b.z }
  static subtract(a: Vector3, b: Vector3): Vector3 { return Vector3.create(a.x - b.x, a.y - b.y, a.z - b.z) }
  static subtractToRef(a: Vector3, b: Vector3, r: Vector3): void { r.x = a.x - b.x; r.y = a.y - b.y; r.z = a.z - b.z }
  static negate(v: Vector3): Vector3 { return Vector3.create(-v.x, -v.y, -v.z) }
  static multiply(a: Vector3, b: Vector3): Vector3 { return Vector3.create(a.x * b.x, a.y * b.y, a.z * b.z) }
  static multiplyToRef(a: Vector3, b: Vector3, r: Vector3): void { r.x = a.x * b.x; r.y = a.y * b.y; r.z = a.z * b.z }
  static multiplyByFloats(a: Vector3, x: f64, y: f64, z: f64): Vector3 { return Vector3.create(a.x * x, a.y * y, a.z * z) }
  static scale(v: Vector3, s: f64): Vector3 { return Vector3.create(v.x * s, v.y * s, v.z * s) }
  static scaleToRef(v: Vector3, s: f64, r: Vector3): void { r.x = v.x * s; r.y = v.y * s; r.z = v.z * s }
  static lengthSquared(v: Vector3): f64 { return v.x * v.x + v.y * v.y + v.z * v.z }
  static length(v: Vector3): f64 { return Math.sqrt(Vector3.lengthSquared(v)) }
  static dot(a: Vector3, b: Vector3): f64 { return a.x * b.x + a.y * b.y + a.z * b.z }
  static cross(a: Vector3, b: Vector3): Vector3 { return Vector3.create(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x) }
  static normalizeFromLengthToRef(v: Vector3, len: f64, r: Vector3): void {
    if (len == 0 || len == 1.0) { Vector3.copyFrom(v, r); return }
    Vector3.scaleToRef(v, 1.0 / len, r)
  }
  static normalizeToRef(v: Vector3, r: Vector3): void { Vector3.normalizeFromLengthToRef(v, Vector3.length(v), r) }
  static normalize(v: Vector3): Vector3 { const r = Vector3.Zero(); Vector3.normalizeToRef(v, r); return r }
  static distanceSquared(a: Vector3, b: Vector3): f64 { const x = a.x - b.x, y = a.y - b.y, z = a.z - b.z; return x * x + y * y + z * z }
  static distance(a: Vector3, b: Vector3): f64 { return Math.sqrt(Vector3.distanceSquared(a, b)) }
  static lerp(a: Vector3, b: Vector3, t: f64): Vector3 { return Vector3.create(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t) }
  static rotateToRef(v: Vector3, q: Quaternion, r: Vector3): void {
    const x = v.x, y = v.y, z = v.z
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w
    const ix = qw * x + qy * z - qz * y
    const iy = qw * y + qz * x - qx * z
    const iz = qw * z + qx * y - qy * x
    const iw = -qx * x - qy * y - qz * z
    r.x = ix * qw + iw * -qx + iy * -qz - iz * -qy
    r.y = iy * qw + iw * -qy + iz * -qx - ix * -qz
    r.z = iz * qw + iw * -qz + ix * -qy - iy * -qx
  }
  static rotate(v: Vector3, q: Quaternion): Vector3 { const r = Vector3.Zero(); Vector3.rotateToRef(v, q, r); return r }
  static equals(a: Vector3, b: Vector3): bool { return a.x == b.x && a.y == b.y && a.z == b.z }
}

export class Quaternion {
  x: f64 = 0
  y: f64 = 0
  z: f64 = 0
  w: f64 = 1
  static create(x: f64 = 0, y: f64 = 0, z: f64 = 0, w: f64 = 1): Quaternion { const r = new Quaternion(); r.x = x; r.y = y; r.z = z; r.w = w; return r }
  static Identity(): Quaternion { return Quaternion.create(0, 0, 0, 1) }
  static fromRotationYawPitchRollToRef(yaw: f64, pitch: f64, roll: f64, r: Quaternion): void {
    const hp = pitch * 0.5, hy = yaw * 0.5, hr = roll * 0.5
    const c1 = Math.cos(hp), c2 = Math.cos(hy), c3 = Math.cos(hr)
    const s1 = Math.sin(hp), s2 = Math.sin(hy), s3 = Math.sin(hr)
    r.x = c2 * s1 * c3 + s2 * c1 * s3
    r.y = s2 * c1 * c3 - c2 * s1 * s3
    r.z = c2 * c1 * s3 - s2 * s1 * c3
    r.w = c2 * c1 * c3 + s2 * s1 * s3
  }
  static fromRotationYawPitchRoll(yaw: f64, pitch: f64, roll: f64): Quaternion { const r = Quaternion.Identity(); Quaternion.fromRotationYawPitchRollToRef(yaw, pitch, roll, r); return r }
  static fromEulerDegrees(x: f64, y: f64, z: f64): Quaternion { return Quaternion.fromRotationYawPitchRoll(y * DEG2RAD, x * DEG2RAD, z * DEG2RAD) }
  static multiply(a: Quaternion, b: Quaternion): Quaternion {
    return Quaternion.create(
      a.x * b.w + a.y * b.z - a.z * b.y + a.w * b.x,
      -a.x * b.z + a.y * b.w + a.z * b.x + a.w * b.y,
      a.x * b.y - a.y * b.x + a.z * b.w + a.w * b.z,
      -a.x * b.x - a.y * b.y - a.z * b.z + a.w * b.w)
  }
}

export function radToDeg(r: f64): f64 { return r * RAD2DEG }
