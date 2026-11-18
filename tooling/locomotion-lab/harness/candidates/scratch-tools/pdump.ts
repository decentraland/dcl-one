// Per-frame dump of a scene replayed on a jump profile (profiles/bevy-jump/<name>.json or a trace), input shifted by s.
//   tsx pdump.ts <scene> <profile.json|trace.jsonl> <shift> [from:to]   (a scene with DBG console.log lines prints them per tick)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import type { InputRun, Profile } from '../../lib/profile.ts';
import { fitTrace, traceProfile } from './tracefit.ts';
const [scene, src, sh = '0', range = '0:99999'] = process.argv.slice(2);
const [a, b] = range.split(':').map(Number);
const code = await bundleScene(path.resolve(scene));
let p: Profile;
if (src.endsWith('.jsonl')) { const t = traceProfile(src); fitTrace(code, t); p = t.prof; } else p = JSON.parse(fs.readFileSync(src, 'utf8'));
const s = +sh;
if (s) p = { ...p, input: [[0, 0, 0, 0, 0, 0], ...p.input.map((x) => [x[0] + s, ...x.slice(1)] as InputRun)] };
const logs: string[] = [];
const ol = console.log; console.log = (...x: any[]) => logs.push(x.join(' '));
(globalThis as any).DBG = true; const o = runBevy(code, {}, p); (globalThis as any).DBG = false; console.log = ol;
const { d, r } = p.ticks!;
const ds = d.filter((x) => x >= 0); const off0 = logs.length - ds.length;
const inp = (i: number) => { let k = 0; while (k + 1 < p.input.length && p.input[k + 1][0] <= i) k++; return p.input[k]; };
for (let i = a; i <= Math.min(b, p.n - 1); i++) {
  ds.forEach((x, k) => { if (x === i) ol(`  [d${i}->r${r[d.indexOf(x)]}]` + logs[off0 + k]); });
  const inn = inp(i);
  ol([i, (p.dt[i] * 1000).toFixed(1), `f${inn[1]}j${inn[5]}`, r.includes(i) ? 'R' : '.', 'vy', o.vy![i].toFixed(3), 'vh', Math.hypot(o.vreq[2 * i], o.vreq[2 * i + 1]).toFixed(3), 'y', o.y![i].toFixed(4)].join(' '));
}
