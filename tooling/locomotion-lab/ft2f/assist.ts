// ft2f items 3-5: the engine's collide-and-slide with the movement assists (user_input avatar_movement.rs apply_movement),
// on the 2D lane worlds of stairs-slopes/geo.ts. grounded = the feet within PLAYER_GROUND_THRESHOLD of walkable ground
// at the start of the step (the engine's ground height from the previous frame, at the same position).
//  slopeLimit: grounded, a contact too steep to stand on blocks the horizontal move into it (then the usual slide).
//  snap:       grounded, a walkable contact keeps the horizontal move and turns it along the ground (adds vertical);
//              after the sweeps, a step that asked for no rise follows walkable ground down by up to SNAP_DROP plus that
//              ground's slope over the distance moved.
//  step:       grounded, a contact too steep to stand on with a move not rising faster than the steepest walkable slope:
//              up by at most STEP_HEIGHT, on for the rest of the step, down onto walkable ground; kept if it rose.
import { cast, groundHeight, OVERLAP, type P2, type World } from '../stairs-slopes/geo.ts';

export type Assist = { slopeLimit: boolean; snap: boolean; step: boolean };
export const NO_ASSIST: Assist = { slopeLimit: false, snap: false, step: false };
export function parseAssist(s: string | undefined): Assist {
  const k = new Set((s ?? '').split(',').filter(Boolean));
  return { slopeLimit: k.has('slopeLimit'), snap: k.has('snap'), step: k.has('step') };
}

export const COS_GROUND = Math.cos((46.5 * Math.PI) / 180);
export const TAN_GROUND = Math.tan((46.5 * Math.PI) / 180);
export const STEP_HEIGHT = 0.45;
export const SNAP_DROP = 0.15;
const GROUND_THRESHOLD = 0.05;
const MIN_RISE = 1e-3;
// forward distance a step covers at least: from touching a riser's face to resting on its corner within the walkable
// angle, plus a margin
export let STEP_PUSH = +(process.env.STEP_PUSH ?? 0.15);
export const STEP_REACH = 0.3 * (1 - Math.sin((46.5 * Math.PI) / 180)) + 0.01;

// Distance the avatar has pushed against a riser it could not yet step onto (engine: a Local in apply_movement).
let stepPush = 0;
let stepBlocked = false;
export function resetAssist() { stepPush = 0; }

function stepUp(w: World, p: P2, vx: number, time: number, dt: number): { p: P2; t: number } | null {
  const up = cast(w, 'capsule', p, [0, 1], STEP_HEIGHT)[0];
  const lift = up ? Math.max(0, up.t - OVERLAP) : STEP_HEIGHT;
  if (lift <= MIN_RISE) return null;
  const p1: P2 = [p[0], p[1] + lift];
  // on at least as far as puts the centre over the tread (a capsule resting on the riser's corner stands on it)
  // a move slower than STEP_REACH a frame pushes against the riser until it has covered it (the step then takes it
  // there at once)
  if (Math.abs(vx) * dt < STEP_REACH && Math.abs(vx) * time + stepPush < STEP_PUSH) { stepPush += Math.abs(vx) * time; stepBlocked = true; return null; }
  const reach = Math.max(time, STEP_REACH / Math.abs(vx));
  const fw = cast(w, 'capsule', p1, [vx, 0], reach)[0];
  const tf = fw ? fw.t : reach;
  if (Math.abs(vx) * tf < 1e-4) return null;
  const p2: P2 = [p1[0] + vx * tf + (fw ? fw.n[0] * OVERLAP : 0), p1[1]];
  const dn = cast(w, 'capsule', p2, [0, -1], lift)[0];
  if (!dn || dn.n[1] < COS_GROUND) return null;
  const p3: P2 = [p2[0], p2[1] - dn.t + OVERLAP];
  // the riser's top (the contact) no higher than STEP_HEIGHT above where the step started
  if (p3[1] - p[1] <= MIN_RISE || dn.p[1] - p[1] > STEP_HEIGHT + MIN_RISE) return null;
  stepPush = 0;
  return { p: p3, t: Math.min(time, tf) };
}

/** apply_movement with the assists on (x, y) with velocity (vx, vy) over dt; returns the new (x, y). */
export function moveAssist(w: World, pos: P2, v: P2, dt: number, a: Assist): P2 {
  const grounded = groundHeight(w, pos) <= GROUND_THRESHOLD;
  stepBlocked = false;
  let p: P2 = [pos[0], pos[1]], vel: P2 = [v[0], v[1]], time = dt;
  let followed = 0; // the steepest walkable slope the move was turned along
  for (let steps = 0; steps < 60 && time > 1e-10; steps++) {
    let st = time, n: P2 = [0, 0];
    if (Math.hypot(vel[0], vel[1]) > 0) {
      const h = cast(w, 'capsule', p, vel, time)[0];
      if (h) { st = h.t; n = h.n; }
    }
    p = [p[0] + vel[0] * st + n[0] * OVERLAP, p[1] + vel[1] * st + n[1] * OVERLAP];
    time -= st;
    if (n[0] === 0 && n[1] === 0) continue;
    const steep = n[1] < COS_GROUND;
    if (a.step && grounded && steep && vel[0] !== 0 && vel[1] <= Math.abs(vel[0]) * TAN_GROUND) {
      const s = stepUp(w, p, vel[0], time, dt);
      if (s) { p = s.p; time -= s.t; continue; }
    }
    const vn = vel[0] * n[0] + vel[1] * n[1];
    if (a.slopeLimit && grounded && steep && Math.abs(n[0]) > 1e-9) {
      // the horizontal part of the normal: the move into the slope stops as at a wall
      const hx = Math.sign(n[0]);
      vel = [vel[0] - Math.min(0, vel[0] * hx) * hx, vel[1]];
    } else if (a.snap && grounded && !steep && vn < 0) {
      vel = [vel[0], vel[1] - vn / n[1]];
      followed = Math.max(followed, Math.abs(n[0]) / n[1]);
      continue;
    }
    const vn2 = Math.min(0, vel[0] * n[0] + vel[1] * n[1]);
    vel = [vel[0] - vn2 * n[0], vel[1] - vn2 * n[1]];
  }
  // the push only adds up over consecutive steps held at a riser
  if (!stepBlocked) stepPush = 0;
  if (a.snap && grounded && v[1] <= 0) {
    const moved = Math.abs(p[0] - pos[0]);
    const h = cast(w, 'capsule', p, [0, -1], SNAP_DROP + moved * TAN_GROUND)[0];
    // down to the ground the snap finds: SNAP_DROP beyond that ground's own slope over the distance moved
    if (h && h.n[1] >= COS_GROUND && h.t > OVERLAP && h.t <= SNAP_DROP + moved * Math.max(followed, Math.abs(h.n[0]) / h.n[1])) {
      p = [p[0], p[1] - h.t + OVERLAP];
    }
  }
  return p;
}
