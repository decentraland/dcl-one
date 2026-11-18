const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Facing of movement-scene variants against the reference facing rule, replayed offline.
//   harness/node_modules/.bin/tsx parity-fixes/tools/yaw.ts --var base=<src> --var A=<src> [--free r3s1,r5-01,...]
//     [--unity <dir>,<dir>] [--sched lag1|inframe|web2] [--win 10] [--json out.json]
// Free runs (night/feel/out/<run>/play.jsonl): the run cut into windows of ~--win s starting on grounded frames, each
// replayed on the track world (scenarios-free/sim3d) with the run's own keys, camera and dispatch/reply schedule.
// Unity traces (*.jsonl in the given dirs): replayed on a flat floor (free-unity: the track) with the trace's keys and
// camera, schedule --sched (lag1: a tick every frame, reply the next frame; web2: a tick every 2nd frame, reply the
// next frame; inframe: reply in its own frame).
// Per variant and frame: yaw_sim (the applied facing), yaw_ref = the reference rule on the sim's own frames (target =
// heading of the applied horizontal velocity while keys are held, kept after release; no turn while stunned; blend
// t = 10 dt per frame), and for Unity traces the trace's own yaw. Buckets by state (stunned / glide phase / ground /
// air, keys or not): p50, p90, max, seconds over 30 and 90 degrees. Also the largest position difference between the
// variants per window (facing-dependent casts can change a path).
import { trackWorld, Body, type V3 } from '../../scenarios-free/sim3d/geo3.ts';
import { GeoScene3 } from '../../scenarios-free/sim3d/scene3.ts';
import { bundleScene } from '../../harness/lib/scene.ts';
import { traceSchedule } from '../../harness/candidates/scratch-tools/trace-sched.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';

const LOCO = LAB;
const a = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : d; };
const vars: { name: string; dir: string }[] = [];
for (let i = 0; i < a.length; i++) if (a[i] === '--var') { const [n, d] = a[i + 1].split('='); vars.push({ name: n, dir: d }); }
const freeRuns = (opt('free', '') || '').split(',').filter(Boolean);
const unityDirs = (opt('unity', '') || '').split(',').filter(Boolean);
const schedMode = opt('sched', 'lag1')!;
const WIN = +(opt('win', '10')!);
const jsonOut = opt('json');
const consts: Record<string, number> = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [n, v] = kv.split(':'); return [n, +v]; }));
(globalThis as any).__explorerConfigurations = { avatarMovementAssist: 'slopeLimit,snap,step' };

const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
const R = Math.PI / 180;
const sgn = (v: number) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const q = (x: number[], p: number) => { if (!x.length) return NaN; const s = [...x].sort((u, v) => u - v); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

const codes = new Map<string, string>();
for (const v of vars) codes.set(v.name, (await bundleScene(v.dir, { constants: consts })) + '\n;globalThis.__sceneExports = module.exports;');
const floorWorld = () => ({ prisms: trackWorld().prisms.filter((p) => p.name === 'floor') });

type Fr = { dt: number; cam: number; inp: { fwd: number; right: number; walk: boolean; sprint: boolean; jump: boolean } };
type Out = { t: number; dt: number; yaw: number; hv: number; keys: boolean; stunned: boolean; glide: string; grounded: boolean; pos: V3 };

// one replay: settle frames (no input, lag1), then the window
function sim(code: string, world: any, spawn: V3, yaw0: number, frames: Fr[], sched: { d: number[]; r: number[] }): Out[] {
  const origLog = console.log;
  const loco = { glide: 'closed', stunned: false, grounded: true };
  console.log = (...m: any[]) => {
    const s = String(m[0]);
    if (s.startsWith('LOCO ')) { const j = JSON.parse(s.slice(5)); loco.glide = j.glide; loco.stunned = j.stunned; loco.grounded = j.grounded; }
  };
  const inst = new GeoScene3(code, {});
  inst.world = world;
  inst.playerYaw = yaw0;
  const body = new Body(world, spawn);
  let applied: V3 = [0, 0, 0];
  let periodVel: any, periodAct: any, lastStart = -1, clock = 0;
  const settle: Fr[] = Array.from({ length: 30 }, () => ({ dt: 1 / 60, cam: frames[0].cam, inp: { fwd: 0, right: 0, walk: false, sprint: false, jump: false } }));
  const all = [...settle, ...frames];
  const S = settle.length;
  const d = [...settle.map((_, i) => i), ...sched.d.map((x) => x + S)];
  const r = [...settle.map((_, i) => i + 1), ...sched.r.map((x) => x + S)];
  const pending = new Map<number, any>();
  const out: Out[] = [];
  let k = 0, t = 0;
  for (let i = 0; i < all.length; i++) {
    const f = all[i];
    const start = clock; clock += f.dt;
    const late = pending.get(i);
    while (k < d.length && d[k] <= i) {
      const sdt = lastStart < 0 ? f.dt : start - lastStart;
      lastStart = start;
      const p = body.pos;
      inst.playerPos = { x: p[0], y: p[1], z: p[2] }; inst.rayPos = { x: p[0], y: p[1], z: p[2] };
      inst.cameraYaw = f.cam; inst.input = f.inp;
      inst.info = { stepTime: f.dt, previousStepTime: sdt, requestedVelocity: periodVel && { ...periodVel }, actualVelocity: periodAct && { ...periodAct } } as any;
      const yawNow = inst.playerYaw;
      if (late) inst.playerYaw = -late.orientation;
      const rep: any = inst.tick(sdt);
      rep.loco = { ...loco };
      if (r[k] <= i) { applied = [rep.velocity.x, rep.velocity.y, rep.velocity.z]; inst.playerYaw = -rep.orientation; }
      else { pending.set(r[k], rep); inst.playerYaw = yawNow; }
      k++;
    }
    const rep = pending.get(i);
    if (rep) { applied = [rep.velocity.x, rep.velocity.y, rep.velocity.z]; inst.playerYaw = -rep.orientation; pending.delete(i); }
    const act = body.move(applied, f.dt);
    if (applied.every((x) => x === 0)) { periodVel = undefined; periodAct = undefined; }
    else { periodVel = { x: applied[0], y: applied[1], z: applied[2] }; periodAct = { x: act[0], y: act[1], z: act[2] }; }
    if (i < S) continue;
    const hs = Math.hypot(applied[0], applied[2]);
    out.push({
      t, dt: f.dt, yaw: wrap(inst.playerYaw), hv: hs > 0.01 ? Math.atan2(applied[0], applied[2]) / R : NaN, keys: !!(f.inp.fwd || f.inp.right),
      stunned: loco.stunned, glide: loco.glide, grounded: body.ground <= 0.05, pos: [...body.pos] as V3,
    });
    t += f.dt;
  }
  console.log = origLog;
  return out;
}

// the reference rule on a replay's own frames
function refYaw(o: Out[], yaw0: number): number[] {
  let yaw = yaw0, look: number | null = null;
  return o.map((f) => {
    if (f.keys && !isNaN(f.hv)) look = f.hv;
    if (look !== null && !f.stunned) {
      const t = Math.min(1, 10 * f.dt), half = wrap(look - yaw) * R / 2;
      yaw = wrap(yaw + 2 * Math.atan2(t * Math.sin(half), 1 - t + t * Math.cos(half)) / R);
    }
    return yaw;
  });
}

const stateOf = (f: { stunned: boolean; glide: string; grounded: boolean; keys: boolean }) =>
  (f.stunned ? 'stunned' : f.glide !== 'closed' ? f.glide : f.grounded ? 'ground' : 'air') + (f.keys ? '+keys' : '-nokeys');

type Acc = Record<string, { g: number[]; dt: number; o30: number; o90: number }>;
const add = (acc: Acc, st: string, g: number, dt: number) => {
  const b = (acc[st] ??= { g: [], dt: 0, o30: 0, o90: 0 });
  b.g.push(g); b.dt += dt; if (g > 30) b.o30 += dt; if (g > 90) b.o90 += dt;
};
const accs: Record<string, { ref: Acc; trace: Acc }> = {};
for (const v of vars) accs[v.name] = { ref: {}, trace: {} };
const pathDiff: { win: string; maxH: number; maxV: number }[] = [];

const posErr: { win: string; v: string; maxH: number; endH: number; apex: number; tapex: number }[] = [];
function runWindow(label: string, world: any, spawn: V3, yaw0: number, frames: Fr[], sched: { d: number[]; r: number[] }, traceYaw?: { yaw: number; st: string }[], tracePos?: V3[]) {
  const outs = new Map<string, Out[]>();
  for (const v of vars) {
    const o = sim(codes.get(v.name)!, world, spawn, yaw0, frames, sched);
    outs.set(v.name, o);
    const ry = refYaw(o, yaw0);
    if (tracePos) {
      let m = 0, ap = -Infinity, tap = -Infinity;
      o.forEach((f, i) => { m = Math.max(m, Math.hypot(f.pos[0] - tracePos[i][0], f.pos[2] - tracePos[i][2])); ap = Math.max(ap, f.pos[1]); tap = Math.max(tap, tracePos[i][1] - 0.08); });
      const e = o[o.length - 1].pos, te = tracePos[o.length - 1];
      posErr.push({ win: label, v: v.name, maxH: m, endH: Math.hypot(e[0] - te[0], e[2] - te[2]), apex: ap - spawn[1], tapex: tap - spawn[1] });
    }
    let w30 = 0, r30 = 0;
    o.forEach((f, i) => {
      add(accs[v.name].ref, stateOf(f), Math.abs(wrap(f.yaw - ry[i])), f.dt);
      if (Math.abs(wrap(f.yaw - ry[i])) > 30) r30 += f.dt;
      if (traceYaw) { add(accs[v.name].trace, traceYaw[i].st, Math.abs(wrap(f.yaw - traceYaw[i].yaw)), f.dt); if (Math.abs(wrap(f.yaw - traceYaw[i].yaw)) > 30) w30 += f.dt; }
    });
    if (process.env.PERWIN && (w30 > 0.05 || r30 > 0.05)) console.log(`  win ${label} ${v.name}: >30 vs trace ${w30.toFixed(2)} s, vs ref ${r30.toFixed(2)} s`);
    if (process.env.DUMPWIN && label.includes(process.env.DUMPWIN)) o.forEach((f, i) => { if (i % (+(process.env.EVERY ?? 1)) === 0) console.log(`   ${v.name} t ${f.t.toFixed(3)} k ${f.keys ? 1 : 0} gr ${f.grounded ? 1 : 0} ${f.glide} st ${f.stunned ? 1 : 0} yaw ${f.yaw.toFixed(1)} ref ${ry[i].toFixed(1)} hv ${isNaN(f.hv) ? '-' : f.hv.toFixed(1)}${traceYaw ? ` trace ${traceYaw[i].yaw.toFixed(1)}` : ''} pos ${f.pos.map((u) => u.toFixed(2)).join(',')}`); });
  }
  if (vars.length > 1) {
    const o0 = outs.get(vars[0].name)!;
    for (const v of vars.slice(1)) {
      const o1 = outs.get(v.name)!;
      let maxH = 0, maxV = 0, first = -1;
      for (let i = 0; i < Math.min(o0.length, o1.length); i++) {
        if (first < 0 && (o0[i].pos[0] !== o1[i].pos[0] || o0[i].pos[1] !== o1[i].pos[1] || o0[i].pos[2] !== o1[i].pos[2])) {
          first = i;
          if (process.env.FIRSTDIFF) for (let j = Math.max(0, i - 12); j < Math.min(o0.length, i + 4); j++) {
            const x = o0[j], y = o1[j];
            console.log(`  ${label} ${j === i ? '>>' : '  '} t ${x.t.toFixed(3)} keys ${x.keys ? 1 : 0} gr ${x.grounded ? 1 : 0}/${y.grounded ? 1 : 0} ${x.glide} yaw ${x.yaw.toFixed(1)} / ${y.yaw.toFixed(1)} hv ${x.hv.toFixed(1)} pos ${x.pos.map((u) => u.toFixed(3)).join(',')} / ${y.pos.map((u) => u.toFixed(3)).join(',')}`);
          }
        }
        maxH = Math.max(maxH, Math.hypot(o0[i].pos[0] - o1[i].pos[0], o0[i].pos[2] - o1[i].pos[2]));
        maxV = Math.max(maxV, Math.abs(o0[i].pos[1] - o1[i].pos[1]));
      }
      pathDiff.push({ win: `${label} ${vars[0].name}->${v.name}`, maxH, maxV });
    }
  }
}

for (const run of freeRuns) {
  const T = fs.readFileSync(`${LOCO}/night/feel/out/${run}/play.jsonl`, 'utf8').split('\n')
    .filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
  let i0 = T.findIndex((f) => f.grounded);
  while (i0 >= 0 && i0 < T.length - 30) {
    let i1 = i0; while (i1 + 1 < T.length && T[i1 + 1].t < T[i0].t + WIN) i1++;
    // end the window on a grounded frame, so the next one starts there
    let e = i1; while (e < T.length - 1 && !T[e].grounded) e++;
    const W = T.slice(i0, e + 1);
    const sched = traceSchedule(W);
    const frames: Fr[] = W.map((f) => ({ dt: f.dt, cam: f.extra.cam.yaw, inp: { fwd: sgn(f.in.fwd), right: sgn(f.in.right), walk: !!f.in.walk, sprint: !!f.in.sprint, jump: !!f.in.jump } }));
    runWindow(`${run} ${W[0].t.toFixed(1)}-${W[W.length - 1].t.toFixed(1)}`, trackWorld(), W[0].pos as V3, W[0].yaw_avatar, frames, sched);
    i0 = e + 1; while (i0 < T.length && !T[i0].grounded) i0++;
  }
}

function sched(n: number) {
  const d: number[] = [], r: number[] = [];
  if (schedMode === 'web2') for (let i = 0; i < n; i += 2) { d.push(i); r.push(i + 1); }
  else for (let i = 0; i < n; i++) { d.push(i); r.push(schedMode === 'inframe' ? i : i + 1); }
  return { d, r };
}
let nUnity = 0;
for (const dir of unityDirs) {
  const files: string[] = [];
  const walk = (p: string) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q2 = path.join(p, e.name); if (e.isDirectory()) walk(q2); else if (e.name.endsWith('.jsonl')) files.push(q2); } };
  walk(path.isAbsolute(dir) ? dir : `${LOCO}/${dir}`);
  for (const f of files.sort()) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    const T = lines.filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
    if (T.length < 10) continue;
    const track = f.includes('free-unity');
    const frames: Fr[] = T.map((x) => ({ dt: x.dt > 0 ? x.dt : 1 / 60, cam: x.yaw_camera, inp: { fwd: sgn(x.in.fwd), right: sgn(x.in.right), walk: !!x.in.walk, sprint: !!x.in.sprint, jump: !!x.in.jump } }));
    const ty = T.map((x) => ({ yaw: x.yaw_avatar, st: stateOf({ stunned: !!x.extra?.stunned, glide: x.extra?.glide ?? 'closed', grounded: x.grounded, keys: !!(sgn(x.in.fwd) || sgn(x.in.right)) }) }));
    const p0 = T[0].pos;
    runWindow(path.basename(f), track ? trackWorld() : floorWorld(), [p0[0], Math.max(0, p0[1] - 0.08), p0[2]], T[0].yaw_avatar, frames, sched(T.length), ty, T.map((x) => x.pos as V3));
    nUnity++;
  }
}

const f1 = (x: number) => (isNaN(x) ? '   -' : x.toFixed(1).padStart(5));
function report(title: string, pick: (v: string) => Acc) {
  const keys = new Set<string>();
  for (const v of vars) for (const k of Object.keys(pick(v.name))) keys.add(k);
  console.log(`\n== ${title}`);
  console.log(`${'state'.padEnd(16)} ${'var'.padEnd(6)} ${'s'.padStart(7)} | p50   p90   max | >30 s  >90 s`);
  const tot: Record<string, { dt: number; o30: number; o90: number }> = {};
  for (const k of [...keys].sort()) for (const v of vars) {
    const b = pick(v.name)[k]; if (!b) continue;
    (tot[v.name] ??= { dt: 0, o30: 0, o90: 0 }); tot[v.name].dt += b.dt; tot[v.name].o30 += b.o30; tot[v.name].o90 += b.o90;
    console.log(`${k.padEnd(16)} ${v.name.padEnd(6)} ${b.dt.toFixed(1).padStart(7)} | ${f1(q(b.g, .5))} ${f1(q(b.g, .9))} ${f1(Math.max(...b.g))} | ${b.o30.toFixed(1).padStart(5)} ${b.o90.toFixed(1).padStart(6)}`);
  }
  for (const v of vars) if (tot[v.name]) console.log(`${'TOTAL'.padEnd(16)} ${v.name.padEnd(6)} ${tot[v.name].dt.toFixed(1).padStart(7)} | ${''.padEnd(17)} | ${tot[v.name].o30.toFixed(1).padStart(5)} ${tot[v.name].o90.toFixed(1).padStart(6)}`);
}
console.log(`runs: ${freeRuns.join(',') || '-'}; unity traces: ${nUnity}; sched ${schedMode}`);
report('|yaw_sim - yaw_ref(sim course)|', (v) => accs[v].ref);
if (nUnity) report('|yaw_sim - yaw_unity_trace|', (v) => accs[v].trace);
if (pathDiff.length) {
  const moved = pathDiff.filter((p) => p.maxH > 1e-9 || p.maxV > 1e-9);
  console.log(`\n== position difference between variants: ${moved.length} of ${pathDiff.length} windows differ`);
  for (const p of moved.sort((x, y) => y.maxH - x.maxH).slice(0, 40)) console.log(`  ${p.win.padEnd(60)} maxH ${p.maxH.toFixed(4)} maxV ${p.maxV.toFixed(4)}`);
}
if (process.env.POSERR) {
  const filt = process.env.POSERR === '1' ? '' : process.env.POSERR;
  console.log(`
== position vs trace (horizontal max / end, apex above spawn sim vs trace), filter '${filt}'`);
  for (const p of posErr.filter((x) => x.win.includes(filt) || filt.split(',').some((k) => k && x.win.includes(k))))
    console.log(`  ${p.win.padEnd(50)} ${p.v.padEnd(5)} maxH ${p.maxH.toFixed(3)} endH ${p.endH.toFixed(3)} apex ${p.apex.toFixed(3)} / ${p.tapex.toFixed(3)}`);
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ accs, pathDiff }, null, 0));
