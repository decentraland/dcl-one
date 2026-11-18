// Press-phase sweep for the S3 jump scenarios: where the input falls against the answer schedule.
// For each schedule (each trace of a stage run, fitted as in replay-check.ts, plus with --with-profiles the old Bevy
// jump profile of the same scenario), the whole consumed input is shifted by s = 0..fps frames (s idle frames first)
// and the scene is replayed on the unchanged dt and answer schedule. Jump metrics use the contact convention
// (lib/jump.ts runJumps, as stage.mjs with grounded "contact").
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/jump-sweep.ts --scenes <dir>[,<dir>...] --traces <run dir>
//     [--with-profiles] [--json <file>] [--quiet]
// Prints per scene and scenario/metric: own (s = 0 on the run's trace) | sweep mean [min p05 .. p95 max] | Unity, and a
// sweep score = 100 x mean nerr vs Unity over every sample (lib/jump.ts tolerances).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { JUMP_METRICS, meanJumps, nerr, runJumps, scenarioEps } from '../../lib/jump.ts';
import { loadProfiles, type InputRun, type Profile } from '../../lib/profile.ts';
import { fitTrace, traceProfile } from './tracefit.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const scenes = opt('scenes')!.split(',').map((s) => path.resolve(s));
const runDir = path.resolve(opt('traces')!);
const withProfiles = argv.includes('--with-profiles');
const quiet = argv.includes('--quiet');
const jsonOut = opt('json');
// --const NAME=v,NAME=v: constants.ts overrides (lib/scene.ts Overrides)
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const files = fs.readdirSync(runDir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => path.join(runDir, f));

const unity = new Map<string, any>();
for (const p of loadProfiles('unity-jump')) unity.set(p.scenario, [...(unity.get(p.scenario) ?? []), p.meas.jump]);
const oldBevy = new Map(loadProfiles('bevy-jump').map((p) => [p.scenario, p]));

const KEYS = ['takeoffLatency', 'apex', 'airtime', 'airDist', 'landSpeed', 'stopDist'] as const;
const TOL: Record<string, number> = Object.fromEntries(JUMP_METRICS.map(([k, , t]) => [k, t]));
const q = (s: number[], p: number) => s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))];
const HITCH = 0.075; // s: a frame this long (>= 4.5 frames at 60 fps) is a hitch, not a schedule phase
const f3 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(3));

function shifted(p: Profile, s: number): Profile {
  if (s === 0) return p;
  return { ...p, input: [[0, 0, 0, 0, 0, 0], ...p.input.map((x) => [x[0] + s, ...x.slice(1)] as InputRun)] };
}

function rowsOf(js: any) {
  const row: Record<string, number> = { airSegments: js.airSegments };
  js.jumps.forEach((j: any, k: number) => {
    for (const key of KEYS) if (typeof j[key] === 'number') row[`jump${k + 1}.${key}`] = j[key];
    if (k > 0 && j.takeoffT != null && js.jumps[k - 1].landT != null) row[`jump${k + 1}.gapFromPrevLand`] = j.takeoffT - js.jumps[k - 1].landT;
    if (j.keysAtLanding === false || j.keysAtLanding === 0) row[`jump${k + 1}.noKeysAtLanding`] = 1;
  });
  return row;
}

const out: any = { runDir, scenes: {} };
for (const scene of scenes) {
  const code = await bundleScene(scene, { constants: consts });
  let rises = 0, maxRise = 0, airFrames = 0, maxDrop = 0, riseSum = 0, bigRises = 0, bigDrops = 0;
  const res: Record<string, { own: Record<string, number>; samples: Record<string, number>[]; hitches: number }> = {};
  for (const file of files) {
    const t = traceProfile(file);
    fitTrace(code, t);
    const scen = t.header.scenario;
    const sources: Profile[] = [t.prof];
    if (withProfiles && oldBevy.has(scen)) sources.push(oldBevy.get(scen)!);
    const r = (res[scen] = { own: {}, samples: [] as Record<string, number>[], hitches: 0 });
    for (const [si, p] of sources.entries()) {
      const lastInput = p.input[p.input.length - 1][0];
      const S = Math.max(0, Math.min(p.fps, p.n - lastInput - Math.ceil(0.8 * p.fps)));
      for (let s = 0; s <= S; s++) {
        const ps = shifted(p, s);
        const o = runBevy(code, {}, ps);
        const js = runJumps(o, ps, scenarioEps(scen));
        const row = rowsOf(js);
        // a hitch (frame > HITCH s) between the first press and the last landing is not a schedule phase: skip it
        const t0 = js.jumps[0]?.pressT ?? 0, t1 = Math.max(...js.jumps.map((j: any) => j.landT ?? t0)) + 0.1;
        let tt = 0, hitch = false;
        for (let i = 0; i < ps.n; i++) { tt += i === 0 ? 0 : ps.dt[i]; if (tt >= t0 - 0.1 && tt <= t1 && ps.dt[i] > HITCH) hitch = true; }
        if (hitch && !(si === 0 && s === 0)) { r.hitches++; continue; }
        // smoothness in the air: applied vy rising from one frame to the next (gravity only lowers it)
        for (let i = 1; i < ps.n; i++) {
          if (o.y![i - 1] > 0.01 && o.y![i] > 0.01 && o.vy![i] > o.vy![i - 1] + 0.05) {
            const dv = o.vy![i] - o.vy![i - 1];
            rises++; riseSum += dv; if (dv > 0.3) bigRises++; maxRise = Math.max(maxRise, dv);
            if (process.env.SWEEP_RISE && dv > +process.env.SWEEP_RISE) console.log(`  rise ${scen} src${si} s${s} frame ${i} ${o.vy![i - 1].toFixed(2)} -> ${o.vy![i].toFixed(2)} y ${o.y![i].toFixed(3)}`);
          }
          if (o.y![i - 1] > 0.01 && o.y![i] > 0.01) { airFrames++; const dd = o.vy![i - 1] - o.vy![i]; maxDrop = Math.max(maxDrop, dd); if (dd > 2) bigDrops++; }
        }
        if (si === 0 && s === 0) r.own = row;
        if (process.env.SWEEP_DUMP && scen.includes(process.env.SWEEP_DUMP)) console.log(`  dump ${scen} src${si} s${s} ${JSON.stringify(row)}`);
        r.samples.push(row);
      }
    }
  }
  // summary + sweep score vs Unity
  let sum = 0, cnt = 0;
  const fam: Record<string, [number, number]> = {};
  const width: Record<string, [number, number]> = {};
  const summary: any = {};
  for (const [scen, r] of Object.entries(res)) {
    const u = unity.has(scen) ? meanJumps(unity.get(scen)) : null;
    const keys = [...new Set(r.samples.flatMap((x) => Object.keys(x)))].filter((k) => !k.endsWith('noKeysAtLanding')).sort();
    summary[scen] = { _hitchesSkipped: r.hitches } as any;
    for (const k of keys) {
      const xs = r.samples.map((x) => x[k]).filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
      if (!xs.length) continue;
      const [, jn, mk] = /^jump(\d+)\.(.+)$/.exec(k) ?? [];
      let uv: number | null = null;
      if (u && jn) uv = (u.jumps[+jn - 1] as any)?.[mk] ?? null;
      if (u && k === 'airSegments') uv = u.airSegments;
      if (mk === 'stopDist' && u && !(u.jumps[+jn - 1] as any)?.keysAtLanding === false) { /* scored only when Unity holds no key */ }
      if (mk === 'stopDist' && u && (u.jumps[+jn - 1] as any)?.keysAtLanding !== 0) uv = null;
      const d = { n: xs.length, own: r.own[k] ?? null, mean: xs.reduce((a, b) => a + b, 0) / xs.length, min: xs[0], p05: q(xs, 0.05), p50: q(xs, 0.5), p95: q(xs, 0.95), max: xs[xs.length - 1], unity: uv };
      summary[scen][k] = d;
      if (uv != null && mk && TOL[mk] != null) for (const x of xs) { const e = nerr(x, uv, TOL[mk]); sum += e; cnt++; fam[mk] ??= [0, 0]; fam[mk][0] += e; fam[mk][1]++; }
      if (['apex', 'airtime', 'airDist'].includes(mk)) { width[mk] ??= [0, 0]; width[mk][0] += d.p95 - d.p05; width[mk][1]++; }
      if (!quiet) console.log(`${path.basename(scene).padEnd(12)} ${scen.padEnd(32)} ${k.padEnd(22)} own ${f3(d.own)} | mean ${f3(d.mean)} [${f3(d.min)} ${f3(d.p05)} .. ${f3(d.p95)} ${f3(d.max)}] n${d.n} | unity ${f3(uv)}`);
    }
  }
  const score = (100 * sum) / cnt;
  const famStr = Object.entries(fam).map(([k, [a, n]]) => `${k} ${((100 * a) / n).toFixed(1)}`).join(', ');
  const widthStr = Object.entries(width).map(([k, [a, n]]) => `${k} ${(a / n).toFixed(3)}`).join(', ');
  console.log(`${path.basename(scene)}${Object.keys(consts).length ? ' ' + JSON.stringify(consts) : ''}: S3 sweep score vs Unity ${score.toFixed(2)} (${cnt} samples x metrics) | ${famStr} | p05-p95 width: ${widthStr} | air vy rises ${((100 * rises) / airFrames).toFixed(2)} % of air frames (mean ${(riseSum / Math.max(1, rises)).toFixed(2)}, > 0.3 m/s ${((100 * bigRises) / airFrames).toFixed(2)} %, max ${maxRise.toFixed(2)}), drops > 2 m/s ${bigDrops} (max ${maxDrop.toFixed(2)})`);
  out.scenes[scene] = { score, fam, width, rises, maxRise, airFrames, maxDrop, riseSum, bigRises, bigDrops, summary };
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 1));
