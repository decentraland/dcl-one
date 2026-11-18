// Answer schedule of Bevy traces, and the stop distance a scene gives on each trace's schedule when the
// release is moved to every frame of a window (the release phase against the schedule is random in a real run).
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/sched.ts --scenes <dir>[,<dir>] <trace.jsonl>...
//   --window a:b   release frames swept (default: 0.75 s .. n - 0.75 s worth of frames)
//   --hold 8       only sweep traces whose scenario is a jog hold (the scenario's own input is replaced by
//                  "W held until the release frame, nothing after")
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { metrics } from '../../lib/metrics.ts';
import type { InputRun, Profile } from '../../lib/profile.ts';

const argv = process.argv.slice(2);
const take = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const scenes = (take('--scenes') ?? '').split(',').filter(Boolean);
const win = take('--window')?.split(':').map(Number);
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

export function loadTrace(file: string, firstSdt?: number) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = lines[0];
  const frames = lines.filter((l: any) => l.type === 'frame');
  const n = frames.length;
  const dt = frames.map((f: any) => r6(f.dt));
  const start = frames.map((f: any) => f.t - f.dt);
  const reply = frames.map((_: any, i: number) => i).filter((i: number) => frames[i].extra.scene_tick === 1);
  const vreqAt = (i: number) => Math.hypot(frames[i].extra.vel_requested[0], frames[i].extra.vel_requested[2]);
  const d: number[] = [], r: number[] = [], sdt: (number | null)[] = [];
  let prev = -2;
  for (const ri of reply) {
    let x = prev + 1;
    if (prev === -2) x = vreqAt(ri) < 1e-6 ? -1 : 0;
    d.push(x); r.push(ri); sdt.push(null);
    prev = ri;
  }
  const first = d.findIndex((x) => x >= 0);
  sdt[first] = r6(firstSdt ?? dt[Math.max(d[first], 0)]);
  for (let k = first + 1; k < d.length; k++) sdt[k] = r6(start[d[k]] - start[d[k - 1]]);
  const input: InputRun[] = [[0, 1, 0, 0, 0, 0]];
  const prof: Profile = {
    version: 1, client: 'bevy', scenario: header.scenario, fps: header.fps_target, repeat: 1, source: file,
    camera_yaw: header.extra?.camera_yaw ?? 0, n, dt, input, ticks: { d, r, sdt },
    first_sdt: { value: sdt[first]!, source: 'dt' }, meas: { metrics: {} as any, vel: [] },
  };
  return { header, frames, prof, d, r, first };
}

function q(xs: number[], p: number) { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; }
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

const codes = await Promise.all(scenes.map((s) => bundleScene(path.resolve(s))));
for (const file of argv) {
  const { prof, d, r, first, frames } = loadTrace(file);
  const n = prof.n;
  // schedule stats
  const lags = new Map<number, number>();
  for (let k = first; k < d.length; k++) lags.set(r[k] - d[k], (lags.get(r[k] - d[k]) ?? 0) + 1);
  const nt = d.length - first;
  const dts = prof.dt.slice(1);
  const sd = Math.sqrt(mean(dts.map((x) => (x - mean(dts)) ** 2)));
  // frames whose dt is within 2 ms of the previous frame's (steady) vs alternating
  let alt = 0;
  for (let i = 2; i < n; i++) if ((prof.dt[i] - prof.dt[i - 1]) * (prof.dt[i - 1] - prof.dt[i - 2]) < -4e-6) alt++;
  const relIdx = frames.findIndex((f: any, i: number) => i > 0 && frames[i - 1].in.fwd && !f.in.fwd && !f.in.right);
  console.log(`${path.relative(process.cwd(), file)}`);
  console.log(`  frames ${n}  share ${(r.length / n * 100).toFixed(1)}%  lag ${[...lags].sort((a, b) => a[0] - b[0]).map(([l, c]) => `${l}:${c} (${(c / nt * 100).toFixed(0)}%)`).join(' ')}` +
    `  dt mean ${(mean(dts) * 1000).toFixed(2)} sd ${(sd * 1000).toFixed(2)} ms, alternating ${(alt / (n - 2) * 100).toFixed(0)}%` +
    (relIdx > 0 ? `  release frame ${relIdx}` : ''));
  if (!codes.length || prof.fps !== 60 && !win) continue;
  // release sweep: W held from frame 0 until frame k (exclusive), released from k on
  const lo = win ? win[0] : Math.ceil(0.75 * prof.fps * 1.6);
  const hi = win ? win[1] : n - Math.ceil(0.4 * prof.fps);
  for (let c = 0; c < codes.length; c++) {
    const stops: number[] = [], frs: number[] = [];
    for (let k = lo; k <= hi; k++) {
      prof.input = [[0, 1, 0, 0, 0, 0], [k, 0, 0, 0, 0, 0]];
      const o = runBevy(codes[c], {}, prof);
      if (Math.abs(Math.hypot(o.series.vx[k - 1], o.series.vz[k - 1]) - 8) > 1e-3) continue; // not at full speed
      const m = metrics(o.series);
      stops.push(m.stopD);
      frs.push(m.stopD / 8 / mean(prof.dt.slice(k, k + 4)));
    }
    const hist = new Map<number, number>();
    for (const f of frs) hist.set(Math.round(f), (hist.get(Math.round(f)) ?? 0) + 1);
    console.log(`  ${path.basename(path.resolve(scenes[c])).padEnd(10)} release sweep ${lo}..${hi} (${stops.length}): stopD mean ${mean(stops).toFixed(3)}` +
      `  p05 ${q(stops, 0.05).toFixed(3)} p50 ${q(stops, 0.5).toFixed(3)} p95 ${q(stops, 0.95).toFixed(3)} max ${Math.max(...stops).toFixed(3)}` +
      `  frames ${[...hist].sort((a, b) => a[0] - b[0]).map(([f, c]) => `${f}:${(c / frs.length * 100).toFixed(0)}%`).join(' ')}`);
  }
}
