const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Frame-by-frame driver shared by sim3.ts and make.ts: the movement scene (GeoScene3) and the engine's movement (Body)
// on a 3D world, with a dispatch/reply schedule.
import { bundleScene } from '../../harness/lib/scene.ts';
import { GeoScene3 } from './scene3.ts';
import { Body, type V3, type World3 } from './geo3.ts';

export const NO = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };
export type Inp = typeof NO;
export interface Frame { t: number; dt: number; inp: Inp; cam: number; lead: boolean }
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
let code = '';
export async function loadScene(dir = REPO + '/rendering/bevy-explorer/source/movement-scene/src') {
  (globalThis as any).__explorerConfigurations = { avatarMovementAssist: 'slopeLimit,snap,step' };
  code = await bundleScene(dir);
}

/** One run over frames with a reply schedule; returns per-frame output. */
export function runFrames(world: World3, frames: Frame[], sched: { d: number[]; r: number[] }, spawn: V3, spawnYaw: number, settle: number) {
  const inst = new GeoScene3(code, {});
  inst.world = world;
  inst.cameraYaw = spawnYaw; inst.playerYaw = spawnYaw;
  const body = new Body(world, spawn);
  const sent = { x: spawn[0], y: spawn[1], z: spawn[2] };
  let sentYaw = inst.playerYaw;
  let applied: V3 = [0, 0, 0];
  let periodVel: any, periodAct: any;
  let lastDispatchStart = -1;
  const dispatch = (dt: number, sdt: number, inp: Inp, cam: number) => {
    const p = body.pos;
    const dx = p[0] - sent.x, dy = p[1] - sent.y, dz = p[2] - sent.z;
    if (dx * dx + dy * dy + dz * dz > 0.0001 || Math.abs(inst.playerYaw - sentYaw) * Math.PI / 180 > 0.0001) { sent.x = p[0]; sent.y = p[1]; sent.z = p[2]; sentYaw = inst.playerYaw; }
    inst.playerPos = { ...sent };
    inst.rayPos = { x: p[0], y: p[1], z: p[2] };
    inst.cameraYaw = cam;
    inst.input = inp;
    inst.info = { stepTime: dt, previousStepTime: sdt, requestedVelocity: periodVel && { ...periodVel }, actualVelocity: periodAct && { ...periodAct } };
    return inst.tick(sdt);
  };
  const physics = (dt: number) => {
    const a = body.move(applied, dt);
    if (applied[0] === 0 && applied[1] === 0 && applied[2] === 0) { periodVel = undefined; periodAct = undefined; }
    else { periodVel = { x: applied[0], y: applied[1], z: applied[2] }; periodAct = { x: a[0], y: a[1], z: a[2] }; }
  };
  // settle: a reply every frame, no input, at the window's mean frame time
  const meanDt = frames.reduce((s, f) => s + f.dt, 0) / frames.length;
  for (let st = 0; st < settle - 1e-9; st += meanDt) {
    const rep = dispatch(meanDt, meanDt, NO, spawnYaw);
    applied = [rep.velocity.x, rep.velocity.y, rep.velocity.z]; inst.playerYaw = -rep.orientation;
    physics(meanDt);
  }
  const pending = new Map<number, any>();
  const out: any[] = [];
  let k = 0, clock = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const start = clock; clock += f.dt;
    while (k < sched.d.length && sched.d[k] <= i) {
      const sdt = lastDispatchStart < 0 ? meanDt : start - lastDispatchStart;
      lastDispatchStart = start;
      pending.set(sched.r[k], dispatch(f.dt, sdt, f.inp, f.cam));
      k++;
    }
    const rep = pending.get(i);
    if (rep) { applied = [rep.velocity.x, rep.velocity.y, rep.velocity.z]; inst.playerYaw = -rep.orientation; pending.delete(i); }
    physics(f.dt);
    out.push({ t: r4(f.t), lead: f.lead, pos: body.pos.map(r4), vel: applied.map(r4), grounded: body.ground <= 0.05, ground: r4(body.ground) });
  }
  return out;
}

