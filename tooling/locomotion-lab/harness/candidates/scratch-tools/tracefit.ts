// Shared by jump-sweep.ts / vreplay-style tools: a Bevy trace -> harness Profile (dt, consumed input incl. jump,
// dispatch/reply schedule), and the d0/first/phase fit of replay-check.ts scored on all three axes.
import * as fs from 'node:fs';
import { runBevy } from '../../lib/engines.ts';
import type { InputRun, Profile } from '../../lib/profile.ts';
import { traceSchedule } from './trace-sched.ts';

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const STEP = 0.02;

export function traceProfile(file: string) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = lines[0];
  const frames = lines.filter((l: any) => l.type === 'frame');
  const n = frames.length;
  const dt = frames.map((f: any) => r6(f.dt));
  const start = frames.map((f: any) => f.t - f.dt);
  const { reply, d, r, known } = traceSchedule(frames);
  const sdt: (number | null)[] = d.map(() => null);
  const input: InputRun[] = [];
  frames.forEach((f: any, i: number) => {
    const x: InputRun = [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, f.in.jump ? 1 : 0];
    const last = input[input.length - 1];
    if (!last || last.slice(1).some((v, j) => v !== x[j + 1])) input.push(x);
  });
  const prof: Profile = {
    version: 1, client: 'bevy', scenario: header.scenario, fps: header.fps_target, repeat: header.extra?.repeat ?? 1,
    source: file, camera_yaw: header.extra?.camera_yaw ?? 0, n, dt, input, ticks: { d, r, sdt },
    first_sdt: { value: 0, source: 'searched' }, meas: { metrics: {} as any, vel: [] },
  };
  // The scene's clock carries smoothed state (frame time, reply ratio) from before the trace. The settle ticks set it:
  // frames of ds x the mean frame time, ticks ratio x that apart (default: this run's frames per reply).
  const meanDt = dt.reduce((a: number, b: number) => a + b, 0) / n;
  const autoRatio = n / Math.max(1, d.length); // ticks (= replies for traces without scene_sent)
  const setClock = (ratio: number, ds: number) => {
    (prof as any).settle_dt = meanDt * ds;
    (prof as any).settle_sdt = meanDt * ds * ratio;
  };
  setClock(autoRatio, 1);
  const setFit = (d0: number, f0: number, ph: number) => {
    d[0] = d0;
    const first = d.findIndex((x) => x >= 0);
    for (let k = 0; k < d.length; k++) sdt[k] = k < first ? null : k === first ? r6(f0) : r6(start[d[k]] - start[d[k - 1]]);
    prof.pre_phase = r6(ph);
  };
  return { header, frames, n, reply, prof, setFit, setClock, autoRatio, known, d0: d[0] };
}

/** Search d0/first/phase for the fewest frames whose vel_requested (x,y,z) differs from the replay. */
export function fitTrace(code: string, t: ReturnType<typeof traceProfile>) {
  const { frames, n, reply, prof, setFit, setClock } = t;
  const vq = (i: number) => frames[i].extra.vel_requested as number[];
  const r0 = reply[0] ?? -1;
  const d0s: number[] = [];
  if (t.known) { if (t.d0 !== undefined) d0s.push(t.d0); } else if (r0 >= 0) { if (Math.hypot(...vq(r0)) < 1e-6) d0s.push(-1); for (let f = 0; f <= r0; f++) d0s.push(f); }
  let best: any = null;
  const exact = () => best && best.off === 0 && best.maxDv < 1e-6;
  // ratio/ds: the scene clock's start state (settle ticks, traceProfile setClock)
  const tryOne = (d0: number, f0: number, ph: number, ratio: number, ds: number) => {
    setClock(ratio, ds);
    setFit(d0, f0, ph);
    const o = runBevy(code, {}, prof);
    let off = 0, maxDv = 0;
    for (let i = 0; i < n; i++) {
      const v = vq(i);
      const e = Math.hypot(o.vreq[2 * i] - v[0], o.vy![i] - v[1], o.vreq[2 * i + 1] - v[2]);
      maxDv = Math.max(maxDv, e);
      if (e > 1e-3) off++;
    }
    // a fit within the stage tolerance (maxDv <= 0.05) beats one outside it; then fewest frames off, then maxDv
    const bad = maxDv > 0.05 ? 1 : 0, bestBad = best && best.maxDv > 0.05 ? 1 : 0;
    if (!best || bad < bestBad || (bad === bestBad && (off < best.off || (off === best.off && maxDv < best.maxDv)))) best = { d0, first: r6(f0), phase: r6(ph), ratio: r6(ratio), ds: r6(ds), off, maxDv };
  };
  const finePhase = () => { const { d0, first: f0, ratio, ds } = best; for (let ph = 0; ph < STEP - 1e-9 && !exact(); ph += 0.0002) tryOne(d0, f0, ph, ratio, ds); };
  const better = (x: any, y: any) => {
    if (!y) return true;
    const bx = x.maxDv > 0.05 ? 1 : 0, by = y.maxDv > 0.05 ? 1 : 0;
    return bx < by || (bx === by && (x.off < y.off || (x.off === y.off && x.maxDv < y.maxDv)));
  };
  // Two starts: the clock settled at a reply every frame (the harness default until 2026-11-16) and at this run's
  // frames per reply. Each: d0/first/phase (coarse, then the phase fine); then the clock's start state
  // (2026-11-16, S3-investigation.txt step 4: a scene that smooths the reply ratio, scratch-g replyDelaySmooth,
  // answers differently for its first ~20-40 ticks depending on it), coarse grid then fine, then the phase again.
  let overall: any = null;
  for (const ratio0 of [1, t.autoRatio]) {
    best = null;
    coarse: for (const d0 of d0s) {
      for (let ph = 0; ph < STEP - 1e-9; ph += 0.002) {
        for (let f0 = 0.002; f0 <= 0.0605; f0 += 0.002) { tryOne(d0, f0, ph, ratio0, 1); if (exact()) break coarse; }
      }
    }
    if (!exact()) finePhase();
    if (!exact()) {
      const { d0, first: f0, phase: ph } = best;
      for (let r = 1.0; r <= 2.0001 && !exact(); r += 0.04) for (let s = 0.9; s <= 1.1001 && !exact(); s += 0.02) tryOne(d0, f0, ph, r, s);
      const { ratio: rb, ds: sb } = best;
      for (let r = rb - 0.04; r <= rb + 0.04001 && !exact(); r += 0.01) for (let s = sb - 0.02; s <= sb + 0.02001 && !exact(); s += 0.005) tryOne(d0, f0, ph, r, s);
      if (!exact()) finePhase();
    }
    if (better(best, overall)) overall = best;
    if (exact()) break;
  }
  // Wide clock start (2026-11-17, S3-jumps-60 b5d912a12 air-release r1): frames slower than the run's own before t = 0
  // (a hitch in the settle) leave the scene's smoothed frame time ~20 % above this run's mean, outside the ds 0.9..1.1
  // above; the reply delay of a tick near ratio 1.5 then flips. Only for a fit outside the stage tolerance: ds
  // 0.8..1.6 jointly with d0/first/phase (coarse), then ratio/ds and the phase fine. A fit within it is unchanged.
  if (overall.maxDv > 0.05) {
    best = overall;
    for (let s = 0.8; s <= 1.6001 && !exact(); s += 0.04) for (const ratio0 of [1, t.autoRatio]) for (const d0 of d0s)
      for (let ph = 0; ph < STEP - 1e-9 && !exact(); ph += 0.002) for (let f0 = 0.002; f0 <= 0.0605 && !exact(); f0 += 0.004) tryOne(d0, f0, ph, ratio0, s);
    if (!exact() && best !== overall) {
      const { d0, first: f0, phase: ph, ratio: rb, ds: sb } = best;
      for (let r = Math.max(1, rb - 0.04); r <= rb + 0.04001 && !exact(); r += 0.01) for (let s = sb - 0.04; s <= sb + 0.04001 && !exact(); s += 0.005) tryOne(d0, f0, ph, r, s);
      if (!exact()) finePhase();
    }
    if (better(best, overall)) overall = best;
  }
  // Fine phase (2026-11-18, night/replay-redispatch): a published reply crosses a fixed step when the step accumulator
  // plus the scene's look-ahead passes a step boundary, so near a boundary the phase decides it to ~1e-5 s (S3-dj-60
  // 39a0f3a4e dj-jog-W-release-before-2nd: 28 frames off at the 0.0002 grid, 1 at 0.00298). Only for a fit outside
  // the stage tolerance: the whole phase range at 0.00002 with the best d0/first/clock start. A fit within it is
  // unchanged.
  if (overall.maxDv > 0.05) {
    best = overall;
    const { d0, first: f0, ratio: rb, ds: sb } = best;
    for (let ph = 0; ph < STEP - 1e-9 && !exact(); ph += 0.00002) tryOne(d0, f0, ph, rb, sb);
    if (better(best, overall)) overall = best;
  }
  best = overall;
  setClock(best.ratio, best.ds);
  setFit(best.d0, best.first, best.phase);
  return best as { d0: number; first: number; phase: number; off: number; maxDv: number; ratio: number; ds: number };
}
