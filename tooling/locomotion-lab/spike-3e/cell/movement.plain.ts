// The same Unity-like movement step as cell/movement.ts, in plain TypeScript (scalar
// arguments, module-level outputs) so Porffor, QuickJS-in-wasm and plain JS can all run it.
let outVelY = 0;
let outVelZ = 0;
let outYaw = 0;

function deltaAngle(a: number, b: number): number {
  let d = (b - a) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

export function step(axisX: number, axisZ: number, cameraYaw: number, grounded: number, run: number,
  dt: number, velX: number, velY: number, velZ: number, yaw: number, walkSpeed: number,
  runSpeed: number, accel: number, stopDecel: number, airAccel: number, gravity: number,
  turnDegPerSec: number): number {
  let ax = axisX, az = axisZ;
  let len = Math.sqrt(ax * ax + az * az);
  if (len > 1) { ax /= len; az /= len; len = 1; }
  const s = Math.sin(cameraYaw), c = Math.cos(cameraYaw);
  const dirX = ax * c + az * s;
  const dirZ = -ax * s + az * c;
  const speed = run > 0.5 ? runSpeed : walkSpeed;
  const tx = dirX * speed, tz = dirZ * speed;
  const rate = grounded > 0.5 ? (len > 0.001 ? accel : stopDecel) : airAccel;
  const maxDelta = rate * dt;
  const dx = tx - velX, dz = tz - velZ;
  const dist = Math.sqrt(dx * dx + dz * dz);
  let vx = 0, vz = 0;
  if (dist <= maxDelta || dist == 0) { vx = tx; vz = tz; }
  else { vx = velX + dx / dist * maxDelta; vz = velZ + dz / dist * maxDelta; }
  let vy = velY;
  if (grounded > 0.5) vy = 0;
  else { vy -= gravity * dt; if (vy < -50) vy = -50; }
  let y = yaw;
  if (vx * vx + vz * vz > 0.01) {
    const maxTurn = turnDegPerSec * (Math.PI / 180) * dt;
    const d = deltaAngle(y, Math.atan2(vx, vz));
    if (Math.abs(d) <= maxTurn) y = y + d; else y = y + (d > 0 ? maxTurn : -maxTurn);
  }
  outVelY = vy; outVelZ = vz; outYaw = y;
  return vx;
}
export function getVelY(): number { return outVelY; }
export function getVelZ(): number { return outVelZ; }
export function getYaw(): number { return outYaw; }
