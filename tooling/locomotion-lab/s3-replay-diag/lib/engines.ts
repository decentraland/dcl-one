// Engine-side drivers: how a frame profile feeds the movement code and integrates position.
import { decodeInput, type FrameInput, type Profile } from '../../harness/lib/profile.ts';
import { SceneInstance, type Overrides, type Reply } from '../../harness/lib/scene.ts';
import type { Series } from '../../harness/lib/metrics.ts';
import { GeoScene } from '../../stairs-slopes/geoscene.ts';
import { move } from '../../stairs-slopes/geo.ts';
import { flatWorld } from '../../ledge-wall/worlds.ts';
const GEO = !!process.env.S3_GEO;
const GEO_SX = +(process.env.S3_GEO_SX ?? -1), GEO_SZ = +(process.env.S3_GEO_SZ ?? 1);
const FLAT = flatWorld();

export interface RunOut {
  series: Series;
  vreq: number[]; // per-frame velocity requested/applied by the movement code, interleaved x,z
  ticks: number;  // movement-code ticks run during the recorded frames
  y?: number[];   // scene modes: height after each frame (flat ground at 0)
  vy?: number[];  // bevy mode: vertical velocity applied over each frame
  anim?: string[]; // bevy mode: animation src of the reply applied over each frame
}

type V3 = { x: number; y: number; z: number };
const ZERO: V3 = { x: 0, y: 0, z: 0 };
const isZero = (v: V3) => v.x === 0 && v.y === 0 && v.z === 0;
const NO_INPUT: FrameInput = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };
const WARMUP_TICKS = 60;

function newSeries(): Series {
  return { t: [], dt: [], x: [], z: [], vx: [], vz: [], held: [], fwd: [] };
}

function settle(inst: SceneInstance, dt: number, sdt = dt) {
  inst.input = NO_INPUT;
  for (let k = 0; k < WARMUP_TICKS; k++) {
    inst.info = { stepTime: dt, previousStepTime: sdt };
    const r = inst.tick(sdt);
    inst.playerYaw = -r.orientation;
    if (Math.hypot(r.velocity.x, r.velocity.z) > 1e-6) throw new Error('scene moves without input during settle');
  }
}

/**
 * Bevy pipeline, replayed on a Bevy profile's own scene-tick schedule (or, with `everyFrame`, as if
 * the scene answered every frame in the frame it was sent).
 * Per frame i (crates/user_input/src/avatar_movement.rs):
 *  - Update/Init  broadcast_movement_info: stepTime = dt_i, previousStepTime = engine time since the
 *                 previous dispatch (MovementPeriod), requested/actual = the velocity applied last frame
 *                 (None when it was zero);
 *  - scene loop   dispatch (frames listed in the profile) with frame i's consumed input; the reply is
 *                 picked up on its reply frame (scene_tick); otherwise the last reply is held (L3);
 *  - PostUpdate   apply_movement: pos += v * dt_i, y clamped >= 0; accumulate the period.
 */
export function runBevy(code: string, ov: Overrides, p: Profile, everyFrame = false): RunOut {
  const input = decodeInput(p);
  const inst = GEO ? new GeoScene(code, ov) : new SceneInstance(code, ov);
  if (GEO) (inst as any).world = FLAT;
  inst.cameraYaw = p.camera_yaw + (GEO ? 90 : 0);
  if (GEO) inst.playerYaw = inst.cameraYaw;
  // optional ledge (harness/dj.ts): the ground is ledge.h within ledge.r of the start, 0 beyond; unset = flat plane
  const ledge = (p as any).ledge as { h: number; r: number } | undefined;
  const groundAt = (x: number, z: number) => (ledge && Math.hypot(x, z) < ledge.r ? ledge.h : 0);
  if (ledge) { inst.groundAt = groundAt; inst.playerPos = { x: 0, y: ledge.h, z: 0 }; }
  const meanDt = p.dt.reduce((a, b) => a + b, 0) / p.n;
  // optional: settle frames of settle_dt, ticks spaced settle_sdt apart (a real client's pre-run timing, which a
  // scene's smoothed clock state carries into the run); unset = unchanged
  settle(inst, (p as any).settle_dt ?? meanDt, (p as any).settle_sdt ?? meanDt);
  if (p.pre_phase) {
    // one more no-input tick, longer by pre_phase: shifts the scene's step accumulators only
    inst.input = NO_INPUT;
    inst.info = { stepTime: meanDt, previousStepTime: meanDt + p.pre_phase };
    inst.tick(meanDt + p.pre_phase);
  }

  let d: number[], r: number[], sdt: (number | null)[];
  if (everyFrame) {
    d = []; r = []; sdt = [];
    for (let i = 0; i < p.n; i++) { d.push(i); r.push(i); sdt.push(i === 0 ? p.first_sdt?.value ?? p.dt[0] : p.dt[i - 1]); }
  } else {
    ({ d, r, sdt } = p.ticks!);
  }

  const ys: number[] = [];
  const vys: number[] = [];
  const anims: string[] = [];
  let anim = '';
  const pending = new Map<number, Reply>();
  for (let k = 0; k < d.length; k++) {
    if (d[k] >= 0) continue; // dispatched before t=0 without input: one more settle tick
    inst.input = NO_INPUT;
    inst.info = { stepTime: meanDt, previousStepTime: meanDt };
    pending.set(r[k], inst.tick(meanDt));
  }

  const out = newSeries();
  const vreq: number[] = [];
  const REST = +(process.env.GROUND_REST ?? 0);
  const pos: V3 = { x: 0, y: (ledge ? ledge.h : 0) + REST, z: 0 };
  let applied: V3 = { ...ZERO };
  let periodVel: V3 | undefined = undefined;
  // actualVelocity: the displacement over the last frame / its dt, after the ground stop, as apply_movement reports
  // it (crates/user_input/src/avatar_movement.rs). It differs from the requested velocity only on a frame the
  // ground stopped (flat plane: the y >= 0 clamp). Before 2026-11-16 the harness passed the requested velocity.
  let periodAct: V3 | undefined = undefined;
  // The player Transform a scene reads is the last one the engine sent: scene_runner (crates/scene_runner/src/lib.rs,
  // "delta-check against the last transform we sent") sends it only when the avatar moved more than 1 cm
  // (length_squared > 0.0001) or turned more than 0.0001 rad since the last send. Casts parented to the player start
  // from the avatar itself (rayPos). Added 2026-11-16 (S3-investigation.txt step 4); profile.exact_transform = the
  // previous behaviour (the current position every dispatch).
  const sent: V3 = { ...pos };
  let sentYaw = inst.playerYaw;
  let k = d.findIndex((x) => x >= 0);
  let ticks = 0;
  let t = 0;
  for (let i = 0; i < p.n; i++) {
    const dt = p.dt[i];
    t += i === 0 ? 0 : dt;
    while (k >= 0 && k < d.length && d[k] === i) {
      const dx = pos.x - sent.x, dy = pos.y - sent.y, dz = pos.z - sent.z;
      if ((p as any).exact_transform || dx * dx + dy * dy + dz * dz > 0.0001
        || Math.abs(inst.playerYaw - sentYaw) * Math.PI / 180 > 0.0001) {
        sent.x = pos.x; sent.y = pos.y; sent.z = pos.z; sentYaw = inst.playerYaw;
      }
      inst.playerPos = { ...sent };
      inst.rayPos = { ...pos };
      inst.input = input[i];
      inst.info = {
        stepTime: dt,
        previousStepTime: sdt[k]!,
        requestedVelocity: periodVel && { ...periodVel },
        actualVelocity: periodAct && { ...periodAct },
      };
      pending.set(r[k], inst.tick(sdt[k]!));
      ticks++;
      k++;
    }
    const rep = pending.get(i);
    if (rep) {
      applied = { ...rep.velocity };
      anim = rep.anim;
      inst.playerYaw = -rep.orientation;
      pending.delete(i);
    }
    if (!isZero(applied)) {
      const y0 = pos.y;
      if (GEO) { const [nx, ny] = move(FLAT, [pos.x, pos.y], [applied.x, applied.y], dt); pos.x = nx; pos.y = ny; pos.z += applied.z * dt; }
      else { pos.x += applied.x * dt; pos.y += applied.y * dt; pos.z += applied.z * dt;
      pos.y = Math.max(pos.y, (ledge ? groundAt(pos.x, pos.z) : 0) + REST); }
      // optional flat ceiling for the feet (S3-investigation ceiling check); unset = unchanged
      if ((p as any).ceiling != null) pos.y = Math.min(pos.y, (p as any).ceiling);
      periodVel = { ...applied };
      periodAct = { x: applied.x, y: dt > 0 ? (pos.y - y0) / dt : applied.y, z: applied.z };
    } else {
      periodVel = undefined;
      periodAct = undefined;
    }
    out.t.push(t); out.dt.push(dt); out.x.push(pos.x); out.z.push(pos.z);
    out.vx.push(applied.x); out.vz.push(applied.z);
    out.held.push(!!(input[i].fwd || input[i].right)); out.fwd.push(input[i].fwd);
    if (GEO) vreq.push(GEO_SX * applied.z, GEO_SZ * applied.x); else vreq.push(applied.x, applied.z);
    ys.push(pos.y);
    vys.push(applied.y);
    anims.push(anim);
  }
  return { series: out, vreq, ticks, y: ys, vy: vys, anim: anims };
}

function fixedSteps(p: Profile, phase: number, step = 0.02): number[] {
  let acc = phase * step;
  return p.dt.map((dt, i) => {
    if (i > 0) acc += dt; // frame 0's dt elapsed before t=0
    let n = 0;
    while (acc >= step - 1e-12) { acc -= step; n++; }
    return n;
  });
}

/**
 * Option "scene50": the same movement-scene code, run synchronously by the engine on a fixed 50 Hz
 * step (no scene latency, no missed answers, dt = 0.02 always); position += latest velocity * frame dt.
 */
export function runScene50(code: string, ov: Overrides, p: Profile, phase: number): RunOut {
  const input = decodeInput(p);
  const inst = new SceneInstance(code, ov);
  inst.cameraYaw = p.camera_yaw;
  settle(inst, 0.02);
  const ys: number[] = [];
  const steps = fixedSteps(p, phase);
  const out = newSeries();
  const vreq: number[] = [];
  const pos: V3 = { x: 0, y: 0, z: 0 };
  let applied: V3 = { ...ZERO };
  let ticks = 0;
  let t = 0;
  for (let i = 0; i < p.n; i++) {
    const dt = p.dt[i];
    t += i === 0 ? 0 : dt;
    for (let s = 0; s < steps[i]; s++) {
      inst.playerPos = { ...pos };
      inst.input = input[i];
      const last = isZero(applied) ? undefined : { ...applied };
      inst.info = { stepTime: 0.02, previousStepTime: 0.02, requestedVelocity: last, actualVelocity: last && { ...last } };
      const rep = inst.tick(0.02);
      applied = { ...rep.velocity };
      inst.playerYaw = -rep.orientation;
      ticks++;
    }
    pos.x += applied.x * dt; pos.y = Math.max(0, pos.y + applied.y * dt); pos.z += applied.z * dt;
    out.t.push(t); out.dt.push(dt); out.x.push(pos.x); out.z.push(pos.z);
    out.vx.push(applied.x); out.vz.push(applied.z);
    out.held.push(!!(input[i].fwd || input[i].right)); out.fwd.push(input[i].fwd);
    vreq.push(applied.x, applied.z);
    ys.push(pos.y);
  }
  return { series: out, vreq, ticks, y: ys };
}

// ---------------------------------------------------------------- Unity model (option 2)
// Port of research/sim_models.py unity_run (unity-explorer CharacterMotion): per camera-relative
// axis, held -> sign flip + MoveTowards(target, accel*dt); released -> SmoothDamp(StopTimeSec = 0);
// accel = Lerp(20, 25, curve(weight)), weight MoveTowards 1/0.5 s; magnitude clamped to the limit.
export const UNITY = { walk: 1.5, jog: 8.0, run: 10.0, acc: 20.0, maxacc: 25.0, accTime: 0.5, stopTime: 0.0 };

const curve = (w: number) => {
  if (w <= 0.1) return 0;
  if (w >= 0.9) return 1;
  const s = (w - 0.1) / 0.8;
  return s * s * (3 - 2 * s);
};
const moveTowards = (c: number, t: number, d: number) => (Math.abs(t - c) <= d ? t : c + Math.sign(t - c) * d);
function smoothDamp(current: number, target: number, vel: number, smoothTime: number, dt: number): [number, number] {
  smoothTime = Math.max(0.0001, smoothTime);
  const omega = 2 / smoothTime;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const originalTo = target;
  target = current - change;
  const temp = (vel + omega * change) * dt;
  vel = (vel - omega * temp) * exp;
  let out = target + (change + temp) * exp;
  if ((originalTo - current > 0) === (out > originalTo)) {
    out = originalTo;
    vel = (out - originalTo) / dt;
  }
  return [out, vel];
}

/**
 * Option 2: the Unity model as an engine-side fixed 50 Hz integrator.
 * `steps`: fixed steps per frame (Unity profiles: recorded; Bevy profiles: from dt and a phase).
 * `inputLag`: 1 = Unity order (input read in Update, used by the next frame's fixed steps);
 *             0 = Bevy order (PreUpdate input, then RunFixedMainLoop, in the same frame).
 */
export function runUnity50(p: Profile, steps: number[], inputLag: number, U = UNITY): RunOut {
  const input = decodeInput(p);
  const out = newSeries();
  const vreq: number[] = [];
  let X = 0, Z = 0, Xd = 0, Zd = 0, w = 0;
  let vel = { x: 0, z: 0 };
  const pos = { x: 0, z: 0 };
  let ticks = 0;
  let t = 0;
  for (let i = 0; i < p.n; i++) {
    const dt = p.dt[i];
    t += i === 0 ? 0 : dt;
    const c = i - inputLag >= 0 ? input[i - inputLag] : NO_INPUT;
    for (let s = 0; s < steps[i]; s++) {
      const h = 0.02;
      const moving = !!(c.fwd || c.right);
      const limit = moving ? (c.walk ? U.walk : c.sprint ? U.run : U.jog) : U.walk;
      const yAxis = limit * c.fwd, xAxis = limit * c.right;
      w = moveTowards(w, xAxis || yAxis ? 1 : 0, h / U.accTime);
      const acc = U.acc + (U.maxacc - U.acc) * curve(w);
      if (c.right) { X = Math.abs(X) * Math.sign(xAxis); X = moveTowards(X, xAxis, acc * h); }
      else [X, Xd] = smoothDamp(X, xAxis, Xd, U.stopTime, h);
      if (c.fwd) { Z = Math.abs(Z) * Math.sign(yAxis); Z = moveTowards(Z, yAxis, acc * h); }
      else [Z, Zd] = smoothDamp(Z, yAxis, Zd, U.stopTime, h);
      let vx = X, vz = Z;
      const m = Math.hypot(vx, vz);
      if (m > limit) { vx *= limit / m; vz *= limit / m; }
      vel = { x: vx, z: vz };
      ticks++;
    }
    pos.x += vel.x * dt; pos.z += vel.z * dt;
    out.t.push(t); out.dt.push(dt); out.x.push(pos.x); out.z.push(pos.z);
    out.vx.push(vel.x); out.vz.push(vel.z);
    out.held.push(!!(input[i].fwd || input[i].right)); out.fwd.push(input[i].fwd);
    vreq.push(vel.x, vel.z);
  }
  return { series: out, vreq, ticks };
}

export { fixedSteps };
