// does a small ground offset seen by the casts explain the launch residual? (hypothesis test only)
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene, SceneInstance } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, fitJson, frame] = process.argv.slice(2);
const fit = JSON.parse(fitJson);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const F = t.frames as any[];
const orig = (SceneInstance.prototype as any).deliverRaycasts;
let OFF = 0;
(SceneInstance.prototype as any).deliverRaycasts = function () { this.groundY = -OFF; return orig.call(this); };
for (const off of [0, 0.0002, 0.0005, 0.0008, 0.001, 0.0015, 0.002]) {
  OFF = off;
  t.setClock(fit.ratio, fit.ds); t.setFit(fit.d0, fit.first, fit.phase);
  const o = runBevy(code, {}, t.prof);
  let n = 0, mx = 0; for (let i = 0; i < t.n; i++) { const v = F[i].extra.vel_requested; const e = Math.hypot(o.vreq[2*i]-v[0], o.vy![i]-v[1], o.vreq[2*i+1]-v[2]); if (e > 1e-3) n++; mx = Math.max(mx, e); }
  const i = Number(frame);
  console.log(off, 'frame', i, 'real', F[i].extra.vel_requested[1], 'rep', o.vy![i].toFixed(4), 'off', n, 'maxDv', mx.toFixed(4));
}
