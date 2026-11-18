const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// A recorded window -> playable scenario (format 1 fixed camera, or format 2 camera track) + its offline replay.
// Shared by segs.ts (resync segments, Kata qmt7) and crest.ts; make.ts/sim3.ts keep their own copies for the 12
// hand-picked windows (their outputs are what the clients already ran).
//
// buildWindow: camera, keys and the lead-in as make.ts, plus
//  - format 2: the recorded keys unchanged and the window's camera track (convert.mjs cameraTrack), the camera held at
//    the window's first yaw through the lead-in;
//  - leadWorld: the lead-in is simulated on the real track (not the floor) and the spawn moved until the lead-in ends
//    at the window's first position (3 passes); the spawn's y is the ground under it.
// simWindow: sim3.ts's three runs (trace / orig / conv) + the 5 cm sensitivity, on any world.
import * as fs from 'node:fs';
import { traceSchedule } from '../../harness/candidates/scratch-tools/trace-sched.ts';
import { cameraTrack } from '../../freeplay/convert.mjs';
import { runFrames, NO, type Frame, type Inp } from './engine3.ts';
import { trackWorld, groundHeights, type World3, type V3 } from './geo3.ts';

export const LOCO = LAB;
export const wrap = (d: number) => { const r = ((((d + 180) % 360) + 360) % 360) - 180; return r === -180 ? 180 : r; };
export const sgn = (v: number) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
export const keyYaw = (fwd: number, right: number) => (Math.atan2(right, fwd) * 180) / Math.PI;
const DIRS: [number, number][] = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

const cache = new Map<string, any[]>();
export function runFrames_(run: string): any[] {
  if (!cache.has(run)) {
    const f = run.endsWith('.jsonl') ? run : `${LOCO}/night/feel/out/${run}/play.jsonl`;
    cache.set(run, fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l)));
  }
  return cache.get(run)!;
}
export const world = trackWorld();
export const floor: World3 = { prisms: world.prisms.slice(0, 1) };

/** ground height under (x, z), searching down from y + up */
export function groundY(x: number, y: number, z: number, up = 0.6) {
  const g = groundHeights(world, [x, y + up, z]);
  return y + up - g.ground;
}

export interface WinOpt {
  id: string; run: string; i0: number; i1: number; seed: number;
  format?: 1 | 2 | 'auto'; cameraYaw?: number; camLag?: number; leadWorld?: boolean; f1MaxErr?: number; tail?: number;
  /** a run start whose velocity is off the keys' world direction: the lead-in runs along the velocity (camera turned
   *  by the difference until the cut; format 2 when that is over 1 deg) */
  leadAlongVel?: boolean;
}

export function buildWindow(o: WinOpt) {
  const T = runFrames_(o.run), camLag = o.camLag ?? 0;
  const { i0, i1 } = o;
  const W = T.slice(i0, i1 + 1);
  const camOf = (j: number) => T[Math.max(0, i0 + j - camLag)].extra.cam.yaw;
  const want = W.map((f, j) => { const fw = sgn(f.in.fwd), rt = sgn(f.in.right); return fw || rt ? wrap(camOf(j) + keyYaw(fw, rt)) : null; });
  const cams = W.map((_, j) => camOf(j));
  const camSpread = Math.max(...cams.map((c) => Math.abs(wrap(c - cams[0]))));
  const quant = (C: number) => want.map((w) => {
    if (w == null) return { k: [0, 0] as [number, number], e: 0 };
    let best: [number, number] = [1, 0], be = 999;
    for (const d of DIRS) { const e = Math.abs(wrap(C + keyYaw(d[0], d[1]) - w)); if (e < be - 1e-9) { be = e; best = d; } }
    return { k: best, e: be };
  });
  const score = (C: number) => { const q = quant(C).filter((_, j) => want[j] != null); return q.reduce((a, x) => a + x.e, 0) / Math.max(1, q.length); };
  // fixed camera candidate (format 1)
  let C = o.cameraYaw ?? cams[0];
  if (o.cameraYaw == null && camSpread > 1) {
    let bs = score(C);
    for (let c = -180; c < 180; c += 0.5) { const sc = score(c); if (sc < bs - 1e-6 || (Math.abs(sc - bs) < 1e-6 && Math.abs(wrap(c - cams[0])) < Math.abs(wrap(C - cams[0])))) { bs = sc; C = c; } }
  }
  C = Math.round(C * 10) / 10;
  const q = quant(C);
  const errs = q.filter((_, j) => want[j] != null).map((x) => x.e).sort((a, b) => a - b);
  const errMax = errs.length ? errs[errs.length - 1] : 0;
  const v0 = Math.hypot(W[0].vel[0], W[0].vel[2]);
  const velYaw = (Math.atan2(W[0].vel[0], W[0].vel[2]) * 180) / Math.PI;
  const kr0 = [sgn(W[0].in.fwd), sgn(W[0].in.right)];
  const velOff = v0 > 0.5 && (kr0[0] || kr0[1]) ? wrap(velYaw - (cams[0] + keyYaw(kr0[0], kr0[1]))) : 0;
  const turnLead = !!o.leadAlongVel && Math.abs(velOff) > 1;
  const format: 1 | 2 = o.format === 1 || o.format === 2 ? o.format : errMax <= (o.f1MaxErr ?? 1) && !turnLead ? 1 : 2;
  const keyF1 = (j: number) => ({ fwd: q[j].k[0], right: q[j].k[1], walk: !!W[j].in.walk, sprint: !!W[j].in.sprint, jump: !!W[j].in.jump });
  const keyRec = (j: number) => ({ fwd: sgn(W[j].in.fwd), right: sgn(W[j].in.right), walk: !!W[j].in.walk, sprint: !!W[j].in.sprint, jump: !!W[j].in.jump });
  const key = format === 1 ? keyF1 : keyRec;
  const cam0 = format === 1 ? C : Math.round(cams[0] * 1e4) / 1e4;
  // lead-in (camLead: the camera during it)
  const camLead = format === 2 && turnLead ? Math.round(wrap(cam0 + velOff) * 1e4) / 1e4 : cam0;
  const meanDt = W.reduce((a, f) => a + f.dt, 0) / W.length;
  let lead = 0, spawn: V3 = [W[0].pos[0], W[0].pos[1], W[0].pos[2]], leadMiss = 0;
  const k0 = { ...key(0), jump: false };
  if (v0 > 0.5 && (k0.fwd || k0.right)) {
    const n = Math.round(1.5 / meanDt);
    const fr: Frame[] = Array.from({ length: n }, (_, j) => ({ t: j * meanDt, dt: meanDt, inp: k0, cam: camLead, lead: true }));
    const sched = { d: fr.map((_, j) => j), r: fr.map((_, j) => j) };
    const o1 = runFrames(floor, fr, sched, [0, 0, 0], camLead, 1.0);
    let m = o1.findIndex((x: any, j: number) => j > 0 && Math.hypot(x.vel[0], x.vel[2]) >= v0 - 0.25);
    if (m < 0) m = n - 1;
    lead = r3((m + 1) * meanDt);
    const p = o1[m].pos;
    spawn = [r3(W[0].pos[0] - p[0]), W[0].pos[1], r3(W[0].pos[2] - p[2])];
    if (o.leadWorld) {
      // on the real track: the lead-in may climb/descend or brush an edge; move the spawn by the miss, 3 passes
      const fr2 = fr.slice(0, m + 1);
      const sch2 = { d: fr2.map((_, j) => j), r: fr2.map((_, j) => j) };
      for (let pass = 0; pass < 4; pass++) {
        spawn[1] = r3(groundY(spawn[0], W[0].pos[1], spawn[2]));
        const ow = runFrames(world, fr2, sch2, [...spawn] as V3, camLead, 1.0);
        const e = ow[ow.length - 1].pos;
        const dx = W[0].pos[0] - e[0], dz = W[0].pos[2] - e[2];
        leadMiss = Math.hypot(dx, dz, W[0].pos[1] - e[1]);
        if (pass === 3 || Math.hypot(dx, dz) < 0.01) break;
        spawn = [r3(spawn[0] + dx), spawn[1], r3(spawn[2] + dz)];
      }
    }
  } else if (k0.fwd || k0.right) {
    let a = i0; while (a > 0 && sgn(T[a - 1].in.fwd) === sgn(T[i0].in.fwd) && sgn(T[a - 1].in.right) === sgn(T[i0].in.right) && T[i0].t - T[a - 1].t <= 1) a--;
    lead = r3(T[i0].t - T[a].t);
  }
  if (o.leadWorld && !(v0 > 0.5 && (k0.fwd || k0.right))) spawn[1] = r3(groundY(spawn[0], spawn[1], spawn[2]));
  // events
  const events: any[] = [];
  const push = (t: number, k: any) => {
    const last = events[events.length - 1];
    if (last && last.fwd === k.fwd && last.right === k.right && last.walk === k.walk && last.sprint === k.sprint && last.jump === k.jump) return;
    if (last && Math.abs(last.t - t) < 1e-6) events.pop();
    events.push({ t: Math.floor(t * 1e4 + 1e-6) / 1e4, ...k });
  };
  if (lead > 0) push(0, k0);
  W.forEach((f, j) => push(lead + (f.t - W[0].t), key(j)));
  const winDur = W[W.length - 1].t - W[0].t;
  push(lead + winDur + meanDt, { ...NO });
  const id = o.id;
  const scenario: any = { format, id, seed: o.seed, fps: 60, camera_yaw: cam0, settle: 1.0, duration: r3(lead + winDur + (o.tail ?? 1.0)), events };
  if (format === 2) {
    const tr = cameraTrack(W.map((f, j) => ({ t: lead + (f.t - W[0].t), extra: { cam: { yaw: camOf(j), pitch: f.extra.cam.pitch } } })), { tol: 0.05, maxGap: 2 });
    const pre = lead > 0 ? [{ t: 0, yaw: camLead, pitch: tr[0].pitch }] : [];
    // a turned lead-in: hold its camera to 2 ms before the cut, then the recorded track
    if (lead > 0 && camLead !== tr[0].yaw) pre.push({ t: r3(lead - 0.002), yaw: camLead, pitch: tr[0].pitch });
    scenario.camera = pre.concat(tr);
    scenario.camera_yaw = scenario.camera[0].yaw; // the recorders hold the track's t = 0 yaw through spawn and settle
  }
  // spawn yaw: the avatar's recorded facing for a standing start, the lead-in direction otherwise
  const spawnYaw = r3(lead > 0 && v0 > 0.5 ? wrap(camLead + keyYaw(k0.fwd, k0.right)) : W[0].yaw_avatar);
  const kase = { id, run: o.run, i0, i1, lead, scenario, scenario_spawn: spawn, spawn_yaw: spawnYaw };
  const conversion = {
    id, run: o.run, format, window: [r3(W[0].t), r3(W[W.length - 1].t)], frames: W.length, camera_yaw: cam0, camSpread: r3(camSpread),
    dirErrMean: r3(errs.reduce((a, b) => a + b, 0) / Math.max(1, errs.length)), dirErrMax: r3(errMax), lead, v0: r3(v0), velOff: r3(velOff), camLead, leadMiss: r3(leadMiss),
    spawn, spawnYaw, events: events.length, cameraSamples: scenario.camera?.length ?? 0,
  };
  return { scenario, kase, conversion, spawn, spawnYaw };
}

function keysAt(events: any[], t: number): Inp {
  if (!events.length || t < events[0].t - 1e-4) return { ...NO };
  let e = events[0];
  for (const x of events) { if (x.t <= t + 1e-4) e = x; else break; }
  return { fwd: e.fwd ?? 0, right: e.right ?? 0, walk: !!e.walk, sprint: !!e.sprint, jump: !!e.jump };
}
export function camAt(track: any[] | undefined, fixed: number, t: number) {
  if (!track || !track.length) return fixed;
  if (t <= track[0].t) return track[0].yaw;
  for (let i = 1; i < track.length; i++) if (track[i].t >= t) { const a = track[i - 1], b = track[i], f = (t - a.t) / (b.t - a.t || 1); return wrap(a.yaw + wrap(b.yaw - a.yaw) * f); }
  return track[track.length - 1].yaw;
}
export function compare(a: any[], b: any[], from: number) {
  let maxH = 0, maxV = 0, grd = 0, n = 0, sumH = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i].t < from - 1e-6) continue;
    const h = Math.hypot(a[i].pos[0] - b[i].pos[0], a[i].pos[2] - b[i].pos[2]), v = Math.abs(a[i].pos[1] - b[i].pos[1]);
    maxH = Math.max(maxH, h); maxV = Math.max(maxV, v); sumH += h; n++;
    if (a[i].grounded !== b[i].grounded) grd++;
  }
  const la = a[Math.min(a.length, b.length) - 1].pos, lb = b[Math.min(a.length, b.length) - 1].pos;
  return { maxH: r4(maxH), meanH: r4(sumH / Math.max(1, n)), maxV: r4(maxV), groundedDiff: grd, frames: n, endH: r4(Math.hypot(la[0] - lb[0], la[2] - lb[2])), endV: r4(la[1] - lb[1]) };
}
export function airs(o: any[]) {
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

/** sim3.ts on one case: trace / orig (recorded keys + per-frame camera) / conv (the scenario as a client plays it) */
export function simWindow(c: any, opts: { camLag?: number; sens?: number; w?: World3 } = {}) {
  const w = opts.w ?? world, camLag = opts.camLag ?? 0, sensD = opts.sens ?? 0.05;
  const T = runFrames_(c.run);
  const win = T.slice(c.i0, c.i1 + 1);
  const t0 = win[0].t, lead = c.lead ?? 0;
  const meanDt = win.reduce((s: number, f: any) => s + f.dt, 0) / win.length;
  const nLead = Math.round(lead / meanDt), leadDt = nLead ? lead / nLead : 0;
  const times: { t: number; dt: number; lead: boolean; w?: any }[] = [];
  for (let j = 0; j < nLead; j++) times.push({ t: r4(j * leadDt - lead), dt: leadDt, lead: true });
  win.forEach((f: any, j: number) => times.push({ t: r4(f.t - t0), dt: j === 0 ? win[1].t - win[0].t : f.dt, lead: false, w: f }));
  const ws = traceSchedule(win);
  const d: number[] = [], r: number[] = [];
  for (let j = 0; j < nLead; j++) { d.push(j); r.push(j); }
  ws.d.forEach((x: number, j: number) => { d.push(Math.max(0, x) + nLead); r.push(ws.r[j] + nLead); });
  const sc = c.scenario, evs = sc.events, C = sc.camera_yaw;
  const conv: Frame[] = times.map((x) => ({ t: x.t, dt: x.dt, lead: x.lead, inp: keysAt(evs, x.t + lead), cam: camAt(sc.camera, C, x.t + lead) }));
  const orig: Frame[] = times.map((x, j) => {
    if (x.lead) return conv[j];
    const src = T[Math.max(0, c.i0 + (j - nLead) - camLag)], f = x.w;
    return { t: x.t, dt: x.dt, lead: false, inp: { fwd: sgn(f.in.fwd), right: sgn(f.in.right), walk: !!f.in.walk, sprint: !!f.in.sprint, jump: !!f.in.jump }, cam: src.extra.cam.yaw };
  });
  const sched = { d, r };
  const spawn = c.scenario_spawn as V3, sy = c.spawn_yaw ?? C;
  const oo = runFrames(w, orig, sched, spawn, sy, sc.settle);
  const oc = runFrames(w, conv, sched, spawn, sy, sc.settle);
  const ow = oo.filter((x) => !x.lead), cw = oc.filter((x) => !x.lead);
  const sens = [[sensD, 0], [-sensD, 0], [0, sensD], [0, -sensD]].map(([dx, dz]) => {
    const px = spawn[0] + dx, pz = spawn[2] + dz;
    // on a slope the moved spawn keeps clear of the ground (a spawn inside the ramp would not move at all)
    const oj = runFrames(w, orig, sched, [px, Math.max(spawn[1], groundY(px, spawn[1], pz)), pz] as V3, sy, sc.settle).filter((x) => !x.lead);
    return compare(oj, ow, 0);
  });
  const sensitivity = { maxH: Math.max(...sens.map((x) => x.maxH)), maxV: Math.max(...sens.map((x) => x.maxV)), endH: Math.max(...sens.map((x) => x.endH)), groundedDiff: Math.max(...sens.map((x) => x.groundedDiff)) };
  const tr = times.filter((x) => !x.lead).map((x) => ({ t: x.t, lead: false, pos: x.w.pos, grounded: x.w.grounded }));
  const settleFrom = Math.min(c.compare_from ?? 0.5, (win[win.length - 1].t - t0) / 2);
  const bounds = (fr: any[]) => fr.every((x) => x.pos[0] >= 0 && x.pos[0] <= 160 && x.pos[2] >= 0 && x.pos[2] <= 160);
  const res = {
    id: c.id, run: c.run, window: [r4(t0), r4(win[win.length - 1].t)], lead, camLag,
    leadInErr: compare(ow.slice(0, 1), tr.slice(0, 1), 0).maxH,
    origVsTrace: compare(ow, tr, settleFrom), convVsOrig: compare(cw, ow, 0), convVsTrace: compare(cw, tr, settleFrom), sensitivity,
    inBounds: { trace: bounds(tr), orig: bounds(ow), conv: bounds(cw) },
    airs: { trace: airs(tr), orig: airs(ow), conv: airs(cw) },
    end: { trace: tr[tr.length - 1].pos.map((x: number) => +x.toFixed(2)), orig: ow[ow.length - 1].pos.map((x: number) => +x.toFixed(2)), conv: cw[cw.length - 1].pos.map((x: number) => +x.toFixed(2)) },
  };
  return { res, frames: { trace: tr, orig: oo, conv: oc } };
}
