// After the tracefit fit: the clock's start state (ratio, ds) on a wider grid than tracefit's 0.9..1.1 ds.
//   tsx s3-replay-diag/dswide.ts <scene> <trace>
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, file] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const fit = fitTrace(code, t);
const score = () => {
  const o = runBevy(code, {}, t.prof);
  let off = 0, mx = 0;
  for (let i = 0; i < t.n; i++) {
    const v = t.frames[i].extra.vel_requested;
    const e = Math.hypot(o.vreq[2 * i] - v[0], o.vy![i] - v[1], o.vreq[2 * i + 1] - v[2]);
    mx = Math.max(mx, e); if (e > 1e-3) off++;
  }
  return { off, mx };
};
console.log('fit', JSON.stringify(fit));
const res: any[] = [];
for (let ds = 0.5; ds <= 3.0001; ds += 0.05) for (let ratio = 1; ratio <= 3.0001; ratio += 0.1) {
  t.setClock(ratio, ds); t.setFit(fit.d0, fit.first, fit.phase);
  res.push({ ds: +ds.toFixed(2), ratio: +ratio.toFixed(2), ...score() });
}
res.sort((a, b) => (a.mx > 0.05 ? 1 : 0) - (b.mx > 0.05 ? 1 : 0) || a.off - b.off || a.mx - b.mx);
for (const r of res.slice(0, 8)) console.log(JSON.stringify(r));
