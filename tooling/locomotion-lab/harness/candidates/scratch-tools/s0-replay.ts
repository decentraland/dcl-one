// Replay a scene on the frame profile of one Bevy trace (dt, consumed input, dispatch/reply schedule).
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/s0-replay.ts <trace.jsonl> <scene dir> [more scene dirs] [--dump a:b]
// Prints, per scene: metrics, per-frame mismatch vs the trace's vel_requested, and a dump of frames a..b.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { metrics, type Series } from '../../lib/metrics.ts';
import type { InputRun, Profile } from '../../lib/profile.ts';

const argv = process.argv.slice(2);
const di = argv.indexOf('--dump');
const dump = di >= 0 ? argv.splice(di, 2)[1].split(':').map(Number) : null;
const [traceFile, ...scenes] = argv;

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const lines = fs.readFileSync(traceFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const header = lines[0];
const frames = lines.filter((l: any) => l.type === 'frame');
const dt = frames.map((f: any) => r6(f.dt));
const n = frames.length;

const input: InputRun[] = [];
frames.forEach((f: any, i: number) => {
  const r: InputRun = [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, f.in.jump ? 1 : 0];
  const last = input[input.length - 1];
  if (!last || last.slice(1).some((v, j) => v !== r[j + 1])) input.push(r);
});

// same dispatch rule as extract.ts; the first in-run tick uses frame 0's dt (the BASE inversion is for
// the old scene's accel and does not apply to the fixed-step scene)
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
const firstArg = argv.find((a) => a.startsWith('--first='));
sdt[first] = r6(firstArg ? Number(firstArg.slice(8)) : dt[Math.max(d[first], 0)]);
for (let k = first + 1; k < d.length; k++) sdt[k] = r6(start[d[k]] - start[d[k - 1]]);

const p0 = header.extra?.start_pos ?? frames[0].pos;
const series: Series = {
  t: frames.map((f: any) => f.t), dt: frames.map((f: any) => f.dt),
  x: frames.map((f: any) => f.pos[0] - p0[0]), z: frames.map((f: any) => f.pos[2] - p0[2]),
  vx: frames.map((f: any) => f.vel[0]), vz: frames.map((f: any) => f.vel[2]),
  held: frames.map((f: any) => !!(f.in.fwd || f.in.right)), fwd: frames.map((f: any) => f.in.fwd),
};
const vreq = frames.flatMap((f: any) => [f.extra.vel_requested[0], f.extra.vel_requested[2]]);
const prof: Profile = {
  version: 1, client: 'bevy', scenario: header.scenario, fps: header.fps_target, repeat: 1,
  source: traceFile, camera_yaw: header.extra?.camera_yaw ?? 0, n, dt, input,
  ticks: { d, r, sdt }, first_sdt: { value: sdt[first]!, source: 'dt' },
  meas: { metrics: metrics(series), vel: [], vreq, share: reply.length / n },
};

// schedule stats: share, reply lag (reply frame - dispatch frame)
const lags = new Map<number, number>();
for (let k = first; k < d.length; k++) lags.set(r[k] - d[k], (lags.get(r[k] - d[k]) ?? 0) + 1);
console.log(`trace ${path.basename(traceFile)}  frames ${n}  share ${(reply.length / n * 100).toFixed(1)}%  ` +
  `lag ${[...lags].sort((a, b) => a[0] - b[0]).map(([l, c]) => `${l}:${c}`).join(' ')}  mean dt ${(dt.reduce((a, b) => a + b, 0) / n * 1000).toFixed(2)} ms`);
const m = prof.meas.metrics;
console.log(`  trace   held ${m.held.toFixed(4)} stopD ${m.stopD.toFixed(4)} stopT ${m.stopT.toFixed(4)} peak ${m.peak.toFixed(3)}`);

for (const s of scenes.filter((a) => !a.startsWith('--'))) {
  const code = await bundleScene(path.resolve(s));
  const o = runBevy(code, {}, prof);
  const hm = metrics(o.series);
  let bad = 0, max = 0;
  for (let i = 0; i < n; i++) {
    const e = Math.hypot(o.vreq[2 * i] - vreq[2 * i], o.vreq[2 * i + 1] - vreq[2 * i + 1]);
    max = Math.max(max, e);
    if (e > 1e-3) bad++;
  }
  console.log(`  ${path.basename(path.resolve(s)).padEnd(10)} held ${hm.held.toFixed(4)} stopD ${hm.stopD.toFixed(4)} stopT ${hm.stopT.toFixed(4)} peak ${hm.peak.toFixed(3)}   off ${bad}/${n} max ${max.toFixed(4)}`);
  if (dump) {
    const tickR = new Set(r), tickD = new Set(d);
    for (let i = dump[0]; i <= dump[1]; i++) {
      console.log(`    ${String(i).padStart(4)} dt ${(dt[i] * 1000).toFixed(2).padStart(6)} in ${frames[i].in.fwd} ${tickD.has(i) ? 'D' : '.'}${tickR.has(i) ? 'R' : '.'}` +
        `  harness ${o.vreq[2 * i + 1].toFixed(4).padStart(7)}  trace ${vreq[2 * i + 1].toFixed(4).padStart(7)}`);
    }
  }
}
