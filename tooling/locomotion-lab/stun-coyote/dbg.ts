import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
const [scene, file, h, r, from, to] = process.argv.slice(2);
setQuantize('ceil');
const code = await bundleScene(path.resolve(scene));
const sc = JSON.parse(fs.readFileSync(file, 'utf8'));
const p: any = { ...scenarioProfile(sc), ledge: { h: +h, r: +r } };
let frame = 0;
const o = runBevy(code, {}, p, true);
(globalThis as any).__dbg = false;
// rerun with logging, printing frame index via a wrapped console
const orig = console.log;
(globalThis as any).__dbg = true;
const lines: string[] = [];
console.log = (...a: any[]) => lines.push(a.join(' '));
runBevy(code, {}, p, true);
console.log = orig;
let tick = -60; // settle ticks
for (const l of lines) { if (l.startsWith('tick end')) tick++; if (tick >= +from && tick <= +to) orig(`[f${tick}] ${l}`); }
for (let i = +from; i <= +to; i++) orig(`frame ${i} t ${o.series.t[i].toFixed(3)} x ${o.series.x[i].toFixed(3)} y ${o.y![i].toFixed(3)} vy ${o.vy![i].toFixed(2)} vx ${o.series.vx[i].toFixed(2)}`);
