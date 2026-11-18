// Coyote sweep in step terms: class vs (step of the press frame - step of the leave frame), over 50 Hz phases.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { runDj, scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
import { ROOT } from '../harness/lib/profile.ts';
setQuantize('ceil');
const code = await bundleScene(path.resolve(process.argv[2]));
const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'scenarios-geo/ledge/h4.7/ledge-h4.7-jog-coyote-p0.06.json'), 'utf8'));
const G = globalThis as any;
function run(sc: any, r: number, ph: number) {
  const p: any = { ...scenarioProfile(sc), ledge: { h: 4.7, r } };
  if (ph) p.pre_phase = ph;
  G.__steps = [];
  const o = runBevy(code, {}, p, true);
  const off = 60 + (ph ? 1 : 0);
  const steps: number[] = G.__steps.slice(off);
  const lv = o.series.x.findIndex((x: number, k: number) => Math.hypot(x, o.series.z[k]) >= r);
  return { o, p, lv, steps };
}
const rows: Record<string, Map<string, number>> = {};
for (const ph of [0, 0.003, 0.007, 0.01, 0.013, 0.017]) for (const r of [4.0, 4.05, 4.1, 4.15, 4.2]) {
  const free = { ...base, events: [base.events[0], base.events[3]] };
  const f = run(free, r, ph);
  for (let d = 4; d <= 11; d++) {
    const pf = f.lv + d;
    const t = pf / 60;
    const sc = { ...base, events: [base.events[0], { ...base.events[1], t: t - 1e-4 }, { ...base.events[2], t: t + 0.1 }, base.events[3]] };
    const g = run(sc, r, ph);
    const js = runDj(g.o, g.p);
    const pi = Math.ceil(t * 60 - 1e-4 * 60 - 1e-6);
    const k = `frames ${d} steps ${g.steps[pi] - g.steps[g.lv]}`;
    (rows[k] ??= new Map()).set(js.presses[0].open, (rows[k].get(js.presses[0].open) ?? 0) + 1);
  }
}
for (const [k, m] of Object.entries(rows).sort()) console.log(`${k}: ${[...m].map(([c, v]) => `${c} x${v}`).join(', ')}`);
