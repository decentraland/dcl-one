const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Glide facing during a spiral (Kata BUG under q79w): replay a free-play window of a trace through the real
// movement-scene source on the track world and print the avatar's yaw against the velocity heading and the keys.
//   harness/node_modules/.bin/tsx glide-facing/sim-spiral.ts <run> <t0> <t1> [--scene <src>] [--sched trace|inframe]
//        [--yzm5 0|1] [--from <t>] [--dump <step>] [--const NAME=v,...] [--spin <frames per 45 deg>]
// --spin n: from --from on, while the trace glides, the keys go round clockwise one 45-degree step every n frames
//         (a synthetic faster spiral; jump held).
// --sched trace: the window's own dispatch/reply schedule (late replies, re-dispatch in the landing frame);
//         inframe: every frame dispatches and its reply lands in that frame.
// --yzm5 1: a dispatch in the frame a late reply lands is sent that reply's yaw (the engine fix); 0: the yaw before
//         that reply (the engine without it).
// Summary (gliding frames only, from --from): |yaw - velocity heading| mean/max, |yaw - keys| mean/max, yaw reversals
// (a step over 0.5 deg against the previous step's sign), total yaw / velocity turn.
import { trackWorld, Body, type V3 } from '../scenarios-free/sim3d/geo3.ts';
import { GeoScene3 } from '../scenarios-free/sim3d/scene3.ts';
import { bundleScene } from '../harness/lib/scene.ts';
import { traceSchedule } from '../harness/candidates/scratch-tools/trace-sched.ts';
import * as fs from 'node:fs';

const a = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : d; };
const [run, t0s, t1s] = a;
const sceneDir = opt('scene', REPO + '/rendering/bevy-explorer/source/movement-scene/src')!;
const schedKind = opt('sched', 'trace')!;
const yzm5 = opt('yzm5', '1') === '1';
const from = +(opt('from', t0s)!);
const dump = opt('dump');
const spin = +(opt('spin', '0')!);
let spinN = 0;
(globalThis as any).__explorerConfigurations = { avatarMovementAssist: 'slopeLimit,snap,step' };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [n, v] = kv.split('='); return [n, +v]; }));
const code = await bundleScene(sceneDir, { constants: consts });

const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
const sgn = (v: number) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const T = fs.readFileSync(`${LAB}/night/feel/out/${run}/play.jsonl`, 'utf8').split('\n')
  .filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
const i0 = T.findIndex((f) => f.t >= +t0s - 1e-6);
let i1 = i0; while (i1 + 1 < T.length && T[i1 + 1].t <= +t1s + 1e-6) i1++;
const W = T.slice(i0, i1 + 1);
const sched = schedKind === 'inframe' ? { d: W.map((_, i) => i), r: W.map((_, i) => i) } : traceSchedule(W);

const world = trackWorld();
const inst = new GeoScene3(code, {});
inst.world = world;
const spawn = W[0].pos as V3;
inst.cameraYaw = W[0].extra.cam.yaw; inst.playerYaw = W[0].yaw_avatar;
const body = new Body(world, spawn);
const sent = { x: spawn[0], y: spawn[1], z: spawn[2] };
let applied: V3 = [0, 0, 0];
let periodVel: any, periodAct: any, lastStart = -1, clock = 0, k = 0;
const pending = new Map<number, any>();
const out: any[] = [];
for (let i = 0; i < W.length; i++) {
  const f = W[i];
  const start = clock; clock += f.dt;
  let inp = { fwd: sgn(f.in.fwd), right: sgn(f.in.right), walk: !!f.in.walk, sprint: !!f.in.sprint, jump: !!f.in.jump };
  if (spin > 0 && f.t >= from - 1e-6 && f.extra.locomotion.glide === 'gliding') {
    const DIRS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
    const [fw, rt] = DIRS[Math.floor(spinN++ / spin) % 8];
    inp = { ...inp, fwd: fw, right: rt, jump: true };
  }
  const late = pending.get(i); // a reply dispatched in an earlier frame that lands in this one
  while (k < sched.d.length && sched.d[k] <= i) {
    const sdt = lastStart < 0 ? f.dt : start - lastStart;
    lastStart = start;
    const p = body.pos;
    sent.x = p[0]; sent.y = p[1]; sent.z = p[2];
    inst.playerPos = { ...sent }; inst.rayPos = { x: p[0], y: p[1], z: p[2] };
    inst.cameraYaw = f.extra.cam.yaw; inst.input = inp;
    inst.info = { stepTime: f.dt, previousStepTime: sdt, requestedVelocity: periodVel && { ...periodVel }, actualVelocity: periodAct && { ...periodAct } } as any;
    const yawNow = inst.playerYaw;
    if (yzm5 && late) inst.playerYaw = -late.orientation;
    pending.set(sched.r[k], inst.tick(sdt));
    inst.playerYaw = yawNow;
    k++;
  }
  const rep = pending.get(i);
  if (rep) { applied = [rep.velocity.x, rep.velocity.y, rep.velocity.z]; inst.playerYaw = -rep.orientation; pending.delete(i); }
  const act = body.move(applied, f.dt);
  if (applied.every((x) => x === 0)) { periodVel = undefined; periodAct = undefined; }
  else { periodVel = { x: applied[0], y: applied[1], z: applied[2] }; periodAct = { x: act[0], y: act[1], z: act[2] }; }
  const hv = Math.hypot(applied[0], applied[2]) > 0.5 ? Math.atan2(applied[0], applied[2]) * 180 / Math.PI : NaN;
  const keys = inp.fwd || inp.right ? wrap(f.extra.cam.yaw + Math.atan2(inp.right, inp.fwd) * 180 / Math.PI) : NaN;
  out.push({ t: f.t, yaw: wrap(inst.playerYaw), hv, keys, glide: f.extra.locomotion.glide, tyaw: f.yaw_avatar, tilt: rep?.tiltRoll, y: body.pos[1] });
}

const G = out.filter((o) => o.t >= from - 1e-6 && o.glide === 'gliding');
const lagV = G.filter((o) => !isNaN(o.hv)).map((o) => Math.abs(wrap(o.yaw - o.hv)));
const lagK = G.filter((o) => !isNaN(o.keys)).map((o) => Math.abs(wrap(o.yaw - o.keys)));
let revs = 0, pd = 0, yawTurn = 0, velTurn = 0, maxStep = 0;
for (let j = 1; j < G.length; j++) {
  const d = wrap(G[j].yaw - G[j - 1].yaw); yawTurn += d; maxStep = Math.max(maxStep, Math.abs(d));
  if (!isNaN(G[j].hv) && !isNaN(G[j - 1].hv)) velTurn += wrap(G[j].hv - G[j - 1].hv);
  if (Math.abs(d) > 0.5) { if (pd && Math.sign(d) !== Math.sign(pd)) revs++; pd = d; }
}
const mean = (x: number[]) => (x.reduce((s, v) => s + v, 0) / Math.max(1, x.length)).toFixed(0);
const max = (x: number[]) => Math.max(...x).toFixed(0);
console.log(`${run} ${t0s}-${t1s} sched ${schedKind} yzm5 ${yzm5 ? 1 : 0} scene ${sceneDir.split(/[\\/]/).slice(-2).join('/')}: gliding frames ${G.length} | |yaw-vel| mean ${mean(lagV)} max ${max(lagV)} | |yaw-keys| mean ${mean(lagK)} max ${max(lagK)} | yaw reversals ${revs} | turn yaw ${yawTurn.toFixed(0)} vel ${velTurn.toFixed(0)} | max yaw step/frame ${maxStep.toFixed(1)}${Object.keys(consts).length ? ' const ' + JSON.stringify(consts) : ''}`);
if (dump) for (let j = 0; j < out.length; j += +dump) {
  const o = out[j];
  if (o.t < from - 1e-6) continue;
  console.log(o.t.toFixed(2), o.glide.padEnd(8), 'yaw', o.yaw.toFixed(0).padStart(5), 'vel', (isNaN(o.hv) ? '-' : o.hv.toFixed(0)).padStart(5), 'keys', (isNaN(o.keys) ? '-' : o.keys.toFixed(0)).padStart(5),
    'yaw-vel', (isNaN(o.hv) ? '-' : wrap(o.yaw - o.hv).toFixed(0)).padStart(5), '| trace yaw', o.tyaw.toFixed(0).padStart(5), 'tilt', o.tilt?.toFixed(1) ?? '-', 'y', o.y.toFixed(2));
}
