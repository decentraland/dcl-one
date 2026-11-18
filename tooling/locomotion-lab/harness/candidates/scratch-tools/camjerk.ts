// Camera-jerk check: smoothness of the per-frame applied speed (the camera follows the avatar
// translation rigidly, crates/user_input/src/camera.rs) while a key is held from standstill.
// usage: tsx camjerk.ts [--per] [--params f] label=sceneDir ...   (scene runs on all Bevy schedules)
//        tsx camjerk.ts --real                                     (Unity traces, old Bevy traces, S0 trace)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles, decodeInput, ROOT, type Profile, type InputRun } from '../../lib/profile.ts';

// ---------------------------------------------------------------- ideal continuous ramp (reference model)
function idealRamp(limit: number, h = 0.0005, T = 3): { x: Float64Array; h: number } {
  const n = Math.ceil(T / h);
  const x = new Float64Array(n + 1);
  let w = 0, v = 0, p = 0;
  for (let i = 1; i <= n; i++) {
    w = Math.min(1, w + h / 0.5);
    const s = w <= 0.1 ? 0 : w >= 0.9 ? 1 : ((w - 0.1) / 0.8) ** 2 * (3 - 2 * (w - 0.1) / 0.8);
    v = Math.min(limit, v + (20 + 5 * s) * h);
    p += v * h;
    x[i] = p;
  }
  return { x, h };
}
const ramps = new Map<number, ReturnType<typeof idealRamp>>();
function X(limit: number, t: number) {
  if (!ramps.has(limit)) ramps.set(limit, idealRamp(limit));
  const r = ramps.get(limit)!;
  if (t <= 0) return 0;
  const k = t / r.h;
  const i = Math.floor(k);
  if (i + 1 >= r.x.length) return r.x[r.x.length - 1] + limit * (t - (r.x.length - 1) * r.h);
  return r.x[i] + (r.x[i + 1] - r.x[i]) * (k - i);
}

export interface Stat {
  dips: number; dipMax: number; dipSum: number;   // accel + cruise, speed drops > 0.05 m/s with the key held
  cruiseDips: number; cruiseDev: number;          // after reaching the limit
  resMax: number; resStepMax: number;             // mm: |displacement - ideal ramp| per frame, max change frame to frame
  jerkRms: number;                                // m/s^3 over the acceleration
  accelT: number;                                 // s from the first moving frame to the limit
  vyMax: number; yMax: number;                    // vertical on flat ground
  replyDrop: number;                              // largest drop between consecutive distinct replies (m/s)
  surge: number;                                  // largest one-frame speed rise during the acceleration (m/s)
}

// speed[i] = applied horizontal speed over frame i, dt[i] its duration; window [f0, f1)
export function analyze(dt: number[], speed: number[], f0: number, f1: number, limit: number, vy?: number[], y?: number[]): Stat {
  const T: number[] = []; let t = 0;
  for (let i = 0; i < dt.length; i++) { t += dt[i]; T.push(t); }
  let fa = f1;
  for (let i = f0; i < f1; i++) if (speed[i] >= limit - 0.02) { fa = i; break; }
  let dips = 0, dipMax = 0, dipSum = 0, cruiseDips = 0, cruiseDev = 0;
  for (let i = f0 + 1; i < f1; i++) {
    const d = speed[i - 1] - speed[i];
    if (d > 0.05) { if (i <= fa) { dips++; dipMax = Math.max(dipMax, d); dipSum += d; } else { cruiseDips++; dipMax = Math.max(dipMax, d); } }
    if (i > fa) cruiseDev = Math.max(cruiseDev, Math.abs(speed[i] - limit));
  }
  // position along the path (straight line runs), fit the ramp's start time
  const x: number[] = []; let p = 0;
  for (let i = 0; i < dt.length; i++) { p += (i >= f0 ? speed[i] : 0) * dt[i]; x.push(p); }
  const fe = Math.min(f1, fa + Math.round(0.3 / (dt[f0 + 1] || 0.016)));
  const tStart = f0 > 0 ? T[f0 - 1] : 0;
  let best = Infinity, t0 = 0;
  for (let c = -0.06; c <= 0.25; c += 0.0005) {
    let e = 0;
    for (let i = f0; i < fe; i++) { const r = x[i] - X(limit, T[i] - tStart - c); e += r * r; }
    if (e < best) { best = e; t0 = c; }
  }
  let resMax = 0, resStepMax = 0, prev = 0;
  for (let i = f0; i < fe; i++) {
    const ideal = X(limit, T[i] - tStart - t0) - X(limit, T[i] - dt[i] - tStart - t0);
    const r = (speed[i] * dt[i] - ideal) * 1000;
    resMax = Math.max(resMax, Math.abs(r));
    if (i > f0) resStepMax = Math.max(resStepMax, Math.abs(r - prev));
    prev = r;
  }
  let j2 = 0, nj = 0, aPrev = NaN;
  for (let i = f0 + 1; i <= Math.min(fa + 1, f1 - 1); i++) {
    const a = (speed[i] - speed[i - 1]) / dt[i];
    if (!isNaN(aPrev)) { const j = (a - aPrev) / dt[i]; j2 += j * j; nj++; }
    aPrev = a;
  }
  let first = f0; while (first < f1 && speed[first] < 0.05) first++;
  let vyMax = 0, yMax = 0;
  if (vy) for (let i = f0; i < f1; i++) vyMax = Math.max(vyMax, Math.abs(vy[i]));
  if (y) for (let i = f0; i < f1; i++) yMax = Math.max(yMax, Math.abs(y[i]));
  let surge = 0;
  for (let i = f0 + 1; i <= Math.min(fa, f1 - 1); i++) surge = Math.max(surge, speed[i] - speed[i - 1]);
  let replyDrop = 0, last = NaN;
  for (let i = f0; i < f1; i++) {
    if (i > f0 && speed[i] !== speed[i - 1]) { if (!isNaN(last)) replyDrop = Math.max(replyDrop, last - speed[i]); last = speed[i]; }
    else if (isNaN(last)) last = speed[i];
  }
  return { dips, dipMax, dipSum, cruiseDips, cruiseDev, resMax, resStepMax, jerkRms: nj ? Math.sqrt(j2 / nj) : 0, accelT: (fa < f1 ? T[fa] : NaN) - (first > 0 ? T[first - 1] : 0), vyMax, yMax, replyDrop, surge };
}

const fmt = (s: Stat) =>
  `dips ${String(s.dips).padStart(2)} (+cr ${s.cruiseDips}) max ${s.dipMax.toFixed(2)} sum ${s.dipSum.toFixed(2)} | res max ${s.resMax.toFixed(1).padStart(4)} step ${s.resStepMax.toFixed(1).padStart(4)} mm | jerk ${s.jerkRms.toFixed(0).padStart(5)} | t ${s.accelT.toFixed(3)} | vy ${s.vyMax.toFixed(3)} y ${s.yMax.toFixed(3)} | replyDrop ${s.replyDrop.toFixed(2)} | surge ${s.surge.toFixed(2)}`;

function sum(rows: { fps: number; s: Stat }[], label: string) {
  const out: string[] = [];
  for (const fps of [30, 60, 144, 0]) {
    const r = rows.filter((x) => fps === 0 || x.fps === fps);
    if (!r.length) continue;
    const m = (f: (s: Stat) => number) => r.reduce((a, x) => a + f(x.s), 0) / r.length;
    const mx = (f: (s: Stat) => number) => Math.max(...r.map((x) => f(x.s)));
    out.push(`${label.padEnd(26)} ${(fps || 'all').toString().padStart(3)}  n=${String(r.length).padStart(2)} dips ${String(r.reduce((a, x) => a + x.s.dips + x.s.cruiseDips, 0)).padStart(3)} (runs with dips ${r.filter((x) => x.s.dips + x.s.cruiseDips > 0).length}) maxDip ${mx((s) => s.dipMax).toFixed(2)} | resMax mean ${m((s) => s.resMax).toFixed(1)} max ${mx((s) => s.resMax).toFixed(1)} mm | resStep max ${mx((s) => s.resStepMax).toFixed(1)} | jerk ${m((s) => s.jerkRms).toFixed(0)} | accelT ${m((s) => s.accelT).toFixed(3)} | vy ${mx((s) => s.vyMax).toFixed(3)} replyDrop ${mx((s) => s.replyDrop).toFixed(2)} surge mean ${m((s) => s.surge).toFixed(2)} max ${mx((s) => s.surge).toFixed(2)}`);
  }
  return out.join('\n');
}

const args = process.argv.slice(2);
const per = args.includes('--per');
if (args.includes('--real')) {
  // Unity real traces (profiles/unity) and the old scene's real Bevy traces (profiles/bevy): first input segment
  for (const client of ['unity', 'bevy'] as const) {
    const rows: { fps: number; s: Stat; name: string }[] = [];
    for (const p of loadProfiles(client)) {
      if (p.scenario.startsWith('walk')) continue;
      const inp = decodeInput(p);
      const f0 = inp.findIndex((x) => x.fwd || x.right);
      let f1 = f0; while (f1 < p.n && inp[f1].fwd === inp[f0].fwd && inp[f1].sprint === inp[f0].sprint) f1++;
      const sp = Array.from({ length: p.n }, (_, i) => Math.hypot(p.meas.vel[2 * i], p.meas.vel[2 * i + 1]));
      const limit = Math.max(...sp.slice(f0, f1));
      const s = analyze(p.dt, sp, f0, f1, limit);
      rows.push({ fps: p.fps, s, name: `${p.scenario.slice(0, 3)} ${p.fps} r${p.repeat}` });
      if (per) console.log(`${client} ${p.scenario.slice(0, 3)} ${p.fps} r${p.repeat}: ${fmt(s)}`);
    }
    const lab = client === 'unity' ? 'Unity real' : 'Bevy real (old scene)';
    console.log(sum(rows.filter((r) => r.name.startsWith('run')), lab + ' run'));
    console.log(sum(rows.filter((r) => r.name.startsWith('jog')), lab + ' jog'));
  }
  // S0 real trace (new scene, jog @60)
  const dir = path.join(ROOT, 'traces/stages');
  for (const d of fs.readdirSync(dir).filter((x) => x.startsWith('S0-smoke'))) {
    for (const f of fs.readdirSync(path.join(dir, d)).filter((x) => x.endsWith('.jsonl'))) {
      const fr = fs.readFileSync(path.join(dir, d, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.type === 'frame');
      const dt = fr.map((o) => o.dt), sp = fr.map((o) => Math.hypot(o.vel[0], o.vel[2]));
      const vy = fr.map((o) => o.vel[1]), y = fr.map((o) => o.pos[1] - fr[0].pos[1]);
      let f1 = 0; while (f1 < fr.length && fr[f1].in.fwd === 1) f1++;
      const s = analyze(dt, sp, 0, f1, 8, vy, y);
      const gflip = fr.slice(0, f1).filter((o, i, a) => i > 0 && o.grounded !== a[i - 1].grounded).length;
      console.log(`S0 real ${d.slice(9)} ${f}: ${fmt(s)} | grounded flips ${gflip}`);
      if (per) {
        let line = '';
        for (let i = 0; i < Math.min(f1, 40); i++) line += `${i}:${sp[i].toFixed(2)}${fr[i].extra.scene_tick ? 'R' : ''} `;
        console.log(line);
      }
    }
  }
  process.exit(0);
}

let params: any = {};
const pi = args.indexOf('--params');
if (pi >= 0) { params = JSON.parse(fs.readFileSync(args[pi + 1], 'utf8')); args.splice(pi, 2); }
const scenes = args.filter((a) => a.includes('='));
const profiles = loadProfiles('bevy');
for (const spec of scenes) {
  const [label, dir] = spec.split('=');
  const code = await bundleScene(dir, params);
  const old = /baseline|head/.test(dir);
  for (const kind of ['run', 'jog'] as const) {
    const rows: { fps: number; s: Stat }[] = [];
    for (const p0 of profiles) {
      // the profile's own dt and answer schedule; the key held from frame 0 to the end
      const input: InputRun[] = [[0, 1, 0, 0, kind === 'run' ? 1 : 0, 0]];
      const p: Profile = { ...p0, input };
      const o = runBevy(code, params, p);
      const sp = o.series.vx.map((vx, i) => Math.hypot(vx, o.series.vz[i]));
      const limit = old ? (kind === 'run' ? 11 : 8.18) : (kind === 'run' ? 10 : 8);
      const s = analyze(o.series.dt, sp, 0, p.n, limit, o.vy, o.y);
      rows.push({ fps: p.fps, s });
      if (per) console.log(`${label} ${kind} ${p.scenario.slice(0, 3)} ${p.fps} r${p.repeat}: ${fmt(s)}`);
    }
    console.log(sum(rows, `${label} ${kind}`));
  }
}
