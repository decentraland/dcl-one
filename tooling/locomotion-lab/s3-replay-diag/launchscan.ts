// Every committed-launch tick (this tick's input airborne, the previous one grounded) of the fitted replay:
// reply delay, predicted land frame, real vs replayed horizontal speed.  tsx launchscan.ts <scene> <dbg scene> <trace>...
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, dbgDir, ...files] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const dbg = await bundleScene(path.resolve(dbgDir));
for (const file of files) {
  const t = traceProfile(file);
  fitTrace(code, t);
  (globalThis as any).S3DBG = [];
  const o = runBevy(dbg, {}, t.prof);
  const L = (globalThis as any).S3DBG as any[];
  const { d, r } = t.prof.ticks!;
  const inRun = d.map((x, k) => k).filter((k) => d[k] >= 0);
  const base = L.length - inRun.length;
  inRun.forEach((k, j) => {
    const e = L[base + j];
    if (!(e.ig === false && e.pg === true)) return;
    const v = t.frames[r[k]].extra.vel_requested;
    console.log(`${path.basename(file).padEnd(46)} d=${d[k]} r=${r[k]} rd=${e.rd} plf=${e.plf} real|v|=${Math.hypot(v[0], v[2]).toFixed(4)} replay|v|=${Math.hypot(o.vreq[2*r[k]], o.vreq[2*r[k]+1]).toFixed(4)}`);
  });
}
