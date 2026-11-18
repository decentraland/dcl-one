// Engine side of the cell contract, shared by every path:
//   step(input, worldObservation, previousState, dt) -> intent + nextState
// * snapshotAt: deterministic input script (one snapshot per frame; catch-up ticks share it).
// * World: stand-in for engine physics, turns the accepted intent into the next observation.
// * fillIo: input + observation + the last accepted state + dt into the IO block.
// * accept: the engine takes intent and next state together, only after the output check (finite,
//   indices in range, clamped); otherwise nothing of the result is used.
// The engine's default controller is the same creator code as plain JS (cell.js, loadJsCell): the
// fallback after any failure, and the per-tick reference the cells are compared against.
import { IO, ST_, STATE_SLOTS, IN_END, OUT_BASE, OUT_END, FIXED_DT, JUMP_SPEED, MODES, GAITS, ANIMS } from "./layout.js";

// input phases, 0.6 s each: move x, move y, sprint, walk
const PHASES = [[0, 1, 0, 0], [0, 1, 1, 0], [0, 0, 0, 0], [0.7, 0.7, 0, 0], [-1, 0, 0, 1], [0, -1, 1, 0], [1, 0, 0, 0], [0.3, 1, 1, 0]];
export const newSnapshot = () => ({ moveX: 0, moveY: 0, camYaw: 0, jump: 0, sprint: 0, walk: 0, jetpack: 0 });
// timedJumps: jump held 0.1 s every 1.3 s, jetpack toggled on at 3 s and off at 5 s of every 7 s.
// Without timed jumps the only press is `jumpNow` (the hitch test presses jump during the stall).
export function snapshotAt(simT, snap, { timedJumps = true, jumpNow = false } = {}) {
  const [mx, my, sprint, walk] = PHASES[Math.floor(simT / 0.6) % PHASES.length];
  snap.moveX = mx; snap.moveY = my; snap.sprint = sprint; snap.walk = walk;
  snap.camYaw = (simT * 30) % 360;
  const j = simT % 7;
  snap.jump = (timedJumps && simT % 1.3 < 0.1) || jumpNow ? 1 : 0;
  snap.jetpack = timedJumps && ((j >= 3 && j < 3.06) || (j >= 5 && j < 5.06)) ? 1 : 0;
  return snap;
}

export class World {
  constructor() { this.pos = [0, 0, 0]; this.vel = [0, 0, 0]; }
  get grounded() { return this.pos[1] <= 1e-9; }
  apply(intent, dt = FIXED_DT) {
    for (let k = 0; k < 3; k++) { this.vel[k] = intent[k]; this.pos[k] += intent[k] * dt; }
    if (this.pos[1] < 0) { this.pos[1] = 0; if (this.vel[1] < 0) this.vel[1] = 0; }
    for (const k of [0, 2]) if (this.pos[k] > 30 || this.pos[k] < -30) this.pos[k] = -Math.sign(this.pos[k]) * 29; // stay near the zones
  }
}

// accepted state (STATE_SLOTS) and intent (vx, vy, vz, yaw, anim)
export const newState = (initial) => Float64Array.from(initial);
export const newIntent = () => new Float64Array(5);

export function fillIo(io, snap, world, state) {
  io[IO.TEST] = 0;
  io[IO.MOVE_X] = snap.moveX; io[IO.MOVE_Y] = snap.moveY; io[IO.CAM_YAW] = snap.camYaw;
  io[IO.JUMP] = snap.jump; io[IO.SPRINT] = snap.sprint; io[IO.WALK] = snap.walk; io[IO.JETPACK] = snap.jetpack;
  for (let k = 0; k < 3; k++) { io[IO.POS + k] = world.pos[k]; io[IO.VEL + k] = world.vel[k]; }
  const g = world.grounded;
  io[IO.GROUNDED] = g ? 1 : 0;
  io[IO.NORMAL] = 0; io[IO.NORMAL + 1] = 1; io[IO.NORMAL + 2] = 0;
  const onPlatform = g && world.pos[0] > 10 && world.pos[0] < 20;
  io[IO.HAS_PLATFORM] = onPlatform ? 1 : 0;
  io[IO.PLATFORM] = 1; io[IO.PLATFORM + 1] = 0; io[IO.PLATFORM + 2] = 0;
  io[IO.ZONE_COUNT] = 2;
  const z = IO.ZONES;
  io.set([0, 5, 0, 5, 2, 30, 1, -4, 0, 3, 3, 0], z); // a boost pad and a water zone
  io[IO.DT] = FIXED_DT;
  io.set(state, IO.PREV);
}

const MAX_SPEED = 50;
const isIndex = (v, n) => Number.isInteger(v) && v >= 0 && v < n;
// Output check. Returns null and writes intent + state when accepted, else the reason (nothing written).
export function accept(io, state, intent, st) {
  for (let k = OUT_BASE; k < OUT_END; k++) if (!Number.isFinite(io[k])) return "non-finite output";
  const n = IO.NEXT;
  if (!isIndex(io[IO.OUT_ANIM], ANIMS.length) || !isIndex(io[n + ST_.MODE], MODES.length) || !isIndex(io[n + ST_.GAIT], GAITS.length)) return "index out of range";
  const cl = (v, lo, hi) => (v < lo ? (st.clamped++, lo) : v > hi ? (st.clamped++, hi) : v);
  for (let k = 0; k < 3; k++) intent[k] = cl(io[IO.OUT_VEL + k], -MAX_SPEED, MAX_SPEED);
  intent[3] = io[IO.OUT_YAW] % 360;
  intent[4] = io[IO.OUT_ANIM];
  for (let k = 0; k < STATE_SLOTS; k++) state[k] = io[n + k];
  for (let k = 0; k < 3; k++) state[ST_.VEL + k] = cl(state[ST_.VEL + k], -MAX_SPEED, MAX_SPEED);
  state[ST_.YAW] %= 360;
  for (const k of [ST_.JUMP_HELD, ST_.JET_HELD, ST_.HAS_GROUNDED_AT]) state[k] = state[k] >= 0.5 ? 1 : 0;
  state[ST_.FUEL] = cl(state[ST_.FUEL], 0, 1e3);
  state[ST_.AIR] = cl(state[ST_.AIR], 0, 1e6);
  return null;
}

// A jump = the jump edge consumed (held flag 0 -> 1), the controller left the ground for the air
// with take-off speed. Read from io before accept().
export function jumped(io) {
  const p = IO.PREV, n = IO.NEXT;
  return io[p + ST_.JUMP_HELD] === 0 && io[n + ST_.JUMP_HELD] !== 0 && io[n + ST_.MODE] === 1 &&
    io[n + ST_.HAS_GROUNDED_AT] === 0 && io[IO.OUT_VEL + 1] >= JUMP_SPEED - 1e-9;
}

// Largest deviation of the cell's outputs from the reference (plain JS, same inputs).
const DISCRETE = new Set([IO.OUT_ANIM, IO.NEXT + ST_.MODE, IO.NEXT + ST_.GAIT, IO.NEXT + ST_.JUMP_HELD, IO.NEXT + ST_.JET_HELD, IO.NEXT + ST_.HAS_GROUNDED_AT]);
export function deviation(io, ref) {
  for (let k = 0; k < IN_END; k++) ref.io[k] = io[k];
  ref.io[IO.TEST] = 0;
  ref.step();
  let cont = 0, discrete = 0;
  for (let k = OUT_BASE; k < OUT_END; k++) {
    const d = Math.abs(io[k] - ref.io[k]);
    if (DISCRETE.has(k)) { if (d !== 0) discrete++; } else if (d > cont) cont = d;
  }
  return { cont, discrete };
}

// The default controller: fills io's outputs from the reference on io's inputs.
export function defaultStep(io, ref) {
  for (let k = 0; k < IN_END; k++) ref.io[k] = io[k];
  ref.io[IO.TEST] = 0;
  ref.step();
  for (let k = OUT_BASE; k < OUT_END; k++) io[k] = ref.io[k];
}
