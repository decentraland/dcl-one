// Per-run replay of vertical AND horizontal motion on one Bevy trace's own schedule (dt, consumed input incl. jump,
// dispatch/reply frames). Same d0/first/phase search as replay-check.ts, but scored on all three axes of
// vel_requested. Prints the best fit, per-frame mismatch count, and (--dump a:b | --dumpoff) a per-frame table.
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/vreplay.ts <scene dir> <trace.jsonl>... [--dump a:b] [--dumpoff] [--json]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import type { InputRun, Profile } from '../../lib/profile.ts';

const argv = process.argv.slice(2);
const di = argv.indexOf('--dump');
const dump = di >= 0 ? argv.splice(di, 2)[1].split(':').map(Number) : null;
const dumpOff = argv.includes('--dumpoff'); if (dumpOff) argv.splice(argv.indexOf('--dumpoff'), 1);
const asJson = argv.includes('--json'); if (asJson) argv.splice(argv.indexOf('--json'), 1);
const fi = argv.indexOf('--fit');
const fit = fi >= 0 ? argv.splice(fi, 2)[1].split(',').map(Number) : null;
const [sceneDir, ...files] = argv;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const code = await bundleScene(path.resolve(sceneDir));
const STEP = 0.02;

export function buildProfile(file: string) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = lines[0];
  const frames = lines.filter((l: any) => l.type === 'frame');
  const n = frames.length;
  const dt = frames.map((f: any) => r6(f.dt));
  const start = frames.map((f: any) => f.t - f.dt);
  const reply = frames.map((_: any, i: number) => i).filter((i: number) => frames[i].extra?.scene_tick === 1);
  const d: number[] = [], r: number[] = [], sdt: (number | null)[] = [];
  let prev = -2;
  for (const ri of reply) { d.push(prev === -2 ? -1 : prev + 1); r.push(ri); sdt.push(null); prev = ri; }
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
  // SETTLE_RATIO=<x>: settle ticks spaced x mean frames apart; SETTLE_RATIO=auto: this run's frames per reply
  const sr = process.env.SETTLE_RATIO;
  // SETTLE_DS=<x>: settle frame time = x * mean frame time
  const ds = Number(process.env.SETTLE_DS ?? 1);
  if (sr) (prof as any).settle_sdt = ds * (dt.reduce((a: number, b: number) => a + b, 0) / n) * (sr === 'auto' ? n / Math.max(1, reply.length) : Number(sr));
  if (process.env.SETTLE_DS) (prof as any).settle_dt = ds * (dt.reduce((a: number, b: number) => a + b, 0) / n);
  return { header, frames, n, start, reply, prof, d, sdt };
}

for (const file of files) {
  const { frames, n, start, reply, prof, d, sdt } = buildProfile(file);
  const vq = (i: number) => frames[i].extra.vel_requested as number[];
  const r0 = reply[0] ?? -1;
  const d0s: number[] = [];
  if (r0 >= 0) { if (Math.hypot(...vq(r0)) < 1e-6) d0s.push(-1); for (let f = 0; f <= r0; f++) d0s.push(f); }
  let best: any = null;
  const exact = () => best && best.off === 0 && best.maxDv < 1e-6;
  const tryOne = (d0: number, f0: number, ph: number) => {
    d[0] = d0;
    const first = d.findIndex((x) => x >= 0);
    if (first < 0) return;
    for (let k = 0; k < d.length; k++) sdt[k] = k < first ? null : k === first ? r6(f0) : r6(start[d[k]] - start[d[k - 1]]);
    prof.pre_phase = r6(ph);
    const o = runBevy(code, {}, prof);
    let off = 0, maxDv = 0, offY = 0, firstOff = -1;
    for (let i = 0; i < n; i++) {
      const v = vq(i);
      const ex = o.vreq[2 * i] - v[0], ez = o.vreq[2 * i + 1] - v[2], ey = o.vy![i] - v[1];
      const e = Math.hypot(ex, ey, ez);
      maxDv = Math.max(maxDv, e);
      if (e > 1e-3) { off++; if (firstOff < 0) firstOff = i; }
      if (Math.abs(ey) > 1e-3) offY++;
    }
    if (!best || off < best.off || (off === best.off && maxDv < best.maxDv)) best = { d0, first: r6(f0), phase: r6(ph), off, offY, firstOff, maxDv, o };
  };
  const logs: string[] = [];
  if (fit) {
    const ol = console.log; console.log = (...a: any[]) => logs.push(a.join(' '));
    (globalThis as any).DBG = true; tryOne(fit[0], fit[1], fit[2]); (globalThis as any).DBG = false;
    console.log = ol;
  }
  else coarse: for (const d0 of d0s) {
    for (let ph = 0; ph < STEP - 1e-9; ph += 0.002) {
      for (let f0 = 0.002; f0 <= 0.0605; f0 += 0.002) { tryOne(d0, f0, ph); if (exact()) break coarse; }
    }
  }
  if (!fit && best && !exact()) { const { d0, first: f0 } = best; for (let ph = 0; ph < STEP - 1e-9; ph += 0.0002) { tryOne(d0, f0, ph); if (exact()) break; } }
  const y0 = frames[0].pos[1];
  let maxDy = 0, maxDp = 0;
  for (let i = 0; i < n; i++) {
    maxDy = Math.max(maxDy, Math.abs(best.o.y[i] - (frames[i].pos[1] - y0)));
    const hx = Math.hypot(frames[i].pos[0] - frames[0].pos[0], frames[i].pos[2] - frames[0].pos[2]);
    maxDp = Math.max(maxDp, Math.abs(hx - Math.hypot(best.o.series.x[i] - best.o.series.x[0], best.o.series.z[i] - best.o.series.z[0])));
  }
  const summary = { maxDy: Math.round(maxDy * 1e4) / 1e4, maxDhoriz: Math.round(maxDp * 1e4) / 1e4, file: path.basename(file), d0: best.d0, first: best.first, phase: best.phase, off: best.off, offY: best.offY, firstOff: best.firstOff, maxDv: Math.round(best.maxDv * 1e4) / 1e4 };
  console.log(JSON.stringify(summary));
  if (dump || dumpOff) {
    const o = best.o;
    for (let i = 0; i < n; i++) {
      const v = vq(i);
      const ey = o.vy[i] - v[1], eh = Math.hypot(o.vreq[2 * i] - v[0], o.vreq[2 * i + 1] - v[2]);
      if (fit) { const ds = d.filter((x) => x >= 0); const off0 = logs.length - ds.length; ds.forEach((x, k) => { if (x === i) console.log(`  [d${i}->r${prof.ticks!.r[d.indexOf(x)]}]` + logs[off0 + k]); }); }
      const show = dump ? i >= dump[0] && i <= dump[1] : Math.abs(ey) > 1e-3 || eh > 1e-3;
      if (!show) continue;
      const f = frames[i];
      console.log([i, (f.dt * 1000).toFixed(1), `f${f.in.fwd}j${f.in.jump ? 1 : 0}`, f.extra.scene_tick ? 'R' : '.',
        'vy', v[1].toFixed(3), o.vy[i].toFixed(3), 'vh', Math.hypot(v[0], v[2]).toFixed(3), Math.hypot(o.vreq[2 * i], o.vreq[2 * i + 1]).toFixed(3),
        'y', (f.pos[1] - y0).toFixed(4), o.y[i].toFixed(4), f.grounded ? 'G' : '-', 'velY', f.vel[1].toFixed(3),
        Math.abs(ey) > 1e-3 || eh > 1e-3 ? '<<' : ''].join(' '));
    }
  }
}
