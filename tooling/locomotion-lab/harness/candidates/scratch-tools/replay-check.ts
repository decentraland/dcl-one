// Per-run replay: rebuild the profile of each Bevy trace (dt, consumed input, dispatch/reply schedule), replay the
// scene on it and report the harness metrics for that exact run, plus per-frame agreement with vel_requested.
// Three things a trace does not record are searched for the fewest mismatching frames (they only move the first
// frames of the ramp):
//   d0     the dispatch frame of the first reply. A first reply with zero velocity was either dispatched before
//          t=0 without input (-1) or on frames 0..its reply frame with the key already down: with
//          INPUT_DELAY_TICKS 1 and no predicted delay, such a tick also replies 0 (its committed steps use the
//          previous tick's input). A non-zero first reply was dispatched on frame 0..its reply frame.
//   first  the engine time before the first in-run dispatch (previousStepTime of that tick), 0..0.06 s;
//   phase  the scene's fixed-step accumulator leftover at t=0 (Profile.pre_phase), 0..FIXED_STEP. The real scene
//          ticks for seconds before the run, so it is independent of `first`.
// Search: coarse grid (d0 x first 1 ms x phase 1 ms), then phase in 0.1 ms steps at the best d0/first. Searching
// `first` alone, with d0 = -1 for every zero first reply, could not reproduce S0-smoke-2026-11-16T15-53-59
// (stages/S0-investigation.txt, "Replay failure of the scratch-f S0 run").
// Traces with scene_sent (engine since 42ab6b19c): the schedule is read from the trace (trace-sched.ts), d0 is not
// searched.
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/replay-check.ts <scene dir> <trace.jsonl>...
// Prints one JSON object per trace:
//   { file, share, d0, first, phase, off, maxDv, metrics: {held, stopD, stopT, peak, total, over} }.
// the movement scene's `LOCO {...}` console lines would break the one-JSON-per-line output (stage.mjs parses it)
import '../../../ledge-wall/quiet-loco.mjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { metrics } from '../../lib/metrics.ts';
import type { InputRun, Profile } from '../../lib/profile.ts';
import { traceSchedule } from './trace-sched.ts';

const [sceneDir, ...files] = process.argv.slice(2);
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const code = await bundleScene(path.resolve(sceneDir));
const STEP = 0.02; // the scene's FIXED_STEP

for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = lines[0];
  const frames = lines.filter((l: any) => l.type === 'frame');
  const n = frames.length;
  const dt = frames.map((f: any) => r6(f.dt));
  const start = frames.map((f: any) => f.t - f.dt);
  const vq = (i: number) => Math.hypot(frames[i].extra.vel_requested[0], frames[i].extra.vel_requested[2]);
  const { reply, d, r, known } = traceSchedule(frames);
  const sdt: (number | null)[] = d.map(() => null);
  const r0 = reply[0] ?? -1;
  const d0s: number[] = [];
  if (known) { if (d.length) d0s.push(d[0]); } else if (r0 >= 0) {
    if (vq(r0) < 1e-6) d0s.push(-1);
    for (let f = 0; f <= r0; f++) d0s.push(f);
  }
  const input: InputRun[] = [];
  frames.forEach((f: any, i: number) => {
    const x: InputRun = [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, f.in.jump ? 1 : 0];
    const last = input[input.length - 1];
    if (!last || last.slice(1).some((v, j) => v !== x[j + 1])) input.push(x);
  });
  const vreq = frames.flatMap((f: any) => [f.extra.vel_requested[0], f.extra.vel_requested[2]]);
  const prof: Profile = {
    version: 1, client: 'bevy', scenario: header.scenario, fps: header.fps_target, repeat: header.extra?.repeat ?? 1,
    source: file, camera_yaw: header.extra?.camera_yaw ?? 0, n, dt, input, ticks: { d, r, sdt },
    first_sdt: { value: 0, source: 'searched' }, meas: { metrics: {} as any, vel: [] },
  };
  let best: any = null;
  const exact = () => best && best.off === 0 && best.maxDv < 1e-6;
  const tryOne = (d0: number, f0: number, ph: number) => {
    d[0] = d0;
    const first = d.findIndex((x) => x >= 0);
    if (first < 0) return;
    for (let k = 0; k < d.length; k++) sdt[k] = k < first ? null : k === first ? r6(f0) : r6(start[d[k]] - start[d[k - 1]]);
    prof.pre_phase = r6(ph);
    const o = runBevy(code, {}, prof);
    let off = 0, maxDv = 0;
    for (let i = 0; i < n; i++) {
      const e = Math.hypot(o.vreq[2 * i] - vreq[2 * i], o.vreq[2 * i + 1] - vreq[2 * i + 1]);
      maxDv = Math.max(maxDv, e);
      if (e > 1e-3) off++;
    }
    if (!best || off < best.off || (off === best.off && maxDv < best.maxDv)) best = { d0, first: r6(f0), phase: r6(ph), off, maxDv, o };
  };
  coarse: for (const d0 of d0s) {
    for (let ph = 0; ph < STEP - 1e-9; ph += 0.001) {
      for (let f0 = 0.001; f0 <= 0.0605; f0 += 0.001) {
        tryOne(d0, f0, ph);
        if (exact()) break coarse;
      }
    }
  }
  if (best && !exact()) {
    const { d0, first: f0 } = best;
    for (let ph = 0; ph < STEP - 1e-9; ph += 0.0001) { tryOne(d0, f0, ph); if (exact()) break; }
  }
  const m = best ? metrics(best.o.series) : null;
  const r5 = (x: number) => (Number.isFinite(x) ? Math.round(x * 1e5) / 1e5 : null);
  console.log(JSON.stringify({
    file: path.basename(file), share: r6(reply.length / n), d0: best?.d0 ?? null, first: best?.first ?? null,
    phase: best?.phase ?? null, off: best?.off ?? null, maxDv: best ? r5(best.maxDv) : null,
    metrics: m && { held: r5(m.held), stopD: r5(m.stopD), stopT: r5(m.stopT), peak: r5(m.peak), total: r5(m.total), over: r5(m.over) },
  }));
}
