// joint scan of the clock start ratio and the phase at the fit's d0/first/ds
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, fitJson] = process.argv.slice(2);
const fit = JSON.parse(fitJson);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const F = t.frames as any[];
const score = () => {
  const o = runBevy(code, {}, t.prof); let off = 0, maxDv = 0, first = -1;
  for (let i = 0; i < t.n; i++) { const v = F[i].extra.vel_requested; const e = Math.hypot(o.vreq[2*i]-v[0], o.vy![i]-v[1], o.vreq[2*i+1]-v[2]); maxDv = Math.max(maxDv, e); if (e > 1e-3) { off++; if (first < 0) first = i; } }
  return { off, maxDv, first };
};
let best: any = null;
for (let r = 1; r <= 2.0001; r += 0.05) for (const ds of [0.9, 1, 1.1, 1.2, 1.4]) for (let ph = 0; ph < 0.02; ph += 0.0001) {
  t.setClock(r, ds); t.setFit(fit.d0, fit.first, ph);
  const s = score();
  if (!best || s.off < best.off || (s.off === best.off && s.maxDv < best.maxDv)) best = { r, ds, ph, ...s };
}
console.log(JSON.stringify(best));
