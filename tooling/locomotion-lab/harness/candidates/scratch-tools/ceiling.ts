// Ceiling check (stages/S3-investigation.txt): replay S3 traces' own schedules with a flat ceiling for the feet at
// height C (lib/engines.ts runBevy honours profile.ceiling) and measure how long the avatar stays pressed against it
// and when it lands. usage: tsx ceiling.ts <C> label=dir ... -- trace.jsonl ...
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { fitTrace, traceProfile } from './tracefit.ts';
const argv = process.argv.slice(2);
const C = +argv[0];
const sep = argv.indexOf('--');
const scenes = argv.slice(1, sep).map((s) => s.split('='));
const files = argv.slice(sep + 1);
for (const [label, dir] of scenes) {
  const code = await bundleScene(path.resolve(dir));
  const rows: string[] = [];
  for (const f of files) {
    const t = traceProfile(f);
    fitTrace(code, t);
    const free = runBevy(code, {}, t.prof);
    (t.prof as any).ceiling = C;
    const o = runBevy(code, {}, t.prof);
    delete (t.prof as any).ceiling;
    const y = o.y!, dt = t.prof.dt;
    const t0 = y.findIndex((v) => v > 1e-4);
    let hang = 0, land = -1, tAir = 0;
    for (let i = t0; i < y.length; i++) { if (y[i] >= C - 0.01) hang += dt[i]; if (y[i] <= 1e-4) { land = i; break; } tAir += dt[i]; }
    const fy = free.y!; let fl = 0; for (let i = t0; i < fy.length; i++) { if (fy[i] <= 1e-4) break; fl += dt[i]; }
    rows.push(`${path.basename(f).replace(/__fps60__r1.jsonl/, '').padEnd(32)} hang ${hang.toFixed(3)} s  air ${tAir.toFixed(3)} s (free ${fl.toFixed(3)})`);
  }
  console.log(`${label} ceiling ${C} m`); for (const r of rows) console.log('  ' + r);
}
