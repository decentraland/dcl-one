// Double-jump stage support (stages/S3-dj-60): the outcome class of every jump press and the air jump's metrics, from
// kinematics only (harness/lib/dj.ts runDj). The Bevy recorder has no jump count or glide state, so every side (live
// trace, its replay, the prediction sweep) is classified from the same inputs: height and horizontal speed from the
// positions, the jump key from the consumed input, no animation clips.
//   check: one JSON line per Bevy trace, for bevy-drive/stage.mjs (expect.dj):
//     tsx dj-stage.ts check [--scene <dir>] <trace.jsonl>...
//     { file, scenario, real: {dj.*}, replay: {dj.*}, maxDv, maxDy, off, d0, first, phase, share }
//     replay (with --scene): the scene replayed on the trace's own frame times, input and answer schedule (tracefit.ts,
//     as jump-replay-check.ts); maxDv = worst frame of vel_requested (x, y, z), maxDy = worst height difference.
//   sweep: the prediction for gen-expect (stages/_pred/dj-sweep.json):
//     tsx dj-stage.ts sweep --scene <dir> --scenarios <dir> [--traces <S3 run dir>] [--unity <dir>] [--unity-spread <json>]
//       [--ids a,b,...] [--quantize ceil] [--json <file>]
//     udt: steady frames at the scenario's fps with the answer schedule of each trace of the S3 run, the whole input
//     shifted 0..fps frames (press-phase sweep, as harness/dj.ts udt); ideal: the scene answers every frame.
//     unity: the recorded repeats (traces/unity-dj, harness/lib/dj.ts unityDj) and the validated rules model's outcome
//     spread over the 50 Hz tick phase (double-jump/real/phase-sweep.json).
// Row keys: dj.open (opening class per press, space separated: ground / coyote / air / buffered / glide / lost),
// dj.cls (every effect per press), dj.airSegments (takeoffs from the ground), dj.rises (air-jump vy rises > 0.05 m/s),
// and for the first air jump dj.hover, dj.launchY, dj.apex2, dj.apex2AboveLaunch, dj.apex2T, dj.side01 (horizontal speed
// 0.1 s after the launch), dj.landAfterPress (landing - air press).
// the movement scene's `LOCO {...}` console lines would break the one-JSON-per-line output (stage.mjs parses it)
import '../../../ledge-wall/quiet-loco.mjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy, type RunOut } from '../../lib/engines.ts';
import { withBevySchedule } from '../../lib/jump.ts';
import { ROOT, type Profile } from '../../lib/profile.ts';
import { runDj, scenarioProfile, setQuantize, unityDj, type DjSet, type Scenario } from '../../lib/dj.ts';
import { fitTrace, traceProfile } from './tracefit.ts';

const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
export const DJ_KEYS = ['hover', 'launchY', 'apex2', 'apex2AboveLaunch', 'apex2T', 'side01'] as const;

/** A run as a Bevy trace shows it: heights and speeds from positions, no animation. */
function kin(t: number[], dt: number[], x: number[], y: number[], z: number[]): RunOut {
  const d = (a: number[], i: number) => (i === 0 || !(dt[i] > 0) ? 0 : (a[i] - a[i - 1]) / dt[i]);
  return {
    series: { t, dt, x, z, vx: x.map((_, i) => d(x, i)), vz: z.map((_, i) => d(z, i)), held: [], fwd: [] } as any,
    vreq: [], ticks: 0, y, vy: y.map((_, i) => d(y, i)),
  };
}

export function flat(js: DjSet): Record<string, number | string | null> {
  const r: Record<string, number | string | null> = {
    'dj.open': js.presses.map((p) => p.open).join(' '), 'dj.cls': js.presses.map((p) => p.cls).join(' '),
    'dj.airSegments': js.airSegments, 'dj.rises': js.rises ?? 0,
  };
  const a: any = js.air;
  if (a) {
    for (const k of DJ_KEYS) r[`dj.${k}`] = typeof a[k] === 'number' ? r5(a[k]) : null;
    r['dj.landAfterPress'] = a.landT != null ? r5(a.landT - a.pressT) : null;
  }
  return r;
}

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const mode = argv[0];

if (mode === 'check') {
  const sceneDir = opt('scene');
  const files = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--scene');
  const code = sceneDir ? await bundleScene(path.resolve(sceneDir)) : null;
  for (const file of files) {
    const t = traceProfile(file);
    const F = t.frames as any[];
    const p0 = t.header.extra?.start_pos ?? F[0].pos;
    const T = F.map((f) => f.t), DT = F.map((f) => f.dt);
    const yReal = F.map((f) => f.pos[1] - p0[1]);
    const real = runDj(kin(T, DT, F.map((f) => f.pos[0] - p0[0]), yReal, F.map((f) => f.pos[2] - p0[2])), t.prof);
    const line: any = { file: path.basename(file), scenario: t.header.scenario, real: flat(real) };
    if (code) {
      const fit = fitTrace(code, t);
      const o = runBevy(code, {}, t.prof);
      let maxDy = 0;
      for (let i = 0; i < t.n; i++) maxDy = Math.max(maxDy, Math.abs(o.y![i] - yReal[i]));
      const rep = runDj(kin(T, DT, o.series.x, o.y!, o.series.z), t.prof);
      Object.assign(line, {
        replay: flat(rep), maxDv: r5(fit.maxDv), maxDy: r5(maxDy), off: fit.off, d0: fit.d0, first: fit.first,
        phase: fit.phase, share: r5(t.reply.length / t.n),
      });
    }
    console.log(JSON.stringify(line));
  }
} else if (mode === 'sweep') {
  if (opt('quantize')) setQuantize(opt('quantize') as any);
  const code = await bundleScene(path.resolve(opt('scene')!));
  const scDir = path.resolve(ROOT, opt('scenarios')!);
  const traceDir = opt('traces') ? path.resolve(ROOT, opt('traces')!) : null;
  // --unity <dir>[,<dir>...]: several dirs pool their repeats (traces/unity-dj/unity,traces/unity-2040/dj/unity)
  const unityDirs = (opt('unity') ?? '').split(',').filter(Boolean).map((d) => path.resolve(ROOT, d));
  const unityDir = unityDirs.length ? unityDirs.join(',') : null;
  const spread = opt('unity-spread') ? JSON.parse(fs.readFileSync(path.resolve(ROOT, opt('unity-spread')!), 'utf8')) : {};
  const schedules = traceDir ? fs.readdirSync(traceDir).filter((f) => f.endsWith('.jsonl')).sort()
    .map((f) => traceProfile(path.join(traceDir, f)).prof) : [];
  const unityFiles = unityDirs.flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')).sort()
    .map((f) => ({ d, f, rel: `${path.relative(ROOT, d).replace(/\\/g, '/')}/${f}` })));
  const q = (s: number[], p: number) => s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))];
  const stats = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return { n: s.length, min: r5(s[0]), p05: r5(q(s, 0.05)), mean: r5(s.reduce((a, b) => a + b, 0) / s.length), p95: r5(q(s, 0.95)), max: r5(s[s.length - 1]) };
  };
  const hk = (o: RunOut) => kin(o.series.t, o.series.dt, o.series.x, o.y!, o.series.z);
  const out: any = { scene: opt('scene'), scenarios: scDir, traces: traceDir, unity: unityDir, quantize: opt('quantize', 'round'), at: new Date().toISOString(), summary: {} };
  // --ids a,b: only these scenario files (names without .json)
  const ids = opt('ids') ? new Set(opt('ids')!.split(',')) : null;
  for (const f of fs.readdirSync(scDir).filter((x) => x.endsWith('.json') && (!ids || ids.has(x.slice(0, -5)))).sort()) {
    const sc: Scenario = JSON.parse(fs.readFileSync(path.join(scDir, f), 'utf8'));
    const id = f.replace(/\.json$/, '');
    const pI = scenarioProfile(sc);
    const ideal = flat(runDj(hk(runBevy(code, {}, pI, true)), pI));
    const open: Record<string, number> = {};
    const samples: Record<string, number[]> = {};
    let runs = 0;
    if (sc.fps === 60 && schedules.length) {
      for (const b of schedules) for (let s = 0; s <= sc.fps; s++) {
        const p = { ...withBevySchedule(scenarioProfile(sc, sc.fps, s), b), settle_dt: (b as any).settle_dt, settle_sdt: (b as any).settle_sdt } as Profile;
        const r = flat(runDj(hk(runBevy(code, {}, p)), p));
        runs++;
        open[r['dj.open'] as string] = (open[r['dj.open'] as string] ?? 0) + 1;
        for (const [k, v] of Object.entries(r)) if (typeof v === 'number') (samples[k] ??= []).push(v);
      }
    }
    const row: any = { file: f, fps: sc.fps, ideal, udt: { runs, open, metrics: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, stats(v)])) } };
    if (unityDir) {
      const key = sc.id ?? id;
      const uRuns = unityFiles.filter((u) => u.f.startsWith(`${key}__fps${sc.fps}__`)).map((u) => ({ u: u.rel, set: unityDj(path.join(u.d, u.f)) }));
      const fl = uRuns.map((x) => flat(x.set));
      const metrics: Record<string, number> = {};
      for (const k of Object.keys(fl[0] ?? {})) {
        const xs = fl.map((x) => x[k]).filter((v): v is number => typeof v === 'number');
        if (xs.length === fl.length && xs.length) metrics[k] = r5(xs.reduce((a, b) => a + b, 0) / xs.length);
      }
      row.unity = { files: uRuns.map((x) => x.u), open: [...new Set(fl.map((x) => x['dj.open']))], runs: fl, metrics,
        spread: spread[`${key}__fps${sc.fps}`]?.dist ?? spread[key]?.dist ?? null };
    }
    out.summary[id] = row;
    const top = Object.entries(open).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} x${v}`).join(' | ');
    console.log(`${id.padEnd(34)} ideal ${String(ideal['dj.open']).padEnd(20)} udt ${runs} ${top}${row.unity ? `  unity ${row.unity.open.join(' / ')}` : ''}`);
  }
  if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(out, null, 1));
} else {
  console.log('usage: dj-stage.ts check [--scene <dir>] <trace.jsonl>... | sweep --scene <dir> --scenarios <dir> ...');
  process.exit(2);
}
