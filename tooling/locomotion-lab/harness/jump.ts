// Jump validation and scoring: the REAL movement-scene code replayed on the jump suite (scenarios-jump),
// scored on jump metrics against the Unity jump traces.
//
//   pnpm dlx tsx harness/jump.ts [options]          (from tooling/locomotion-lab; run harness/extract.ts first)
//
//   --scenes <dir,dir,...>  movement-scene src/ copies to score (default: jump/head-src, candidates/scratch-c, -d, -e)
//   --modes <list>          udt  - Unity jump profile (Unity frame dt and consumed input, jump included) with the
//                                  matching Bevy jump trace's answer schedule (reply frames, by frame index)
//                           bevy - Bevy jump profile: Bevy frame dt, Bevy input timing and answer schedule
//                           (default udt,bevy)
//   --scenario <text>       only scenarios whose id contains <text>
//   --validate <dir>        scene to validate against the Bevy jump traces (default jump/head-src = the scene
//                           the Bevy jump traces were recorded with); --no-validate skips
//   --rows                  print every per-scenario row
//   --json <file>           write all numbers
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from './lib/scene.ts';
import { runBevy } from './lib/engines.ts';
import { decodeInput, HARNESS, loadProfiles, type Profile } from './lib/profile.ts';
import { BEVY_GROUNDED_HEIGHT, compareJumps, GROUND_CONTACT, JUMP_METRICS, meanJumps, runJumps, traceJumps, withBevySchedule, type JumpSet, type MeanJumps } from './lib/jump.ts';
import { ROOT } from './lib/profile.ts';

const argv = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const flag = (name: string) => argv.includes(`--${name}`);
const H = (p: string) => path.join(HARNESS, p);
const scenes = (opt('scenes') ?? [H('jump/head-src'), H('candidates/scratch-c'), H('candidates/scratch-d'), H('candidates/scratch-e')].join(',')).split(',').map((s) => path.resolve(s));
const modes = opt('modes', 'udt,bevy')!.split(',');
const filter = opt('scenario', '')!;
const jsonOut = opt('json');
const label = (d: string) => (path.basename(d) === 'head-src' ? 'HEAD' : path.basename(d));

const bevyP = loadProfiles('bevy-jump').filter((p) => p.scenario.includes(filter));
const unityP = loadProfiles('unity-jump').filter((p) => p.scenario.includes(filter));
// Several Bevy repeats of a scenario (the 1sx4 20,40 recording has r1-r2) all count: bevy and trace modes average
// them; udt replays every Unity run on every Bevy repeat's answer schedule.
const bevyBy = new Map<string, Profile[]>();
for (const p of bevyP) bevyBy.set(p.scenario, [...(bevyBy.get(p.scenario) ?? []), p]);
const unityBy = new Map<string, Profile[]>();
for (const p of unityP) unityBy.set(p.scenario, [...(unityBy.get(p.scenario) ?? []), p]);
// Pairing (1sx4): Unity '<id>-on-unity' (keys released on Unity's own landing frame) is the Unity reference of the
// Bevy '<id>-on' trace and replaces Unity's '<id>-on' runs (released at Bevy's landing time, 0.07-0.10 s before Unity
// lands).
const paired: string[] = [];
for (const [s, ps] of [...unityBy]) {
  if (!s.endsWith('-on-unity')) continue;
  const on = s.slice(0, -'-unity'.length);
  unityBy.delete(s);
  unityBy.set(on, ps);
  paired.push(`${on} <- Unity ${s} (${ps.length} runs)`);
}
// A pair whose jump presses differ by more than PRESS_TOL in any Unity run is not the same input: skipped and listed
// (until the 0.9 s Bevy recording of 1sx4, jump-jog-W-hop3-tap: Unity re-pressed every 0.9 s, Bevy every 0.8 s).
const PRESS_TOL = 0.05;
const pressTimes = (p: Profile) => {
  const ins = decodeInput(p);
  const out: number[] = [];
  let t = 0;
  for (let i = 0; i < p.n; i++) {
    if (i > 0) t += p.dt[i];
    if (ins[i].jump && (i === 0 || !ins[i - 1].jump)) out.push(t);
  }
  return out;
};
const skipped: { scenario: string; bevy: number[][]; unity: number[][] }[] = [];
const ids = [...unityBy.keys()].filter((s) => bevyBy.has(s)).sort().filter((s) => {
  const bs = bevyBy.get(s)!.map(pressTimes), us = unityBy.get(s)!.map(pressTimes);
  if (bs.every((b) => us.every((u) => u.length === b.length && u.every((x, k) => Math.abs(x - b[k]) <= PRESS_TOL)))) return true;
  skipped.push({ scenario: s, bevy: bs, unity: us });
  return false;
});
const r2 = (x: number) => x.toFixed(2);
for (const l of paired) console.log(`pair: ${l}`);
for (const x of skipped) console.log(`skipped (jump presses differ > ${PRESS_TOL} s): ${x.scenario} Bevy ${x.bevy.map((b) => b.map(r2).join('/')).join(' | ')} Unity ${x.unity.map((u) => u.map(r2).join('/')).join(' | ')}`);
const results: any = { scenes, modes, validation: null, scores: {}, pairs: paired, skipped };
const f = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));

// ---------------------------------------------------------------- validation (Bevy replay vs Bevy jump traces)
if (!flag('no-validate')) {
  const vdir = path.resolve(opt('validate', H('jump/head-src'))!);
  const code = await bundleScene(vdir);
  console.log('='.repeat(110));
  console.log(`VALIDATION  ${vdir}`);
  console.log('  Bevy mode on each Bevy jump profile vs that trace: per-frame |v_harness - vel_requested| (x,y,z),');
  console.log('  frames whose grounded flag differs, and every jump metric (harness - trace)');
  console.log('='.repeat(110));
  let frames = 0, bad = 0, max = 0, gdiff = 0;
  const diffs: Record<string, number[]> = {};
  const worst: { name: string; k: string; d: number }[] = [];
  for (const p of bevyP) {
    const o = runBevy(code, {}, p);
    const vr = p.meas.vreq!, vy = p.meas.vreqY!;
    let pbad = 0, pmax = 0;
    for (let i = 0; i < p.n; i++) {
      const d = Math.hypot(o.vreq[2 * i] - vr[2 * i], o.vy![i] - vy[i], o.vreq[2 * i + 1] - vr[2 * i + 1]);
      pmax = Math.max(pmax, d);
      if (d > 1e-3) pbad++;
      if ((o.y![i] < BEVY_GROUNDED_HEIGHT) !== !!p.meas.grounded![i]) gdiff++;
    }
    frames += p.n; bad += pbad; max = Math.max(max, pmax);
    const h = runJumps(o, p, BEVY_GROUNDED_HEIGHT - 1e-9), t = p.meas.jump as JumpSet;
    t.jumps.forEach((tj, j) => {
      for (const [k] of JUMP_METRICS) {
        const a = tj[k], b = h.jumps[j]?.[k];
        if (typeof a !== 'number' || typeof b !== 'number') continue;
        (diffs[k] ??= []).push(Math.abs(b - a));
        worst.push({ name: `${p.scenario} #${j + 1}`, k, d: Math.abs(b - a) });
      }
    });
    if (pbad || h.airSegments !== t.airSegments) console.log(`  ${p.scenario.padEnd(34)} off ${pbad}/${p.n} max ${pmax.toExponential(1)} segs trace ${t.airSegments} harness ${h.airSegments}`);
  }
  console.log(`per-frame velocity: ${bad}/${frames} frames off by > 1 mm/s, max ${max.toExponential(1)}; grounded flag differs on ${gdiff} frames`);
  for (const [k, ds] of Object.entries(diffs)) {
    ds.sort((a, b) => a - b);
    console.log(`  ${k.padEnd(16)} n=${ds.length}  median |harness-trace| ${ds[ds.length >> 1].toFixed(4)}  max ${ds[ds.length - 1].toFixed(4)}`);
  }
  results.validation = { scene: vdir, frames, bad, max, gdiff, diffs };
}

// ---------------------------------------------------------------- scoring
const uref = new Map<string, MeanJumps>(ids.map((s) => [s, meanJumps(unityBy.get(s)!.map((p) => p.meas.jump as JumpSet))]));
// the recorded Bevy traces, re-read with Unity's landing convention (ground contact, not Bevy's 0.05 m flag)
const contactJumps = (p: Profile) => {
  const frames = fs.readFileSync(path.join(ROOT, p.source), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'frame');
  const g0 = frames[0].pos[1];
  return traceJumps(frames.map((x: any) => ({ ...x, grounded: x.pos[1] - g0 <= GROUND_CONTACT })));
};
const bevyNow = new Map<string, MeanJumps>(ids.map((s) => [s, meanJumps(bevyBy.get(s)!.map(contactJumps))]));

function runCand(code: string, mode: string, sid: string): MeanJumps {
  if (mode === 'trace') return bevyNow.get(sid)!;
  if (mode === 'bevy') {
    return meanJumps(bevyBy.get(sid)!.map((p) => runJumps(runBevy(code, {}, p), p)));
  }
  if (mode === 'udt') {
    return meanJumps(unityBy.get(sid)!.flatMap((u) => bevyBy.get(sid)!.map((b) => {
      const p = withBevySchedule(u, b);
      return runJumps(runBevy(code, {}, p), p);
    })));
  }
  throw new Error(`unknown mode ${mode}`);
}

const cands: { name: string; code: string | null }[] = [{ name: 'bevy-trace', code: null }];
for (const s of scenes) cands.push({ name: label(s), code: await bundleScene(s) });
const table: Record<string, Record<string, MeanJumps>> = {};
const summary: string[] = [];
for (const mode of modes) {
  for (const c of cands) {
    if (!c.code && mode !== modes[0]) continue; // the recorded Bevy traces are mode-independent
    const m = c.code ? mode : 'trace';
    const name = c.code ? `${c.name}/${mode}` : c.name;
    const all: number[] = [];
    const fam = new Map<string, number[]>();
    const rows: any[] = [];
    for (const sid of ids) {
      const cm = runCand(c.code!, m, sid);
      (table[sid] ??= {})[name] = cm;
      for (const r of compareJumps(cm, uref.get(sid)!)) {
        all.push(r.nerr);
        fam.set(r.metric, [...(fam.get(r.metric) ?? []), r.nerr]);
        rows.push({ scenario: sid, ...r });
      }
    }
    const score = (all.reduce((a, b) => a + b, 0) / all.length) * 100;
    const famS = [...fam].map(([k, es]) => `${k} ${(100 * es.reduce((a, b) => a + b, 0) / es.length).toFixed(1)}`).join(', ');
    summary.push(`  ${name.padEnd(22)} ${score.toFixed(1).padStart(6)}   (n=${all.length})  ${famS}`);
    const worst = [...rows].sort((a, b) => b.nerr - a.nerr).slice(0, 8);
    results.scores[name] = { score, families: Object.fromEntries([...fam].map(([k, es]) => [k, es.reduce((a, b) => a + b, 0) / es.length])), rows, worst };
  }
}

// per scenario: first jump (and jump count) for Unity, Bevy trace and each candidate
const cols = Object.keys(table[ids[0]] ?? {});
if (flag('rows')) {
  console.log('\nPER SCENARIO, jump 1: latency / apex / airtime / airDist / landSpeed [stopDist]; jumps = takeoffs counted');
  for (const sid of ids) {
    const fmt = (m: MeanJumps) => {
      const j = m.jumps[0];
      return `${f(j.takeoffLatency, 3)} ${f(j.apex)} ${f(j.airtime)} ${f(j.airDist)} ${f(j.landSpeed)}${j.stopDist != null && !j.keysAtLanding ? ` [${f(j.stopDist)}]` : ''} n${m.jumps.filter((x) => (x.tookOff ?? 0) > 0).length}/${m.airSegments}`;
    };
    console.log(`${sid}`);
    console.log(`    ${'unity'.padEnd(22)} ${fmt(uref.get(sid)!)}`);
    for (const c of cols) console.log(`    ${c.padEnd(22)} ${fmt(table[sid][c])}`);
  }
}
console.log('\nJUMP SCORE vs Unity jump traces (100 x mean nerr; 0 = Unity), per metric family');
console.log(summary.join('\n'));
for (const [name, s] of Object.entries<any>(results.scores)) {
  console.log(`  worst ${name}: ` + s.worst.slice(0, 5).map((r: any) => `${r.scenario.replace('jump-', '')}#${r.jump} ${r.metric} ${f(r.cand)} vs ${f(r.unity)}`).join('; '));
}
results.table = table;
results.unity = Object.fromEntries(uref);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 1));
