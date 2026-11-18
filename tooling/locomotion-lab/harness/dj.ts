// Double jump: candidate scene vs the rules model (double-jump/unity-dj-sim.mjs) on the double-jump scenarios.
// (from tooling/locomotion-lab)
//   harness/node_modules/.bin/tsx harness/dj.ts --scene <dir> [--suite double-jump/scenarios-dj] [--modes ideal,udt]
//     [--traces traces/stages/S3-jumps-60-2026-11-16T20-15-25] [--shift-step 1] [--const NAME=v,...] [--json f] [--rows]
// ideal: the scene answers every frame at the scenario's fps.
// udt: steady frames at the scenario's fps with the answer schedule of each live S3 trace (lib/jump.ts
//   withBevySchedule), the whole input shifted 0..fps frames (press-phase sweep, as jump-sweep.ts). Scenarios at
//   other than 60 fps get constant schedules instead (30 fps: reply in the dispatch frame; 144 fps: one frame later).
// Hard check: the opening class of every press (lib/dj.ts) equals the rules model's, in every run.
// --unity <dir>[,<dir>...] (e.g. traces/unity-dj/unity,traces/unity-2040/dj/unity): the reference is the recorded Unity
//   runs instead of the rules model; several dirs pool their repeats (a phase-dependent scenario keeps every recorded
//   outcome). match = the scene's opening classes equal those of a Unity repeat (a scenario whose repeats differ accepts
//   any of them, flagged 'split'); err against the mean of all Unity repeats; 'noise' = the same err of r1 against r2
//   within each dir, averaged over the dirs.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from './lib/scene.ts';
import { runBevy } from './lib/engines.ts';
import { withBevySchedule } from './lib/jump.ts';
import { ROOT, type Profile } from './lib/profile.ts';
import { DJ_METRICS, nerrDj, runDj, scenarioProfile, setQuantize, simDj, unityDj, type DjSet, type Scenario } from './lib/dj.ts';
import { traceProfile } from './candidates/scratch-tools/tracefit.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const sceneDir = path.resolve(opt('scene')!);
const suite = path.resolve(ROOT, opt('suite', 'double-jump/scenarios-dj')!);
const modes = opt('modes', 'ideal,udt')!.split(',');
const traceDir = path.resolve(ROOT, opt('traces', 'traces/stages/S3-jumps-60-2026-11-16T20-15-25')!);
const shiftStep = +opt('shift-step', '1')!;
const only = opt('only');
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const showRows = argv.includes('--rows');
if (opt('quantize')) setQuantize(opt('quantize') as any); // --quantize ceil: event frames as the Unity recorder applies them
const unityDirs = (opt('unity') ?? '').split(',').filter(Boolean).map((d) => path.resolve(ROOT, d));
const unityDir = unityDirs.length ? unityDirs.join(',') : null;
// --unity-spread <json> (double-jump/real/phase-sweep.mjs): a run whose outcome no Unity repeat shows but the validated
// rules model gives at another 50 Hz tick phase counts as 'edge' (inside Unity's own phase spread), not as a match
const spread: Record<string, { dist: Record<string, number> }> = opt('unity-spread') ? JSON.parse(fs.readFileSync(path.resolve(ROOT, opt('unity-spread')!), 'utf8')) : {};
const unityFiles = unityDirs.flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')).sort().map((f) => ({ d, f })));
const ledgeR = +opt('ledge-r', '1.0')!; // ledge suite: the ground is the ledge within this radius of the start (spawn 1 m
// from the edge); the rules model then leaves the ledge at the time the scene does

const code = await bundleScene(sceneDir, { constants: consts });
const files = fs.readdirSync(suite).filter((f) => f.endsWith('.json')).sort()
  .filter((f) => !only || f.includes(only));
const schedules = fs.readdirSync(traceDir).filter((f) => f.endsWith('.jsonl')).sort()
  .map((f) => traceProfile(path.join(traceDir, f)).prof);

function constSchedule(u: Profile, delay: number): Profile {
  const d: number[] = [], r: number[] = [], sdt: number[] = [];
  let prevD = -1 - delay;
  for (let i = 0; i + delay < u.n; i += delay + 1) { d.push(i); r.push(i + delay); sdt.push((i - prevD) * u.dt[0]); prevD = i; }
  return { ...u, ticks: { d, r, sdt }, settle_sdt: (delay + 1) * u.dt[0] } as any;
}

const f2 = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
type Agg = { n: number; match: number; edge: number; strict: number; rises: number; maxRise: number; classes: Map<string, number>; m: Record<string, number[]> };
const newAgg = (): Agg => ({ n: 0, match: 0, edge: 0, strict: 0, rises: 0, maxRise: 0, classes: new Map(), m: {} });
function addRun(a: Agg, js: DjSet, ref: DjSet, edge: Set<string>, uOpen?: Set<string>, uStrict?: Set<string>, uSpread?: Record<string, number>) {
  a.n++;
  const open = js.presses.map((p) => p.open).join(' ');
  const strict = js.presses.map((p) => p.cls).join(' ');
  if (uOpen) { if (uOpen.has(open)) a.match++; else if (uSpread?.[open]) a.edge++; }
  else if (open === ref.presses.map((p) => p.open).join(' ')) a.match++;
  else if (edge.has(open)) a.edge++;
  if (uStrict ? uStrict.has(strict) : strict === ref.presses.map((p) => p.cls).join(' ')) a.strict++;
  a.classes.set(strict, (a.classes.get(strict) ?? 0) + 1);
  a.rises += js.rises ?? 0; a.maxRise = Math.max(a.maxRise, js.maxRise ?? 0);
  const air = js.air as any;
  for (const k of ['hover', 'launchY', 'apex2', 'apex2AboveLaunch', 'apex2T', 'side01', 'landT']) {
    if (air && typeof air[k] === 'number') (a.m[k] ??= []).push(k === 'landT' ? air[k] - air.pressT : air[k]);
  }
}
const stats = (xs: number[] | undefined) => {
  if (!xs?.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return { min: s[0], mean: s.reduce((a, b) => a + b, 0) / s.length, max: s[s.length - 1] };
};

const out: any = { scene: sceneDir, suite, traces: traceDir, consts, scenarios: {} };
const noiseAll: number[] = [];
const tot: Record<string, { rises: number; maxRise: number; sc: number; scOk: number; scEdge: number; runs: number; runsOk: number; runsEdge: number; strictOk: number; err: number[] }> = {};
for (const f of files) {
  const sc: Scenario = JSON.parse(fs.readFileSync(path.join(suite, f), 'utf8'));
  // the ledge suite's files carry no geometry: a 4.7 m drop (double-jump/gen-dj-scenarios.mjs LEDGE)
  if (!sc.ledge && path.basename(suite).includes('ledge')) sc.ledge = { leave: 0.38, h: +opt('ledge-h', '4.7')! };
  const key = f.replace(/\.json$/, '');
  const ledge = sc.ledge ? { h: sc.ledge.h, r: ledgeR } : undefined;
  const withLedge = (p: Profile) => (ledge ? ({ ...p, ledge } as any) : p);
  // ideal run first: on the ledge it gives this geometry's leave time, which the rules model then uses
  const pIdeal = withLedge(scenarioProfile(sc));
  const oIdeal = runBevy(code, {}, pIdeal, true);
  let leave: number | undefined;
  if (ledge) {
    const i = oIdeal.series.x.findIndex((x, k) => Math.hypot(x, oIdeal.series.z[k]) >= ledge.r);
    leave = i >= 0 ? oIdeal.series.t[i] : undefined;
  }
  const ref = simDj(sc, leave);
  // the rules model is +-1 tick: outcomes with one later press moved by -0.02 / +0.02 s are edge outcomes
  const edge = new Set<string>();
  for (let k = sc.ledge ? 0 : 1; k < ref.presses.length; k++) for (const j of [-0.02, 0.02]) {
    const ps = simDj(sc, leave, undefined, j, k).presses;
    edge.add(ps.map((p) => p.open).join(' '));
    // a press the jitter moves past the touchdown is a ground press in the model; seen from the avatar (contact) it is
    // a buffered press
    edge.add(ps.map((p, q) => (q === k && p.open === 'ground' ? 'buffered' : p.open)).join(' '));
  }
  const edgeFlag = edge.size > 0 && (edge.size > 1 || !edge.has(ref.presses.map((p) => p.open).join(' ')));
  let uOpen: Set<string> | undefined, uStrict: Set<string> | undefined, uAir: any = null, noise: number | null = null, uRuns: any[] = [];
  if (unityDir) {
    uRuns = unityFiles.filter((u) => u.f.startsWith(key + '__')).map((u) => ({ ...unityDj(path.join(u.d, u.f)), dir: path.relative(ROOT, u.d).replace(/\\/g, '/') }));
    if (!uRuns.length) { console.log(`${key}: no Unity runs, skipped`); continue; }
    uOpen = new Set(uRuns.map((u) => u.presses.map((p) => p.open).join(' ')));
    uStrict = new Set(uRuns.map((u) => u.presses.map((p) => p.cls).join(' ')));
    const airs = uRuns.map((u) => u.air).filter(Boolean) as any[];
    if (airs.length) {
      uAir = {};
      for (const k of ['hover', 'launchY', 'apex2', 'apex2AboveLaunch', 'apex2T', 'side01']) uAir[k] = airs.reduce((s, x) => s + (x[k] ?? 0), 0) / airs.length;
      const ns: number[] = [];
      for (const d of new Set(uRuns.map((u) => u.dir))) {
        const pa = uRuns.filter((u) => u.dir === d).map((u) => u.air).filter(Boolean) as any[];
        if (pa.length !== 2) continue;
        const e: number[] = []; for (const [k, tol] of DJ_METRICS) e.push(nerrDj(pa[0][k], pa[1][k], tol));
        ns.push((100 * e.reduce((x, y) => x + y, 0)) / e.length);
      }
      if (ns.length) noise = ns.reduce((x, y) => x + y, 0) / ns.length;
    }
  }
  const row: any = { ref: { presses: ref.presses, air: ref.air, landT: ref.landT, leave, edge: edgeFlag ? [...edge] : null }, unity: unityDir ? { open: [...uOpen!], strict: [...uStrict!], air: uAir, runs: uRuns.map((u) => ({ dir: u.dir, rep: u.rep, presses: u.presses, air: u.air })), noise } : undefined, modes: {} };
  for (const mode of modes) {
    const a = newAgg();
    if (mode === 'ideal') {
      const js = runDj(oIdeal, pIdeal);
      addRun(a, js, ref, edge, uOpen, uStrict, spread[key]?.dist);
      row.modes.ideal = { presses: js.presses, air: js.air };
    } else if (mode === 'udt') {
      const S = sc.fps;
      const scheds: ((u: Profile) => Profile)[] = sc.fps === 60
        ? schedules.map((b) => (u: Profile) => ({ ...withBevySchedule(u, b), settle_dt: (b as any).settle_dt, settle_sdt: (b as any).settle_sdt } as any))
        : [(u: Profile) => constSchedule(u, sc.fps >= 120 ? 1 : 0)];
      for (const [si, mk] of scheds.entries()) for (let s = 0; s <= S; s += shiftStep) {
        (globalThis as any).__djctx = `sched ${si} shift ${s}`;
        const p = withLedge(mk(scenarioProfile(sc, S, s)));
        const o = runBevy(code, {}, p);
        const js = runDj(o, p);
        // times relative to the shifted input
        addRun(a, js, ref, edge, uOpen, uStrict, spread[key]?.dist);
      }
    }
    const m: any = {};
    for (const [k, xs] of Object.entries(a.m)) m[k] = stats(xs);
    let errs: number[] = [];
    const refAir: any = unityDir ? uAir : ref.air;
    if (refAir) for (const [k, tol] of DJ_METRICS) for (const x of a.m[k] ?? []) errs.push(nerrDj(x, refAir[k], tol));
    const err = errs.length ? (100 * errs.reduce((x, y) => x + y, 0)) / errs.length : null;
    row.modes[mode] = { ...(row.modes[mode] ?? {}), runs: a.n, match: a.match, edgeRuns: a.edge, rises: a.rises, maxRise: a.maxRise, strict: a.strict, classes: Object.fromEntries(a.classes), metrics: m, err };
    const T = (tot[mode] ??= { rises: 0, maxRise: 0, sc: 0, scOk: 0, scEdge: 0, runs: 0, runsOk: 0, runsEdge: 0, strictOk: 0, err: [] });
    T.sc++; if (a.match === a.n) T.scOk++; else if (a.match + a.edge === a.n) T.scEdge++;
    T.rises += a.rises; T.maxRise = Math.max(T.maxRise, a.maxRise);
    T.runs += a.n; T.runsOk += a.match; T.runsEdge += a.edge; T.strictOk += a.strict;
    if (err != null) T.err.push(err);
  }
  out.scenarios[key] = row;
  if (noise != null) noiseAll.push(noise);
  if (showRows) {
    const refOpen = unityDir ? [...uStrict!].join(' / ') + (uOpen!.size > 1 ? ' (split)' : '') : ref.presses.map((p) => p.cls).join(' ');
    const ra: any = unityDir ? uAir : ref.air;
    console.log(`${key.padEnd(34)} ${unityDir ? 'unity' : 'model'} ${refOpen.padEnd(28)}${edgeFlag ? ` EDGE(+-0.02: ${[...edge].join(' / ')})` : ''} hover ${f2(ra?.hover)} launchY ${f2(ra?.launchY)} apex2 ${f2(ra?.apex2)} (+${f2(ra?.apex2AboveLaunch)}) apexT ${f2(ra?.apex2T)}${unityDir ? ` side ${f2(ra?.side01)} noise ${f2(noise, 1)}` : ''}${leave != null ? ` leave ${f2(leave)}` : ''}`);
    for (const mode of modes) {
      const r = row.modes[mode];
      const cls = Object.entries(r.classes).map(([k, v]) => `${k}${r.runs > 1 ? ` x${v}` : ''}`).join(' | ');
      const mm = (k: string) => { const s = r.metrics[k]; return s ? (r.runs > 1 ? `${f2(s.min)}..${f2(s.max)}` : f2(s.mean)) : '-'; };
      console.log(`  ${mode.padEnd(5)} ${r.match === r.runs ? 'OK  ' : r.match + r.edgeRuns === r.runs ? 'EDGE' : 'FAIL'} ${r.match}/${r.runs}${r.edgeRuns ? ` (+${r.edgeRuns} edge)` : ''} ${cls.padEnd(40)} hover ${mm('hover')} launchY ${mm('launchY')} apex2 ${mm('apex2')} (+${mm('apex2AboveLaunch')}) apexT ${mm('apex2T')} side ${mm('side01')} err ${f2(r.err, 1)}${r.rises ? ` rises ${r.rises} (max ${f2(r.maxRise)})` : ''}`);
    }
  }
}
if (unityDir) console.log(`Unity noise floor (r1 vs r2, same err): ${f2(noiseAll.reduce((a, b) => a + b, 0) / (noiseAll.length || 1), 1)} over ${noiseAll.length} scenarios`);
for (const [mode, T] of Object.entries(tot)) {
  const err = T.err.length ? T.err.reduce((a, b) => a + b, 0) / T.err.length : null;
  console.log(`${path.basename(sceneDir)}${Object.keys(consts).length ? ' ' + JSON.stringify(consts) : ''} ${path.basename(suite)} ${mode}: opening class = ${unityDir ? "Unity" : "model"} in ${T.scOk}/${T.sc} scenarios (every run) + ${T.scEdge} only within the model's +-1 tick, runs ${T.runsOk}/${T.runs} + ${T.runsEdge} edge, strict ${T.strictOk}/${T.runs}; air-jump err ${f2(err, 1)} (100 x mean nerr: hover, launchY, apex2, apex2AboveLaunch, apex2T); air vy rises ${T.rises} (max ${f2(T.maxRise)})`);
}
out.totals = tot;
const jsonOut = opt('json');
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 1));
