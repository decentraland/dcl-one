// phase values whose replay matches the real launch reply on one frame
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, fitJson, frame] = process.argv.slice(2);
const fit = JSON.parse(fitJson);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const F = t.frames as any[];
const i = Number(frame);
let prev = '';
const [A, B, S] = (process.env.SCAN ?? "0,0.02,0.0001").split(",").map(Number);
for (let ph = A; ph < B; ph += S) {
  t.setClock(fit.ratio, fit.ds); t.setFit(fit.d0, fit.first, ph);
  const o = runBevy(code, {}, t.prof);
  let n = 0, fo = -1; for (let j = 0; j < t.n; j++) { const v = F[j].extra.vel_requested; const e = Math.hypot(o.vreq[2*j]-v[0], o.vy![j]-v[1], o.vreq[2*j+1]-v[2]); if (e > 1e-3) { n++; if (fo < 0) fo = j; } }
  const s = `rep ${o.vy![i].toFixed(4)} off ${n} firstOff ${fo}`;
  if (s !== prev) console.log(ph.toFixed(6), s);
  prev = s;
}
console.log('real', F[i].extra.vel_requested[1]);
