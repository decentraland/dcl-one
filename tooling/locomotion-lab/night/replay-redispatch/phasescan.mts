// fine phase scan around a fit: does a finer accumulator phase make the replay exact?
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, step = '0.00002'] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const fit = fitTrace(code, t);
console.log('fit', JSON.stringify(fit));
const F = t.frames as any[];
const score = () => {
  const o = runBevy(code, {}, t.prof); let off = 0, maxDv = 0;
  for (let i = 0; i < t.n; i++) { const v = F[i].extra.vel_requested; const e = Math.hypot(o.vreq[2*i]-v[0], o.vy![i]-v[1], o.vreq[2*i+1]-v[2]); maxDv = Math.max(maxDv, e); if (e > 1e-3) off++; }
  return { off, maxDv };
};
let best: any = null;
const st = Number(step);
for (let ph = 0; ph < 0.02; ph += st) {
  t.setClock(fit.ratio, fit.ds); t.setFit(fit.d0, fit.first, ph);
  const s = score();
  if (!best || s.off < best.off || (s.off === best.off && s.maxDv < best.maxDv)) best = { ph, ...s };
}
console.log('phase scan', JSON.stringify(best));
// first sdt fine scan at best phase
let b2: any = null;
for (let f0 = Math.max(0.0005, fit.first - 0.004); f0 <= fit.first + 0.004; f0 += st) {
  t.setClock(fit.ratio, fit.ds); t.setFit(fit.d0, f0, best.ph);
  const s = score();
  if (!b2 || s.off < b2.off || (s.off === b2.off && s.maxDv < b2.maxDv)) b2 = { f0, ...s };
}
console.log('first scan', JSON.stringify(b2));
