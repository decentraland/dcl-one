const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Glide facing v2: replay every glide of a free-play trace through movement-scene variants on the track world and
// report how far the avatar's yaw trails the velocity heading.
//   harness/node_modules/.bin/tsx glide-facing/v2/sim-glide.ts <run> [--var name=sceneDir@CONST:v,...]... [--dump <glide#>:<step>:<var>]
// Window per glide: from the last grounded frame before the jump that opens it to 0.4 s after it closes; the trace's
// own dispatch/reply schedule, yzm5 behaviour on. Metrics over frames the trace glides and the sim is airborne.
import { trackWorld, Body, type V3 } from '../../scenarios-free/sim3d/geo3.ts';
import { GeoScene3 } from '../../scenarios-free/sim3d/scene3.ts';
import { bundleScene } from '../../harness/lib/scene.ts';
import { traceSchedule } from '../../harness/candidates/scratch-tools/trace-sched.ts';
import * as fs from 'node:fs';

const HEAD = REPO + '/rendering/bevy-explorer/source/movement-scene/src';
const a = process.argv.slice(2);
const run = a[0];
const vars: { name: string; dir: string; consts: Record<string, number> }[] = [];
for (let i = 0; i < a.length; i++) if (a[i] === '--var') {
  const s = a[i + 1];
  const eq = s.indexOf('=');
  const name = eq < 0 ? s : s.slice(0, eq);
  const [dir, cs] = (eq < 0 ? '' : s.slice(eq + 1)).split('@');
  vars.push({ name, dir: dir || HEAD, consts: Object.fromEntries((cs || '').split(',').filter(Boolean).map((kv) => { const [n, v] = kv.split(':'); return [n, +v]; })) });
}
if (!vars.length) vars.push({ name: 'head', dir: HEAD, consts: {} });
const dumpArg = (() => { const i = a.indexOf('--dump'); return i >= 0 ? a[i + 1].split(':') : null; })();
(globalThis as any).__explorerConfigurations = { avatarMovementAssist: 'slopeLimit,snap,step' };

const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
const sgn = (v: number) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const T = fs.readFileSync(`${LAB}/night/feel/out/${run}/play.jsonl`, 'utf8').split('\n')
  .filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));

// glide windows
const wins: { t0: number; t1: number; g0: number; g1: number }[] = [];
for (let i = 1; i < T.length; i++) {
  if (T[i].extra.locomotion.glide === 'gliding' && T[i - 1].extra.locomotion.glide !== 'gliding') {
    let j = i; while (j > 0 && !T[j].grounded) j--;
    let k = i; while (k < T.length - 1 && T[k].extra.locomotion.glide === 'gliding') k++;
    const g1 = T[k].t; let e = k; while (e < T.length - 1 && T[e].t < g1 + 0.4) e++;
    if (wins.length && T[j].t < wins[wins.length - 1].t1) { wins[wins.length - 1].t1 = T[e].t; wins[wins.length - 1].g1 = g1; continue; }
    wins.push({ t0: T[Math.max(0, j - 3)].t, t1: T[e].t, g0: T[i].t, g1 });
  }
}

const codes = new Map<string, string>();
for (const v of vars) codes.set(v.name, (await bundleScene(v.dir, { constants: v.consts })) + '\n;globalThis.__sceneExports = module.exports;');

function sim(code: string, t0: number, t1: number) {
  const i0 = T.findIndex((f) => f.t >= t0 - 1e-6);
  let i1 = i0; while (i1 + 1 < T.length && T[i1 + 1].t <= t1 + 1e-6) i1++;
  const W = T.slice(i0, i1 + 1);
  const sched = traceSchedule(W);
  const world = trackWorld();
  const origLog = console.log; console.log = () => {};
  const inst = new GeoScene3(code, {});
  inst.world = world;
  const spawn = W[0].pos as V3;
  inst.cameraYaw = W[0].extra.cam.yaw; inst.playerYaw = W[0].yaw_avatar;
  const body = new Body(world, spawn);
  const sent = { x: spawn[0], y: spawn[1], z: spawn[2] };
  let applied: V3 = [0, 0, 0];
  let periodVel: any, periodAct: any, lastStart = -1, clock = 0, k = 0, tilt = 0;
  const pending = new Map<number, any>();
  const out: any[] = [];
  for (let i = 0; i < W.length; i++) {
    const f = W[i];
    const start = clock; clock += f.dt;
    const inp = { fwd: sgn(f.in.fwd), right: sgn(f.in.right), walk: !!f.in.walk, sprint: !!f.in.sprint, jump: !!f.in.jump };
    const late = pending.get(i);
    while (k < sched.d.length && sched.d[k] <= i) {
      const sdt = lastStart < 0 ? f.dt : start - lastStart;
      lastStart = start;
      const p = body.pos;
      sent.x = p[0]; sent.y = p[1]; sent.z = p[2];
      inst.playerPos = { ...sent }; inst.rayPos = { x: p[0], y: p[1], z: p[2] };
      inst.cameraYaw = f.extra.cam.yaw; inst.input = inp;
      inst.info = { stepTime: f.dt, previousStepTime: sdt, requestedVelocity: periodVel && { ...periodVel }, actualVelocity: periodAct && { ...periodAct } } as any;
      const yawNow = inst.playerYaw;
      if (late) inst.playerYaw = -late.orientation;
      { const r: any = inst.tick(sdt); r.tiltRoll = -(globalThis as any).__sceneExports.index.glideTilt; pending.set(sched.r[k], r); }
      inst.playerYaw = yawNow;
      k++;
    }
    const rep = pending.get(i);
    if (rep) { applied = [rep.velocity.x, rep.velocity.y, rep.velocity.z]; inst.playerYaw = -rep.orientation; tilt = rep.tiltRoll; pending.delete(i); }
    const act = body.move(applied, f.dt);
    if (applied.every((x) => x === 0)) { periodVel = undefined; periodAct = undefined; }
    else { periodVel = { x: applied[0], y: applied[1], z: applied[2] }; periodAct = { x: act[0], y: act[1], z: act[2] }; }
    const hs = Math.hypot(applied[0], applied[2]);
    const hv = hs > 0.5 ? Math.atan2(applied[0], applied[2]) * 180 / Math.PI : NaN;
    const keys = inp.fwd || inp.right ? wrap(f.extra.cam.yaw + Math.atan2(inp.right, inp.fwd) * 180 / Math.PI) : NaN;
    out.push({ t: f.t, yaw: wrap(inst.playerYaw), hv, hs, keys, glide: f.extra.locomotion.glide, tyaw: f.yaw_avatar, tilt, y: body.pos[1] });
  }
  console.log = origLog;
  return out;
}

function metrics(out: any[]) {
  const G = out.filter((o) => o.glide === 'gliding' && o.y > 0.05);
  const lag = G.filter((o) => !isNaN(o.hv)).map((o) => Math.abs(wrap(o.yaw - o.hv)));
  const lagK = G.filter((o) => !isNaN(o.keys)).map((o) => Math.abs(wrap(o.yaw - o.keys)));
  let revs = 0, pd = 0, yawTurn = 0, velTurn = 0, maxStep = 0, big = 0, tiltAgree = 0, tiltN = 0, tiltSum = 0, tiltMax = 0;
  for (let j = 1; j < G.length; j++) {
    const d = wrap(G[j].yaw - G[j - 1].yaw); yawTurn += d; maxStep = Math.max(maxStep, Math.abs(d)); if (Math.abs(d) > 20) big++;
    if (!isNaN(G[j].hv) && !isNaN(G[j - 1].hv)) velTurn += wrap(G[j].hv - G[j - 1].hv);
    if (Math.abs(d) > 0.5) { if (pd && Math.sign(d) !== Math.sign(pd)) revs++; pd = d; }
  }
  // bank against the course's own turn over 6 frames: share of frames (course turning over 90 deg/s, bank over 3 deg)
  // whose bank sign is the one that leans into the turn (tiltRoll negative while the heading increases)
  for (let j = 6; j < G.length; j++) {
    tiltSum += Math.abs(G[j].tilt); tiltMax = Math.max(tiltMax, Math.abs(G[j].tilt));
    if (isNaN(G[j].hv) || isNaN(G[j - 6].hv)) continue;
    const rate = wrap(G[j].hv - G[j - 6].hv) / (G[j].t - G[j - 6].t);
    if (Math.abs(rate) < 90 || Math.abs(G[j].tilt) < 3) continue;
    tiltN++; if (Math.sign(G[j].tilt) === -Math.sign(rate)) tiltAgree++;
  }
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / Math.max(1, x.length);
  return {
    n: G.length, lagMean: mean(lag), lagMax: Math.max(0, ...lag), over90: lag.filter((x) => x > 90).length, over120: lag.filter((x) => x > 120).length,
    keysMean: mean(lagK), revs, maxStep, big, yawTurn, velTurn, tiltMean: tiltSum / Math.max(1, G.length - 6), tiltMax, tiltAgree: tiltN ? tiltAgree / tiltN : NaN,
  };
}

const f0 = (x: number) => x.toFixed(0);
wins.forEach((w, gi) => {
  console.log(`${run} glide #${gi} ${w.g0.toFixed(2)}-${w.g1.toFixed(2)} (window ${w.t0.toFixed(2)}-${w.t1.toFixed(2)})`);
  for (const v of vars) {
    const out = sim(codes.get(v.name)!, w.t0, w.t1);
    const m = metrics(out);
    console.log(`  ${v.name.padEnd(10)} frames ${String(m.n).padStart(3)} | yaw-vel mean ${f0(m.lagMean).padStart(3)} max ${f0(m.lagMax).padStart(3)} >90 ${String(m.over90).padStart(3)} >120 ${String(m.over120).padStart(3)} | yaw-keys mean ${f0(m.keysMean).padStart(3)} | rev ${String(m.revs).padStart(2)} | step max ${m.maxStep.toFixed(1).padStart(4)} >20 ${m.big} | turn yaw ${f0(m.yawTurn).padStart(5)} vel ${f0(m.velTurn).padStart(5)} | tilt mean ${m.tiltMean.toFixed(1)} max ${m.tiltMax.toFixed(1)} into-turn ${(m.tiltAgree * 100).toFixed(0)}%`);
    if (dumpArg && +dumpArg[0] === gi && dumpArg[2] === v.name) for (let j = 0; j < out.length; j += +dumpArg[1]) {
      const o = out[j];
      console.log('   ', o.t.toFixed(2), o.glide.padEnd(8), 'yaw', f0(o.yaw).padStart(5), 'vel', (isNaN(o.hv) ? '-' : f0(o.hv)).padStart(5), 'hs', o.hs.toFixed(1), 'keys', (isNaN(o.keys) ? '-' : f0(o.keys)).padStart(5),
        'yaw-vel', (isNaN(o.hv) ? '-' : f0(wrap(o.yaw - o.hv))).padStart(5), '| trace', f0(o.tyaw).padStart(5), 'tilt', o.tilt.toFixed(1).padStart(5), 'y', o.y.toFixed(2));
    }
  }
});
