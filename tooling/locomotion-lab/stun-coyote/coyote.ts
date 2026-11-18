// Coyote window: harness (ideal, 60 fps) vs recorded runs on the ledge scenarios.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx stun-coyote/coyote.ts --scene <src> [--const K=v,...]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { runDj, scenarioProfile, setQuantize, type Scenario } from '../harness/lib/dj.ts';
import { ROOT } from '../harness/lib/profile.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
setQuantize('ceil');
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });

// reference outcome of a recorded run: first press after t=0; coyote = a launch without a held height
function refRun(file: string) {
  const L = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'frame');
  let leave = -1, press = -1;
  for (let i = 1; i < L.length; i++) {
    if (leave < 0 && L[i - 1].grounded && !L[i].grounded) leave = i;
    if (press < 0 && L[i].in.jump && !L[i - 1].in.jump) press = i;
  }
  if (press < 0) return { leaveT: L[leave]?.t, cls: '-', dT: null as number | null };
  let maxV = 0, hover = 0;
  for (let i = press; i < L.length && L[i].t < L[press].t + 0.4; i++) {
    const v = L[i].extra.vel_gravity_y; maxV = Math.max(maxV, v);
    if (!L[i].grounded && Math.abs(v) < 1e-3) hover++;
  }
  const cls = hover >= 3 ? 'air' : maxV > 5 ? (press < leave ? 'ground' : 'coyote') : '?';
  return { leaveT: L[leave].t, cls, dT: L[press].t - L[leave].t };
}

function run(sc: Scenario, h: number, r: number, prePhase = 0) {
  const p: any = { ...scenarioProfile(sc), ledge: { h, r } };
  if (prePhase) p.pre_phase = prePhase;
  const o = runBevy(code, {}, p, true);
  const i = o.series.x.findIndex((x, k) => Math.hypot(x, o.series.z[k]) >= r);
  const js = runDj(o, p);
  const pr = js.presses[0];
  return { leaveT: i >= 0 ? o.series.t[i] : NaN, cls: pr?.open ?? '-', dT: pr ? pr.t - o.series.t[i] : null };
}

const sets = [
  { dir: 'scenarios-geo/ledge/dj-near', traces: 'traces/geo-unity/ledge/dj-near/unity', h: 4.7, r: 1.1 },
  { dir: 'scenarios-geo/ledge/h2', traces: 'traces/geo-unity/ledge/h2/unity', h: 2, r: +(opt('r4', '4.1'))! },
  { dir: 'scenarios-geo/ledge/h4.7', traces: 'traces/geo-unity/ledge/h4.7/unity', h: 4.7, r: +(opt('r4', '4.1'))! },
];
let ok = 0, split = 0, n = 0;
const f2 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(3));
for (const s of sets) {
  for (const f of fs.readdirSync(path.join(ROOT, s.dir)).filter((f) => f.endsWith('.json') && /press|coyote|airjump/.test(f)).sort()) {
    const sc: Scenario = JSON.parse(fs.readFileSync(path.join(ROOT, s.dir, f), 'utf8'));
    const key = f.replace(/\.json$/, '');
    const refs = fs.readdirSync(path.join(ROOT, s.traces)).filter((u) => u.startsWith(key + '__')).sort().map((u) => refRun(path.join(ROOT, s.traces, u)));
    const hz = run(sc, s.h, s.r);
    const rc = new Set(refs.map((x) => x.cls));
    const match = rc.has(hz.cls);
    n++; if (match) ok++; if (rc.size > 1) split++;
    console.log(`${key.padEnd(30)} ref ${refs.map((x) => `${x.cls}(leave ${f2(x.leaveT)} d ${f2(x.dT)})`).join(' ').padEnd(64)} harness ${hz.cls.padEnd(7)} leave ${f2(hz.leaveT)} d ${f2(hz.dT)} ${match ? 'OK' : 'FAIL'}`);
  }
}
console.log(`first press class = reference in ${ok}/${n} scenarios (${split} split in the reference)`);

// sweep: press (0.1 s tap) d frames after the harness leave, over step phases; class by d
if (argv.includes('--sweep')) {
  const base: Scenario = JSON.parse(fs.readFileSync(path.join(ROOT, 'scenarios-geo/ledge/h4.7/ledge-h4.7-jog-coyote-p0.06.json'), 'utf8'));
  const free = { ...base, events: [base.events[0], base.events[3]] };
  const rows: Record<number, Map<string, number>> = {};
  for (const ph of [0, 0.004, 0.008, 0.012, 0.016]) for (const r of [4.0, 4.05, 4.1, 4.15, 4.2]) {
    const lv = run(free, 4.7, r, ph).leaveT;
    for (let d = 0; d <= 12; d++) {
      const t = lv + d / 60;
      const sc = { ...base, events: [base.events[0], { ...base.events[1], t: t - 1e-4 }, { ...base.events[2], t: t + 0.1 - 1e-4 }, base.events[3]] };
      const o = run(sc, 4.7, r, ph);
      const k = Math.round((o.dT ?? NaN) * 60);
      (rows[k] ??= new Map()).set(o.cls, (rows[k].get(o.cls) ?? 0) + 1);
    }
  }
  for (const [k, m] of Object.entries(rows).sort((a, b) => +a[0] - +b[0])) console.log(`press ${k} frames after leave: ${[...m].map(([c, v]) => `${c} x${v}`).join(', ')}`);
}
