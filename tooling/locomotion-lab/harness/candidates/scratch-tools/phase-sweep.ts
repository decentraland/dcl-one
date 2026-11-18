// Release-phase sweep: the distribution of each horizontal metric over where the input falls against a
// profile's answer schedule. A real run's input lands at a random phase of the schedule, so one replayed
// release (the profile's own) is one sample; this shifts the whole input of each Bevy profile by
// s = 0 .. fps frames (s idle frames first) and replays the scene on the unchanged dt and answer schedule.
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/phase-sweep.ts [--scene <dir>] [--json <file>]
//     [--trace <jsonl>]... [--with-profiles]   (--trace: build the profile from a trace, e.g. a stage run;
//     alone it replaces the reference profiles (profiles/bevy), with --with-profiles it adds to them)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { metrics, METRICS, type Metrics } from '../../lib/metrics.ts';
import { loadProfiles, ROOT, type InputRun, type Profile } from '../../lib/profile.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const sceneDir = path.resolve(opt('scene', path.resolve(ROOT, '../../rendering/bevy-explorer/source/movement-scene/src'))!);
const jsonOut = opt('json');
const traces = argv.flatMap((a, i) => (argv[i - 1] === '--trace' ? [a] : []));
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

function fromTrace(file: string): Profile {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = lines[0];
  const frames = lines.filter((l: any) => l.type === 'frame');
  const dt = frames.map((f: any) => r6(f.dt));
  const start = frames.map((f: any) => f.t - f.dt);
  const reply = frames.map((_: any, i: number) => i).filter((i: number) => frames[i].extra.scene_tick === 1);
  const vq = (i: number) => Math.hypot(frames[i].extra.vel_requested[0], frames[i].extra.vel_requested[2]);
  const d: number[] = [], r: number[] = [], sdt: (number | null)[] = [];
  let prev = -2;
  for (const ri of reply) { d.push(prev === -2 ? (vq(ri) < 1e-6 ? -1 : 0) : prev + 1); r.push(ri); sdt.push(null); prev = ri; }
  const first = d.findIndex((x) => x >= 0);
  sdt[first] = dt[Math.max(d[first], 0)];
  for (let k = first + 1; k < d.length; k++) sdt[k] = r6(start[d[k]] - start[d[k - 1]]);
  const input: InputRun[] = [];
  frames.forEach((f: any, i: number) => {
    const x: InputRun = [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, f.in.jump ? 1 : 0];
    const last = input[input.length - 1];
    if (!last || last.slice(1).some((v, j) => v !== x[j + 1])) input.push(x);
  });
  const m = /__fps(\d+)__r(\d+)/.exec(file)!;
  return { version: 1, client: 'bevy', scenario: header.scenario, fps: +m[1], repeat: +m[2], source: file,
    camera_yaw: header.extra?.camera_yaw ?? 0, n: frames.length, dt, input, ticks: { d, r, sdt },
    first_sdt: { value: sdt[first]!, source: 'dt' }, meas: { metrics: {} as any, vel: [] } };
}

// --trace only: those traces; --trace with --with-profiles: the reference profiles plus those traces
const profiles = [...(!traces.length || argv.includes('--with-profiles') ? loadProfiles('bevy') : []), ...traces.map(fromTrace)];
const code = await bundleScene(sceneDir);
const q = (s: number[], p: number) => s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))];

type Dist = { n: number; values: number[]; own: number; mean: number; min: number; p05: number; p50: number; p95: number; max: number };
const groups = new Map<string, Record<string, number[]>>();
const own = new Map<string, Record<string, number[]>>();
for (const p of profiles) {
  const key = `${p.scenario}__fps${p.fps}`;
  const g = groups.get(key) ?? {}; groups.set(key, g);
  const o = own.get(key) ?? {}; own.set(key, o);
  const lastInput = p.input[p.input.length - 1][0];
  const S = Math.min(p.fps, p.n - lastInput - Math.ceil(0.6 * p.fps)); // keep >= 0.6 s after the last input
  const orig = p.input;
  for (let s = 0; s <= S; s++) {
    p.input = s === 0 ? orig : [[0, 0, 0, 0, 0, 0], ...orig.map((x) => [x[0] + s, ...x.slice(1)] as InputRun)];
    const m = metrics(runBevy(code, {}, p).series);
    for (const k of ['held', 'stopD', 'stopT', 'peak', 'total', 'over'] as (keyof Metrics)[]) {
      if (!Number.isFinite(m[k])) continue;
      (g[k] ??= []).push(m[k]);
      if (s === 0) (o[k] ??= []).push(m[k]);
    }
  }
  p.input = orig;
}

const out: Record<string, Record<string, Dist>> = {};
for (const [key, g] of [...groups].sort()) {
  out[key] = {};
  const parts: string[] = [];
  for (const [k, xs] of Object.entries(g)) {
    const s = [...xs].sort((a, b) => a - b);
    const ow = own.get(key)![k];
    const d: Dist = { n: s.length, values: xs.map((x) => +x.toFixed(5)), own: ow.reduce((a, b) => a + b, 0) / ow.length, mean: s.reduce((a, b) => a + b, 0) / s.length,
      min: s[0], p05: q(s, 0.05), p50: q(s, 0.5), p95: q(s, 0.95), max: s[s.length - 1] };
    out[key][k] = d;
    parts.push(`${k} own ${d.own.toFixed(3)} mean ${d.mean.toFixed(3)} [${d.min.toFixed(3)} p05 ${d.p05.toFixed(3)} p50 ${d.p50.toFixed(3)} p95 ${d.p95.toFixed(3)} ${d.max.toFixed(3)}]`);
  }
  console.log(`${key} (n ${out[key][Object.keys(g)[0]].n})\n  ${parts.join('\n  ')}`);
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ scene: sceneDir, profiles: profiles.map((p) => p.source), sweep: out }, null, 1));
