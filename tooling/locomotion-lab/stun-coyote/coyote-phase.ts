// Coyote per recorded run at the same 50 Hz phase: for each run, the harness (ideal, 60 fps) is placed so that it
// leaves the ledge on the same frame and has the same step difference between the leave and the press frames as the
// recorded tick difference; then the class of the first press is compared.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx stun-coyote/coyote-phase.ts <scene dir with __steps hook>
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { runDj, scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
import { ROOT } from '../harness/lib/profile.ts';
setQuantize('ceil');
const code = await bundleScene(path.resolve(process.argv[2]), { constants: Object.fromEntries((process.argv[3] ?? "").split(",").filter(Boolean).map((kv) => { const [k, v] = kv.split("="); return [k, +v]; })) });
const G = globalThis as any;
function refRun(file: string) {
  const L = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'frame');
  let leave = -1, press = -1;
  for (let i = 1; i < L.length; i++) {
    if (leave < 0 && L[i - 1].grounded && !L[i].grounded) leave = i;
    if (press < 0 && L[i].in.jump && !L[i - 1].in.jump) press = i;
  }
  let maxV = 0, hover = 0;
  for (let i = press; i < L.length && L[i].t < L[press].t + 0.4; i++) {
    const v = L[i].extra.vel_gravity_y; maxV = Math.max(maxV, v);
    if (!L[i].grounded && Math.abs(v) < 1e-3) hover++;
  }
  return { leave, press, D: L[press].extra.physics_tick - L[leave].extra.physics_tick, cls: hover >= 3 ? 'air' : maxV > 5 ? 'coyote' : '?' };
}
const sets = [
  { dir: 'scenarios-geo/ledge/dj-near', traces: 'traces/geo-unity/ledge/dj-near/unity', h: 4.7, rs: [0.95, 1.3] },
  { dir: 'scenarios-geo/ledge/h2', traces: 'traces/geo-unity/ledge/h2/unity', h: 2, rs: [3.8, 4.4] },
  { dir: 'scenarios-geo/ledge/h4.7', traces: 'traces/geo-unity/ledge/h4.7/unity', h: 4.7, rs: [3.8, 4.4] },
];
let n = 0, ok = 0, nophase = 0;
for (const s of sets) for (const f of fs.readdirSync(path.join(ROOT, s.dir)).filter((f) => /press|coyote|airjump/.test(f)).sort()) {
  const sc = JSON.parse(fs.readFileSync(path.join(ROOT, s.dir, f), 'utf8'));
  const key = f.replace(/\.json$/, '');
  for (const u of fs.readdirSync(path.join(ROOT, s.traces)).filter((u) => u.startsWith(key + '__')).sort()) {
    const ref = refRun(path.join(ROOT, s.traces, u));
    let found: any = null;
    search: for (let r = s.rs[0]; r <= s.rs[1] + 1e-9; r += 0.01) for (let k = 0; k < 10; k++) {
      const ph = k * 0.002;
      const p: any = { ...scenarioProfile(sc), ledge: { h: s.h, r } };
      if (ph) p.pre_phase = ph;
      G.__steps = [];
      const o = runBevy(code, {}, p, true);
      const steps: number[] = G.__steps.slice(60 + (ph ? 1 : 0));
      const lv = o.series.x.findIndex((x: number, q: number) => Math.hypot(x, o.series.z[q]) >= r);
      if (lv !== ref.leave) continue;
      const D = steps[ref.press] - steps[lv];
      if (D !== ref.D) continue;
      found = { r, ph, D, cls: runDj(o, p).presses[0].open };
      break search;
    }
    n++;
    if (!found) { nophase++; console.log(`${u.padEnd(44)} ref ${ref.cls} D ${ref.D} (leave f${ref.leave} press f${ref.press}): no harness phase`); continue; }
    if (found.cls === ref.cls) ok++;
    console.log(`${u.padEnd(44)} ref ${ref.cls.padEnd(6)} D ${ref.D}  harness ${found.cls.padEnd(6)} D ${found.D} (r ${found.r.toFixed(2)} pre_phase ${found.ph.toFixed(3)}) ${found.cls === ref.cls ? 'OK' : 'FAIL'}`);
  }
}
console.log(`phase-matched runs: class = reference in ${ok}/${n - nophase} (${nophase} runs without a matching phase)`);
