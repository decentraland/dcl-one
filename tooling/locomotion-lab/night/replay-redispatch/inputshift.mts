// hypothesis: the re-dispatch sees the previous frame's input (jump key). Shift the jump input of re-dispatch frames.
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, fitJson, mode] = process.argv.slice(2);
const fit = JSON.parse(fitJson);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const F = t.frames as any[];
// rebuild the input runs with frame i's jump replaced (mode 'prev-rd': re-dispatch frames take frame i-1's jump)
const inF = F.map((f: any, i: number) => {
  const prev = i > 0 ? F[i - 1] : f;
  const jump = mode === 'prev-rd' && f.extra.scene_redispatch ? prev.in.jump : mode === 'prev-all' ? prev.in.jump : f.in.jump;
  return [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, jump ? 1 : 0];
});
const input: any[] = [];
for (const x of inF) { const last = input[input.length - 1]; if (!last || last.slice(1).some((v: any, j: number) => v !== x[j + 1])) input.push(x); }
(t.prof as any).input = input;
let best: any = null;
for (let ph = 0; ph < 0.02; ph += 0.00005) {
  t.setClock(fit.ratio, fit.ds); t.setFit(fit.d0, fit.first, ph);
  const o = runBevy(code, {}, t.prof);
  let n = 0, mx = 0; for (let j = 0; j < t.n; j++) { const v = F[j].extra.vel_requested; const e = Math.hypot(o.vreq[2*j]-v[0], o.vy![j]-v[1], o.vreq[2*j+1]-v[2]); mx = Math.max(mx, e); if (e > 1e-3) n++; }
  if (!best || n < best.n || (n === best.n && mx < best.mx)) best = { ph, n, mx };
}
console.log(mode, JSON.stringify(best));
