import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
const [scene, file, h, r, t0, t1, cst] = process.argv.slice(2);
setQuantize('ceil');
const consts = Object.fromEntries((cst ?? '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(scene), { constants: consts });
const sc = JSON.parse(fs.readFileSync(file, 'utf8'));
const p: any = { ...scenarioProfile(sc), ledge: { h: +h, r: +r } };
const G = globalThis as any; G.__steps = [];
const o = runBevy(code, {}, p, true);
const steps = G.__steps.slice(60);
for (let i = 0; i < o.series.t.length; i++) if (o.series.t[i] >= +t0 && o.series.t[i] <= +t1)
  console.log(`f${i} t ${o.series.t[i].toFixed(3)} step ${steps[i] ?? '-'} x ${o.series.x[i].toFixed(3)} y ${o.y![i].toFixed(3)} vy ${o.vy![i].toFixed(2)} hs ${Math.hypot(o.series.vx[i], o.series.vz[i]).toFixed(2)} anim ${o.anim![i].split('/').pop()}`);
