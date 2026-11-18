// Try one recorded window as a scenario in the offline replay (Kata qmt7): conversion + sim summary, optional frames.
//   harness/node_modules/.bin/tsx scenarios-free/sim3d/try.ts <run> <t0> <t1> [--format 1|2|auto] [--lead-world] [--cam <yaw>]
//        [--dump <step>] [--write <dir>]   (--write: <dir>/<id>.json scenario + <dir>/<id>.case.json)
import * as fs from 'node:fs';
import { loadScene } from './engine3.ts';
import { buildWindow, simWindow, runFrames_ } from './window.ts';

const a = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = a.indexOf(`--${n}`); return i >= 0 ? a[i + 1] : d; };
const [run, t0s, t1s] = a;
await loadScene();
const T = runFrames_(run);
const i0 = T.findIndex((f) => f.t >= +t0s - 1e-6);
let i1 = i0; while (i1 + 1 < T.length && T[i1 + 1].t <= +t1s + 1e-6) i1++;
const fmt = opt('format', 'auto')!;
const id = opt('id', `try-${run}-${t0s}`)!;
const b = buildWindow({ id, run, i0, i1, seed: 1, format: fmt === 'auto' ? 'auto' : (+fmt as 1 | 2), leadWorld: a.includes('--lead-world'), cameraYaw: opt('cam') != null ? +opt('cam')! : undefined });
console.log(JSON.stringify(b.conversion));
const sh = (opt('shift') ?? '0,0').split(',').map(Number);
if (sh[0] || sh[1]) { b.kase.scenario_spawn = [b.kase.scenario_spawn[0] + sh[0], b.kase.scenario_spawn[1], b.kase.scenario_spawn[2] + sh[1]] as any; b.conversion.spawn = b.kase.scenario_spawn; console.log('spawn shifted', JSON.stringify(b.kase.scenario_spawn)); }
const s = simWindow(b.kase);
const { res } = s;
console.log(JSON.stringify({ leadInErr: res.leadInErr, origVsTrace: res.origVsTrace, convVsOrig: res.convVsOrig, sens: res.sensitivity, inBounds: res.inBounds, end: res.end }));
console.log('airs trace', JSON.stringify(res.airs.trace)); console.log('airs orig ', JSON.stringify(res.airs.orig)); console.log('airs conv ', JSON.stringify(res.airs.conv));
const step = opt('dump');
if (step) {
  const tr = s.frames.trace, o = s.frames.orig.filter((x: any) => !x.lead), c = s.frames.conv.filter((x: any) => !x.lead);
  const P = (x: any) => x.pos.map((v: number) => v.toFixed(2).padStart(7)).join(',') + (x.grounded ? ' g' : ' -');
  for (let i = 0; i < o.length; i += +step) console.log(o[i].t.toFixed(2).padStart(6), '| trace', P(tr[i]), '| orig', P(o[i]), '| conv', P(c[i]));
}
const wd = opt('write');
if (wd) {
  fs.mkdirSync(wd, { recursive: true });
  fs.writeFileSync(`${wd}/${id}.json`, JSON.stringify(b.scenario, null, 1) + '\n');
  fs.writeFileSync(`${wd}/${id}.case.json`, JSON.stringify(b.kase, null, 1) + '\n');
}
