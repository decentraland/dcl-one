const LAB = decodeURIComponent(new URL('../../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Offline per-tick cost of a movement-scene src in V8 (Node): the cost guard of stages/README.txt §3.
//
// Every recorded Bevy profile is replayed with the scene answering every frame (ideal mode); two scenarios:
//   horizontal = profiles/bevy (jog/run/walk, 30/60/144 fps), jump = profiles/bevy-jump.
// Per scene and scenario:
//   us/tick  wall time inside SceneInstance.tick() (scene systems + the stand-in's raycast delivery, which is the
//            same code for every scene; the bundle's per-run instantiation is NOT included), median of the rounds
//            after 2 warm-up rounds; scenes are interleaved per round so machine drift hits all of them alike;
//   casts    raycasts the scene keeps registered per tick (all continuous, so = casts the engine runs per tick):
//            total, active (maxDistance > 0) and avatar (RS_AVATAR shape casts, the dearer kind). Deterministic.
//
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/cpu-bench.ts \
//       --baseline stages/_pred/cpu-baseline.json --json stages/_pred/cpu.json [<candidate src>]   # the guard
//   ... cpu-bench.ts --write-baseline stages/_pred/cpu-baseline.json --baseline-src harness/baseline-scene  # re-anchor
//   ... cpu-bench.ts <src> [<src> ...]                                                               # plain table
// The candidate defaults to the in-tree src. The guard measures the baseline's src again in the same process and
// FAILS (exit 1) when, for either scenario, candidate us/tick > X * baseline us/tick (X = --max-ratio, 1.5) or
// active casts/tick > X * the baseline's. The stored absolute numbers are only a drift check of the machine
// (WARN when the baseline re-measures outside 0.75..1.33 of them). Paths are relative to tooling/locomotion-lab.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bundleScene, costCounters, resetCostCounters } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles } from '../../lib/profile.ts';
import type { Profile } from '../../lib/profile.ts';

const LOCO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TREE_SRC = path.resolve(LOCO, '../../rendering/bevy-explorer/source/movement-scene/src');
const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const flag = (n: string) => { const i = argv.indexOf(n); if (i < 0) return false; argv.splice(i, 1); return true; };
const baselineF = opt('--baseline');
const writeBaselineF = opt('--write-baseline');
const baselineSrcArg = opt('--baseline-src');
const jsonOut = opt('--json');
const rounds = Number(opt('--rounds') ?? 9);
const X = Number(opt('--max-ratio') ?? 1.5);
const rel = (p: string) => path.relative(LOCO, p).replace(/\\/g, '/');
const abs = (p: string) => path.resolve(LOCO, p);

const SCENARIOS: Record<string, Profile[]> = { horizontal: loadProfiles('bevy'), jump: loadProfiles('bevy-jump') };

function srcHash(dir: string) {
  const h = createHash('sha256');
  for (const f of fs.readdirSync(dir).filter((f) => /\.(ts|tsx)$/.test(f)).sort()) h.update(f).update(fs.readFileSync(path.join(dir, f)));
  return h.digest('hex').slice(0, 16);
}

type Row = { usPerTick: number; usMin: number; ticks: number; castsPerTick: number; activeCastsPerTick: number; avatarCastsPerTick: number };
async function bench(srcs: string[]): Promise<Record<string, Record<string, Row>>> {
  const codes = await Promise.all(srcs.map((s) => bundleScene(s)));
  const us: Record<string, Record<string, number[]>> = {};
  const casts: Record<string, Record<string, Omit<Row, 'usPerTick' | 'usMin'>>> = {};
  for (let round = 0; round < rounds; round++) {
    for (const [sc, ps] of Object.entries(SCENARIOS)) {
      // each sample >= ~50k ticks (one pass of the horizontal profiles is only ~5.6k), order alternated per round
      const reps = Math.max(1, Math.ceil(50_000 / ps.reduce((a, p) => a + p.n + 60, 0)));
      const order = srcs.map((_, k) => k);
      if (round % 2) order.reverse();
      for (const k of order) {
        resetCostCounters();
        for (let rep = 0; rep < reps; rep++) for (const p of ps) runBevy(codes[k], {}, p, true);
        const c = { ...costCounters };
        ((us[srcs[k]] ??= {})[sc] ??= []).push((c.tickMs * 1000) / c.ticks);
        (casts[srcs[k]] ??= {})[sc] = {
          ticks: c.ticks, castsPerTick: +(c.casts / c.ticks).toFixed(3),
          activeCastsPerTick: +(c.activeCasts / c.ticks).toFixed(3), avatarCastsPerTick: +(c.avatarCasts / c.ticks).toFixed(3),
        };
      }
    }
  }
  const out: Record<string, Record<string, Row>> = {};
  for (const s of srcs) {
    for (const sc of Object.keys(SCENARIOS)) {
      const v = us[s][sc].slice(2).sort((a, b) => a - b);
      (out[s] ??= {})[sc] = { usPerTick: +v[Math.floor(v.length / 2)].toFixed(3), usMin: +v[0].toFixed(3), ...casts[s][sc] };
    }
  }
  return out;
}

const fmt = (r: Row) => `${r.usPerTick.toFixed(2)} us/tick (min ${r.usMin.toFixed(2)}), casts/tick ${r.castsPerTick} `
  + `(active ${r.activeCastsPerTick}, avatar ${r.avatarCastsPerTick}), ${r.ticks} ticks/round`;

// ------------------------------------------------------------ write a baseline
if (writeBaselineF) {
  const src = abs(baselineSrcArg ?? 'harness/baseline-scene');
  const res = (await bench([src]))[src];
  let gitRev: string | null = null;
  try { gitRev = execSync('git -C ' + REPO + ' log -1 --format="%h %s" 219bc65f9').toString().trim(); } catch {}
  const base = {
    what: 'cpu-bench.ts baseline: the movement scene the guard compares candidates against (same-process ratio)',
    src: rel(src), srcHash: srcHash(src),
    srcNote: rel(src) === 'harness/baseline-scene' ? `= rendering/bevy-explorer/source/movement-scene/src at ${gitRev} (the deployed basiccontroller.dcl.eth code)` : undefined,
    maxRatio: X, rounds, node: process.version, measuredAt: new Date().toISOString(),
    scenarios: res,
  };
  fs.mkdirSync(path.dirname(abs(writeBaselineF)), { recursive: true });
  fs.writeFileSync(abs(writeBaselineF), JSON.stringify(base, null, 1));
  for (const [sc, r] of Object.entries(res)) console.log(`baseline ${sc.padEnd(10)} ${fmt(r)}`);
  console.log(`wrote ${writeBaselineF}`);
  process.exit(0);
}

// ------------------------------------------------------------ plain table
if (!baselineF) {
  const srcs = (argv.length ? argv : [TREE_SRC]).map(abs);
  const res = await bench(srcs);
  for (const s of srcs) {
    console.log(rel(s));
    for (const [sc, r] of Object.entries(res[s])) console.log(`  ${sc.padEnd(10)} ${fmt(r)}`);
  }
  process.exit(0);
}

// ------------------------------------------------------------ the guard
const base = JSON.parse(fs.readFileSync(abs(baselineF), 'utf8'));
const baseSrc = abs(base.src);
const cand = abs(argv[0] ?? TREE_SRC);
const res = await bench([baseSrc, cand]);
const checks: any[] = [];
const warn: string[] = [];
if (srcHash(baseSrc) !== base.srcHash) warn.push(`baseline src ${base.src} changed since the baseline was written (hash ${srcHash(baseSrc)} != ${base.srcHash})`);
for (const sc of Object.keys(SCENARIOS)) {
  const b = res[baseSrc][sc], c = res[cand][sc], stored = base.scenarios[sc];
  const drift = b.usPerTick / stored.usPerTick;
  if (drift < 0.75 || drift > 1.33) warn.push(`${sc}: baseline re-measured ${b.usPerTick} us vs stored ${stored.usPerTick} us (x${drift.toFixed(2)}): machine load or Node changed; the ratio still holds`);
  const r = c.usPerTick / b.usPerTick;
  checks.push({ scenario: sc, metric: 'usPerTick', baseline: b.usPerTick, candidate: c.usPerTick, ratio: +r.toFixed(3), max: X, pass: r <= X });
  const rc = b.activeCastsPerTick > 0 ? c.activeCastsPerTick / b.activeCastsPerTick : (c.activeCastsPerTick > 0 ? Infinity : 1);
  checks.push({ scenario: sc, metric: 'activeCastsPerTick', baseline: b.activeCastsPerTick, candidate: c.activeCastsPerTick,
    ratio: +rc.toFixed(3), max: X, pass: rc <= X, detail: `total ${b.castsPerTick} -> ${c.castsPerTick}, avatar ${b.avatarCastsPerTick} -> ${c.avatarCastsPerTick}` });
}
const pass = checks.every((c) => c.pass);
for (const c of checks) {
  console.log(`${c.pass ? 'PASS' : 'FAIL'} [cpu] ${c.scenario} ${c.metric}: candidate ${c.candidate} vs baseline ${c.baseline} = x${c.ratio} (max x${c.max})${c.detail ? `; ${c.detail}` : ''}`);
}
for (const w of warn) console.log(`WARN [cpu] ${w}`);
console.log(`${pass ? 'CPU PASS' : 'CPU FAIL'}: ${rel(cand)} vs baseline ${base.src} (offline, Node ${process.version}, stand-in ECS included; not the client)`);
if (jsonOut) {
  fs.mkdirSync(path.dirname(abs(jsonOut)), { recursive: true });
  fs.writeFileSync(abs(jsonOut), JSON.stringify({
    candidate: rel(cand), candidateHash: srcHash(cand), baseline: base.src, maxRatio: X, rounds, node: process.version,
    measuredAt: new Date().toISOString(), pass, checks, warnings: warn, rows: { baseline: res[baseSrc], candidate: res[cand] },
  }, null, 1));
}
process.exit(pass ? 0 : 1);
