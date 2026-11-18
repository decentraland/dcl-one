// Offline movement harness: replay the REAL movement-scene code on frame profiles of clean
// real-dt traces, validate against Bevy, score against Unity.
//
//   pnpm dlx tsx harness/run.ts [options]          (from tooling/locomotion-lab; deps: cd harness && pnpm install)
//
//   --scene <dir>        movement-scene src/ to score (default: the in-tree scene)
//   --validate <dir>     scene to validate against the Bevy traces (default harness/baseline-scene: the scene
//                        the traces were recorded with, `git show 219bc65f9:` of movement-scene/src)
//   --params <file>      JSON {"constants": {NAME: value}, "settings": {field: value}} applied to --scene
//   --fps 30,60,144      fps targets to include (default all)
//   --scenario <text>    only scenarios whose id contains <text>
//   --modes <list>       candidate modes to score (default bevy,scene50,unity50):
//                          bevy    - movement-scene in the Bevy pipeline, on each profile's own scene ticks
//                          ideal   - same, but the scene answers every frame (no L3)
//                          scene50 - movement-scene run synchronously by the engine at fixed 50 Hz
//                          unity50 - option 2: the Unity model as an engine-side fixed 50 Hz integrator
//                          trace   - no model: the recorded Bevy traces themselves (what `bevy` should equal)
//   --input-lag 0|1      unity50 on Bevy profiles: 0 = Bevy order (default), 1 = Unity order
//   --no-validate        skip the validation section
//   --no-score           skip the scoring section
//   --dump <name>        per-frame dump of `bevy` mode vs the trace, e.g. walk-D-tap0.1__fps60__r1
//   --json <file>        also write all numbers as JSON
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene, type Overrides } from './lib/scene.ts';
import { fixedSteps, runBevy, runScene50, runUnity50, type RunOut } from './lib/engines.ts';
import { decodeInput, HARNESS, loadProfiles, key, ROOT, type Profile } from './lib/profile.ts';
import { meanMetrics, metrics, METRICS, normErr, relErr, SHORT, type Metrics } from './lib/metrics.ts';

const DEFAULT_SCENE = path.resolve(ROOT, '../../rendering/bevy-explorer/source/movement-scene/src');
// the scene the recorded Bevy traces ran (commit 219bc65f9), not the working tree
const BASELINE_SCENE = path.join(HARNESS, 'baseline-scene');
const PHASES = [0, 1 / 3, 2 / 3];

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const flag = (name: string) => argv.includes(`--${name}`);
const sceneDir = path.resolve(opt('scene', DEFAULT_SCENE)!);
const validateDir = path.resolve(opt('validate', BASELINE_SCENE)!);
const paramsFile = opt('params');
const overrides: Overrides = paramsFile ? JSON.parse(fs.readFileSync(paramsFile, 'utf8')) : {};
const fpsSet = new Set((opt('fps', '30,60,144')!).split(',').map(Number));
const scenarioFilter = opt('scenario', '')!;
const modes = opt('modes', 'bevy,scene50,unity50')!.split(',');
const inputLag = Number(opt('input-lag', '0'));
const jsonOut = opt('json');
const dumpName = opt('dump');

const pick = (ps: Profile[]) => ps.filter((p) => fpsSet.has(p.fps) && p.scenario.includes(scenarioFilter));
const bevyProfiles = pick(loadProfiles('bevy'));
const unityProfiles = pick(loadProfiles('unity'));
const results: any = { scene: sceneDir, validate: validateDir, overrides, validation: [], scores: {} };

const num = (x: number | null | undefined, d = 3) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const pct = (e: number | null) => (e === null ? '   n/a' : `${e >= 0 ? '+' : ''}${(e * 100).toFixed(0)}%`.padStart(6));
const fix = (m: Metrics): Metrics => {
  const o: any = {};
  for (const [k, v] of Object.entries(m)) o[k] = v === null ? NaN : v;
  return o;
};
const groups = (ps: Profile[]) => {
  const g = new Map<string, Profile[]>();
  for (const p of ps) g.set(key(p), [...(g.get(key(p)) ?? []), p]);
  return g;
};
const order = (a: string, b: string) => {
  const pa = /^(.*)__fps(\d+)$/.exec(a)!, pb = /^(.*)__fps(\d+)$/.exec(b)!;
  return pa[1] === pb[1] ? +pa[2] - +pb[2] : pa[1] < pb[1] ? -1 : 1;
};

// speedOnly: Unity traces log world-space velocity under a drone camera; the model is camera-relative
function perFrame(o: RunOut, ref: number[], speedOnly = false) {
  let max = 0, bad = 0;
  for (let i = 0; i < o.vreq.length / 2; i++) {
    const d = speedOnly
      ? Math.abs(Math.hypot(o.vreq[2 * i], o.vreq[2 * i + 1]) - Math.hypot(ref[2 * i], ref[2 * i + 1]))
      : Math.hypot(o.vreq[2 * i] - ref[2 * i], o.vreq[2 * i + 1] - ref[2 * i + 1]);
    max = Math.max(max, d);
    if (d > 1e-3) bad++;
  }
  return { max, bad };
}

const baseline = await bundleScene(validateDir);
const candidate = await bundleScene(sceneDir, overrides);
const isInTree = sceneDir === DEFAULT_SCENE && !paramsFile;

// ---------------------------------------------------------------- dump
if (dumpName) {
  const p = bevyProfiles.find((q) => `${q.scenario}__fps${q.fps}__r${q.repeat}` === dumpName);
  if (!p) throw new Error(`no Bevy profile ${dumpName}`);
  const o = runBevy(candidate, overrides, p);
  const tickAt = new Set(p.ticks!.r);
  const inp = decodeInput(p);
  console.log(`frame      t   dt(ms) tick in(f,r,w,s)  harness vx,vz       trace vel_requested  harness dist`);
  for (let i = 0; i < p.n; i++) {
    const u = p.meas.vreq!;
    console.log(`${String(i).padStart(5)} ${o.series.t[i].toFixed(4)} ${(p.dt[i] * 1000).toFixed(2).padStart(6)} ${tickAt.has(i) ? '  1 ' : '  . '}` +
      ` ${inp[i].fwd},${inp[i].right},${+inp[i].walk},${+inp[i].sprint}`.padEnd(12) +
      `${o.vreq[2 * i].toFixed(4).padStart(8)},${o.vreq[2 * i + 1].toFixed(4).padStart(8)}  ${u[2 * i].toFixed(4).padStart(8)},${u[2 * i + 1].toFixed(4).padStart(8)}` +
      `   ${Math.hypot(o.series.x[i], o.series.z[i]).toFixed(4).padStart(8)}`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- validation
if (!flag('no-validate')) {
  console.log('='.repeat(110));
  console.log(`VALIDATION  ${validateDir} (no overrides), Bevy pipeline on each trace's own profile, vs that Bevy trace`);
  console.log('  per-frame: max |v_harness - vel_requested| over the run, frames off by > 1 mm/s');
  console.log('='.repeat(110));
  console.log(`${'trace'.padEnd(40)} ${'metric'.padEnd(22)} ${'trace'.padStart(8)} ${'harness'.padStart(8)} ${'err'.padStart(6)}`);
  const errs: { name: string; e: number | null }[] = [];
  for (const p of bevyProfiles) {
    const o = runBevy(baseline, {}, p);
    const m = metrics(o.series);
    const meas = fix(p.meas.metrics);
    const pf = perFrame(o, p.meas.vreq!);
    const name = `${SHORT[p.scenario]} ${p.fps} r${p.repeat}`;
    const row: any = { trace: p.source, share: p.meas.share, perFrameMax: pf.max, perFrameBad: pf.bad, frames: p.n, metrics: {} };
    console.log(`${(p.source.split('/').pop()!).padEnd(40)} per-frame max ${pf.max.toExponential(1)}, off ${pf.bad}/${p.n}, share ${((p.meas.share ?? 0) * 100).toFixed(0)}%, first dt ${p.first_sdt?.source.split(' ')[0]}`);
    for (const [k, label] of [...METRICS[p.scenario], ['final', 'final offset (info)'] as [keyof Metrics, string]]) {
      if (!Number.isFinite(meas[k])) continue;
      const e = relErr(m[k], meas[k]);
      if (k !== 'final') errs.push({ name: `${name} ${k}`, e });
      row.metrics[k] = { trace: meas[k], harness: m[k], err: e };
      console.log(`${''.padEnd(40)} ${label.padEnd(22)} ${num(meas[k]).padStart(8)} ${num(m[k]).padStart(8)} ${pct(e)}`);
    }
    results.validation.push(row);
  }
  const abs = errs.filter((x) => x.e !== null).map((x) => Math.abs(x.e!)).sort((a, b) => a - b);
  const worst = errs.filter((x) => x.e !== null).sort((a, b) => Math.abs(b.e!) - Math.abs(a.e!))[0];
  console.log(`\nvalidation: n=${abs.length}  median |err| ${(abs[abs.length >> 1] * 100).toFixed(2)}%  max |err| ${(abs[abs.length - 1] * 100).toFixed(2)}% (${worst?.name})`);

  // Unity model (option 2 integrator) on Unity profiles, Unity order and recorded fixed steps
  console.log('\nunity50 model (input lag 1, recorded physics ticks) on Unity profiles vs Unity traces');
  const uerrs: number[] = [];
  for (const p of unityProfiles) {
    const o = runUnity50(p, p.fixed!, 1);
    const m = metrics(o.series);
    const meas = fix(p.meas.metrics);
    const pf = perFrame(o, p.meas.vel, true);
    const parts: string[] = [];
    for (const [k] of METRICS[p.scenario]) {
      const e = relErr(m[k], meas[k]);
      if (e !== null && k !== 'stopT') uerrs.push(Math.abs(e));
      parts.push(`${k} ${num(meas[k])}/${num(m[k])}`);
    }
    console.log(`  ${(p.source.split('/').pop()!).padEnd(40)} speed max ${pf.max.toExponential(1)} off ${pf.bad}/${p.n}  ${parts.join('  ')}`);
  }
  uerrs.sort((a, b) => a - b);
  console.log(`unity50 vs Unity (excl. stopT): median |err| ${(uerrs[uerrs.length >> 1] * 100).toFixed(2)}%  max ${(uerrs[uerrs.length - 1] * 100).toFixed(1)}%`);
}

// ---------------------------------------------------------------- scoring
function runMode(mode: string, p: Profile): Metrics {
  switch (mode) {
    case 'trace': return fix(p.meas.metrics); // the recorded Bevy trace itself (reference point)
    case 'bevy': return metrics(runBevy(candidate, overrides, p).series);
    case 'ideal': return metrics(runBevy(candidate, overrides, p, true).series);
    case 'scene50': return meanMetrics(PHASES.map((ph) => metrics(runScene50(candidate, overrides, p, ph).series)));
    case 'unity50': return meanMetrics(PHASES.map((ph) => metrics(runUnity50(p, fixedSteps(p, ph), inputLag).series)));
    default: throw new Error(`unknown mode ${mode}`);
  }
}

if (!flag('no-score')) {
  const uref = new Map<string, Metrics>();
  for (const [k, ps] of groups(unityProfiles)) uref.set(k, meanMetrics(ps.map((p) => fix(p.meas.metrics))));
  const bgroups = [...groups(bevyProfiles)].sort((a, b) => order(a[0], b[0]));
  const bevyMeas = new Map(bgroups.map(([k, ps]) => [k, meanMetrics(ps.map((p) => fix(p.meas.metrics)))]));
  const summary: string[] = [];

  for (const mode of modes) {
    console.log('\n' + '='.repeat(110));
    console.log(`SCORE  mode=${mode}  scene=${isInTree ? 'in-tree' : sceneDir}${paramsFile ? `  params=${paramsFile}` : ''}`);
    console.log(`  run on the Bevy frame profiles (mean of repeats) vs Unity reference traces (mean of repeats), same scenario x fps target`);
    console.log(`  nerr = |ln((cand + tol) / (unity + tol))|, tol 0.05 m / 0.02 s / 0.1 m/s;  score = 100 x mean nerr (~ mean % off; 0 = Unity)`);
    console.log('='.repeat(110));
    console.log(`${'scenario'.padEnd(5)} ${'metric'.padEnd(24)} ${'fps'.padStart(4)} ${'unity'.padStart(8)} ${'bevy now'.padStart(8)} ${'cand'.padStart(8)} ${'nerr'.padStart(6)}`);
    const nerrs: number[] = [];
    const fam = new Map<string, number[]>();
    const rows: any[] = [];
    const mm = new Map<string, Metrics>();
    for (const [k, ps] of bgroups) mm.set(k, meanMetrics(ps.map((p) => runMode(mode, p))));
    for (const sid of [...new Set(bgroups.map(([k]) => k.split('__')[0]))]) {
      for (const [mk, label] of METRICS[sid]) {
        for (const [k] of bgroups.filter(([k]) => k.startsWith(sid + '__'))) {
          const u = uref.get(k);
          if (!u) continue;
          const c = mm.get(k)![mk];
          const e = normErr(mk, c, u[mk]);
          nerrs.push(e);
          const f = `${SHORT[sid]} ${mk}`;
          fam.set(f, [...(fam.get(f) ?? []), e]);
          rows.push({ scenario: sid, metric: mk, fps: +k.split('fps')[1], unity: u[mk], bevyNow: bevyMeas.get(k)![mk], cand: c, nerr: e });
          console.log(`${SHORT[sid].padEnd(5)} ${label.padEnd(24)} ${k.split('fps')[1].padStart(4)} ${num(u[mk]).padStart(8)} ${num(bevyMeas.get(k)![mk]).padStart(8)} ${num(c).padStart(8)} ${e.toFixed(2).padStart(6)}`);
        }
      }
    }
    const score = (nerrs.reduce((a, b) => a + b, 0) / nerrs.length) * 100;
    console.log(`per family (mean nerr): ` + [...fam].map(([f, es]) => `${f} ${(es.reduce((a, b) => a + b, 0) / es.length).toFixed(2)}`).join(', '));
    console.log(`SCORE mode=${mode}: ${score.toFixed(1)}   (n=${nerrs.length}; lower is better, 0 = Unity)`);
    summary.push(`  ${mode.padEnd(8)} ${score.toFixed(1)}`);
    results.scores[mode] = { score, rows };
  }
  console.log('\nSUMMARY (score, lower = closer to Unity)\n' + summary.join('\n'));
}

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 1));
