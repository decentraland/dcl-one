// Fitted replay (tracefit.ts) of a stage trace with the debug scene copy: per in-run tick, the horizontal reply inputs.
//   tsx s3-replay-diag/tickdbg.ts <scene> <dbg scene> <trace> <frameFrom> <frameTo>
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, dbgDir, file, a, b] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const dbg = await bundleScene(path.resolve(dbgDir));
const t = traceProfile(file);
const fit = fitTrace(code, t);
console.log(JSON.stringify(fit));
(globalThis as any).S3DBG = [];
const o = runBevy(dbg, {}, t.prof);
const L = (globalThis as any).S3DBG as any[];
const { d, r } = t.prof.ticks!;
const inRun = d.map((x, k) => k).filter((k) => d[k] >= 0);
const base = L.length - inRun.length;
inRun.forEach((k, j) => {
  if (d[k] < +a || d[k] > +b) return;
  const e = L[base + j];
  const fr = t.frames[r[k]];
  console.log(`k=${k} d=${d[k]} r=${r[k]} sdt=${t.prof.ticks!.sdt[k]} real=${fr.extra.vel_requested.map((x: number) => x.toFixed(4))} rep=${o.vreq[2*r[k]].toFixed(4)},${o.vy![r[k]].toFixed(4)},${o.vreq[2*r[k]+1].toFixed(4)} ${JSON.stringify(e, (_, v) => typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v)}`);
});
