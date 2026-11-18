// Shared IO layout (f64 slots) of the movement cell; mirrors cell/sdk.ts.
export const IN_COUNT = 17;   // slots 0..16: inputs and params
export const OUT_BASE = 20;   // slots 20..23: velX, velY, velZ, yaw
export const SLOTS = 24;
export const FIXED_DT = 0.02; // 50 Hz
// params: walkSpeed, runSpeed, accel, stopDecel, airAccel, gravity, turnDegPerSec
export const PARAMS = [2.5, 8.18, 22, 1000, 5, 10, 1040];
