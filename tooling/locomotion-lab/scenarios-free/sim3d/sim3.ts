const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Offline 3D replay of the movement scene on the whole Locomotion Track (Kata qmt7 item 3).
// The real movement-scene source (harness/lib/scene.ts bundle + GeoScene3 raycasts) and the engine's apply_movement
// with the assists (geo3.ts Body) on the track's colliders, driven frame by frame.
//
//   harness/node_modules/.bin/tsx scenarios-free/sim3d/sim3.ts <case.json ...> [--cam-lag 0|1] [--out <dir>] [--scene <src>]
//
// A case (written by scenarios-free/tools/make.mjs) holds the trace window (run, i0, i1), the format-1 scenario made
// from it (spawn, camera_yaw, settle, events; t = 0 is `lead` s before the window's first frame) and the window's
// frame times. Three runs per case:
//   trace: the recorded frames themselves (reference);
//   orig:  the scenario's lead-in, then the window's own consumed keys and per-frame camera yaw (extra.cam);
//   conv:  the format-1 scenario as a client plays it: its events, camera held at camera_yaw.
// orig and conv share frame times, the reply schedule (the window's own, traceSchedule) and the lead-in, so conv vs
// orig is the error of moving the keys into a fixed camera, and orig vs trace is the simulator's own error.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { traceSchedule } from '../../harness/candidates/scratch-tools/trace-sched.ts';
import { trackWorld, type V3 } from './geo3.ts';
import { loadScene, runFrames, NO, type Frame, type Inp } from './engine3.ts';
import { groundY } from './window.ts';

const LOCO = LAB;
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const camLag = +(opt('cam-lag', '0')!);
const sceneDir = opt('scene', REPO + '/rendering/bevy-explorer/source/movement-scene/src')!;
const outDir = opt('out');
const cases = argv.filter((a, i) => a.endsWith('.json') && !(i > 0 && argv[i - 1].startsWith('--')));

await loadScene(sceneDir);
const world = trackWorld();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

const traceCache = new Map<string, any[]>();
function traceFrames(run: string): any[] {
  if (!traceCache.has(run)) {
    const f = `${LOCO}/night/feel/out/${run}/play.jsonl`;
    traceCache.set(run, fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l)));
  }
  return traceCache.get(run)!;
}
const sgn = (v: number) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
function keysAt(events: any[], t: number): Inp {
  let e = events[0];
  for (const x of events) if (x.t <= t + 1e-4) e = x;
  if (!e || t < events[0].t - 1e-4) return { ...NO };
  return { fwd: e.fwd ?? 0, right: e.right ?? 0, walk: !!e.walk, sprint: !!e.sprint, jump: !!e.jump };
}

function compare(a: any[], b: any[], from: number) {
  let maxH = 0, maxV = 0, grd = 0, n = 0, sumH = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i].t < from - 1e-6) continue;
    const h = Math.hypot(a[i].pos[0] - b[i].pos[0], a[i].pos[2] - b[i].pos[2]), v = Math.abs(a[i].pos[1] - b[i].pos[1]);
    maxH = Math.max(maxH, h); maxV = Math.max(maxV, v); sumH += h; n++;
    if (a[i].grounded !== b[i].grounded) grd++;
  }
  const la = a[a.length - 1].pos, lb = b[b.length - 1].pos;
  return { maxH: r4(maxH), meanH: r4(sumH / Math.max(1, n)), maxV: r4(maxV), groundedDiff: grd, frames: n, endH: r4(Math.hypot(la[0] - lb[0], la[2] - lb[2])), endV: r4(la[1] - lb[1]) };
}
/** airborne stretches (takeoff t, landing t, landing pos) of a run */
function airs(o: any[]) {
  const res: any[] = [];
  for (let i = 1; i < o.length; i++) {
    if (o[i].lead || o[i].grounded || !o[i - 1].grounded) continue;
    let e = i; while (e + 1 < o.length && !o[e + 1].grounded) e++;
    const L = Math.min(e + 1, o.length - 1);
    if (o[L].t - o[i].t >= 0.1) res.push({ up: o[i].t, land: o[L].grounded ? o[L].t : null, y0: o[i - 1].pos[1], apex: r4(Math.max(...o.slice(i, L + 1).map((x: any) => x.pos[1]))), at: o[L].pos.map((x: number) => +x.toFixed(2)) });
    i = e;
  }
  return res;
}

export const results: any[] = [];
for (const cf of cases) {
  const c = JSON.parse(fs.readFileSync(cf, 'utf8'));
  const T = traceFrames(c.run);
  const win = T.slice(c.i0, c.i1 + 1);
  const t0 = win[0].t;
  const lead = c.lead ?? 0;
  const meanDt = win.reduce((s: number, f: any) => s + f.dt, 0) / win.length;
  const nLead = Math.round(lead / meanDt);
  const leadDt = nLead ? lead / nLead : 0;
  // frame times: the lead-in at the window's mean frame time, then the window's own (its first frame's dt counts)
  const times: { t: number; dt: number; lead: boolean; w?: any }[] = [];
  for (let j = 0; j < nLead; j++) times.push({ t: r4(j * leadDt - lead), dt: leadDt, lead: true });
  win.forEach((f: any, j: number) => times.push({ t: r4(f.t - t0), dt: j === 0 ? win[1].t - win[0].t : f.dt, lead: false, w: f }));
  // schedule: lead-in frames reply in their own frame; the window's from the trace (pre-window dispatches at its start)
  const ws = traceSchedule(win);
  const d: number[] = [], r: number[] = [];
  for (let j = 0; j < nLead; j++) { d.push(j); r.push(j); }
  ws.d.forEach((x: number, j: number) => { d.push(Math.max(0, x) + nLead); r.push(ws.r[j] + nLead); });
  const evs = c.scenario.events;
  const C = c.scenario.camera_yaw;
  const conv: Frame[] = times.map((x) => ({ t: x.t, dt: x.dt, lead: x.lead, inp: keysAt(evs, x.t + lead), cam: C }));
  const orig: Frame[] = times.map((x, j) => {
    if (x.lead) return conv[j];
    const src = T[Math.max(0, c.i0 + (j - nLead) - camLag)];
    const f = x.w;
    return { t: x.t, dt: x.dt, lead: false, inp: { fwd: sgn(f.in.fwd), right: sgn(f.in.right), walk: !!f.in.walk, sprint: !!f.in.sprint, jump: !!f.in.jump }, cam: src.extra.cam.yaw };
  });
  const sched = { d, r };
  const spawn = c.scenario_spawn as V3;
  const oo = runFrames(world, orig, sched, spawn, C, c.scenario.settle);
  const oc = runFrames(world, conv, sched, spawn, C, c.scenario.settle);
  // sensitivity: the same original input from spawns 5 cm off in x and z; how far the outcome moves
  const sens = [[0.05, 0], [-0.05, 0], [0, 0.05], [0, -0.05]].map(([dx, dz]) => {
    const px = spawn[0] + dx, pz = spawn[2] + dz;
    // on a slope the moved spawn keeps clear of the ground (a spawn inside the ramp would not move at all)
    const oj = runFrames(world, orig, sched, [px, Math.max(spawn[1], groundY(px, spawn[1], pz)), pz] as V3, C, c.scenario.settle).filter((x) => !x.lead);
    return compare(oj, oo.filter((x) => !x.lead), 0);
  });
  const sensitivity = { maxH: Math.max(...sens.map((x) => x.maxH)), maxV: Math.max(...sens.map((x) => x.maxV)), groundedDiff: Math.max(...sens.map((x) => x.groundedDiff)) };
  const tr = times.map((x) => (x.lead ? null : { t: x.t, lead: false, pos: x.w.pos, grounded: x.w.grounded })).filter(Boolean) as any[];
  const ow = oo.filter((x) => !x.lead), cw = oc.filter((x) => !x.lead);
  const settleFrom = Math.min(c.compare_from ?? 0.5, (win[win.length - 1].t - t0) / 2);
  const res = {
    id: c.id, run: c.run, window: [r4(t0), r4(win[win.length - 1].t)], lead, camLag,
    leadInErr: compare(ow.slice(0, 1), tr.slice(0, 1), 0).maxH,
    origVsTrace: compare(ow, tr, settleFrom), convVsOrig: compare(cw, ow, 0), convVsTrace: compare(cw, tr, settleFrom), sensitivity,
    airs: { trace: airs(tr), orig: airs(ow), conv: airs(cw) },
    end: { trace: tr[tr.length - 1].pos.map((x: number) => +x.toFixed(2)), orig: ow[ow.length - 1].pos.map((x: number) => +x.toFixed(2)), conv: cw[cw.length - 1].pos.map((x: number) => +x.toFixed(2)) },
  };
  results.push(res);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `${c.id}.sim.json`), JSON.stringify({ ...res, frames: { trace: tr, orig: oo, conv: oc } }));
  }
  console.log(JSON.stringify(res));
}
