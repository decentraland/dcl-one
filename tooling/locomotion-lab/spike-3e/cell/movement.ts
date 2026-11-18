// Creator code: a Unity-Explorer-like movement step, written in the TypeScript subset
// AssemblyScript accepts (`number` is f64 here). Called synchronously every fixed tick.
import { MoveInput, MoveOutput, input, output, moveTowardsAngle } from "./sdk";

function onFixedTick(i: MoveInput, o: MoveOutput): void {
  // input in camera space
  let ax = i.axisX, az = i.axisZ;
  let len = Math.sqrt(ax * ax + az * az);
  if (len > 1) { ax /= len; az /= len; len = 1; }
  const s = Math.sin(i.cameraYaw), c = Math.cos(i.cameraYaw);
  const dirX = ax * c + az * s;
  const dirZ = -ax * s + az * c;

  const speed = i.run > 0.5 ? i.runSpeed : i.walkSpeed;
  const tx = dirX * speed, tz = dirZ * speed;

  // MoveTowards on the horizontal velocity vector (Unity Vector3.MoveTowards)
  const rate = i.grounded > 0.5 ? (len > 0.001 ? i.accel : i.stopDecel) : i.airAccel;
  const maxDelta = rate * i.dt;
  const dx = tx - i.velX, dz = tz - i.velZ;
  const dist = Math.sqrt(dx * dx + dz * dz);
  let vx: number, vz: number;
  if (dist <= maxDelta || dist == 0) { vx = tx; vz = tz; }
  else { vx = i.velX + dx / dist * maxDelta; vz = i.velZ + dz / dist * maxDelta; }

  let vy = i.velY;
  if (i.grounded > 0.5) vy = 0;
  else { vy -= i.gravity * i.dt; if (vy < -50) vy = -50; }

  let yaw = i.yaw;
  if (vx * vx + vz * vz > 0.01) {
    yaw = moveTowardsAngle(yaw, Math.atan2(vx, vz), i.turnDegPerSec * (Math.PI / 180) * i.dt);
  }

  o.velX = vx; o.velY = vy; o.velZ = vz; o.yaw = yaw;
}

export function ioPtr(): usize { return changetype<usize>(input); }
export function step(): void { onFixedTick(input, output); }
