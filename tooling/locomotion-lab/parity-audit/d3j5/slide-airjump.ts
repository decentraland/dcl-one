// d3j5: does an air press while touching a steep slope launch an air jump? Offline replay of a recorded window
// (qmt7 sim3d, real movement-scene source) with an instrumented copy of the scene (scene-dbg: logs every committed
// step on which an air press is wanted, with s.y and groundY) and a copy without the `s.y > groundY` gate
// (scene-unity: the Unity rule, JumpCount and cooldown only).
//   cd tooling/locomotion-lab && harness/node_modules/.bin/tsx parity-audit/d3j5/slide-airjump.ts <run> <t0> <t1> <sceneDir> [--every N]
import { loadScene } from '../../scenarios-free/sim3d/engine3.ts';
import { buildWindow, simWindow, runFrames_ } from '../../scenarios-free/sim3d/window.ts';

const a = process.argv.slice(2);
const [run, t0s, t1s, sceneDir] = a;
const every = +(a[a.indexOf('--every') + 1] ?? 6) || 6;
await loadScene(sceneDir);
const T = runFrames_(run);
const i0 = T.findIndex((f: any) => f.t >= +t0s - 1e-6);
let i1 = i0; while (i1 + 1 < T.length && T[i1 + 1].t <= +t1s + 1e-6) i1++;
const b = buildWindow({ id: `d3j5-${run}-${t0s}`, run, i0, i1, seed: 1, format: 2 } as any);
(globalThis as any).__d3j5 = [];
const s = simWindow(b.kase);
const log = (globalThis as any).__d3j5 as any[];
// one line per distinct step (the replay runs the window several times: trace schedule, orig, conv, sensitivity)
console.log('air presses wanted (committed steps):', log.length);
const seen = new Set<string>();
for (const e of log) {
  const k = `${e.step}`;
  if (seen.has(k)) continue; seen.add(k);
  console.log(`step ${e.step} jc ${e.jc} sinceJump ${e.cd.toFixed(2)} s.y ${e.y.toFixed(2)} groundY ${e.groundY.toFixed(2)} allowed ${e.allowed}`);
}
const tr = s.frames.trace, o = s.frames.orig.filter((x: any) => !x.lead);
const P = (x: any) => x.pos.map((v: number) => v.toFixed(2).padStart(7)).join(',') + (x.grounded ? ' g' : ' -');
let maxTr = -1e9, maxO = -1e9;
for (let i = 0; i < o.length; i++) { maxTr = Math.max(maxTr, tr[i].pos[1]); maxO = Math.max(maxO, o[i].pos[1]); }
for (let i = 0; i < o.length; i += every) console.log(o[i].t.toFixed(2).padStart(6), '| trace', P(tr[i]), '| sim', P(o[i]), 'vy', o[i].vel[1].toFixed(2));
console.log(`max y: trace ${maxTr.toFixed(2)} sim ${maxO.toFixed(2)}; end trace ${P(tr[o.length - 1])} sim ${P(o[o.length - 1])}`);
