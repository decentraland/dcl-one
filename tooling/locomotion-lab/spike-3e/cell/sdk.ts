// "SDK" side of the movement cell (AssemblyScript). The engine writes inputs into a fixed
// struct in the cell's linear memory, calls step(), and reads the outputs back: no marshalling.
// Layout (f64 slots) is mirrored in web/layout.js.

@unmanaged
export class MoveInput {
  axisX: number = 0;      // 0  strafe input  [-1, 1]
  axisZ: number = 0;      // 1  forward input [-1, 1]
  cameraYaw: number = 0;  // 2  radians
  grounded: number = 0;   // 3  0/1
  run: number = 0;        // 4  0/1
  dt: number = 0;         // 5  fixed delta, s
  velX: number = 0;       // 6  previous velocity
  velY: number = 0;       // 7
  velZ: number = 0;       // 8
  yaw: number = 0;        // 9  previous orientation, radians
  walkSpeed: number = 0;  // 10 params
  runSpeed: number = 0;   // 11
  accel: number = 0;      // 12 m/s^2, grounded with input
  stopDecel: number = 0;  // 13 m/s^2, grounded without input (near-instant stop)
  airAccel: number = 0;   // 14
  gravity: number = 0;    // 15
  turnDegPerSec: number = 0; // 16
  _pad0: number = 0; _pad1: number = 0; _pad2: number = 0; // 17..19
}

@unmanaged
export class MoveOutput {
  velX: number = 0;  // 20
  velY: number = 0;  // 21
  velZ: number = 0;  // 22
  yaw: number = 0;   // 23
}

const IO_BASE = memory.data(24 * 8, 16);
export const input = changetype<MoveInput>(IO_BASE);
export const output = changetype<MoveOutput>(IO_BASE + 20 * 8);

export function moveTowards(current: number, target: number, maxDelta: number): number {
  if (Math.abs(target - current) <= maxDelta) return target;
  return current + (target > current ? maxDelta : -maxDelta);
}

export function deltaAngle(a: number, b: number): number {
  let d = (b - a) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

export function moveTowardsAngle(current: number, target: number, maxDelta: number): number {
  const d = deltaAngle(current, target);
  if (Math.abs(d) <= maxDelta) return target;
  return current + (d > 0 ? maxDelta : -maxDelta);
}
