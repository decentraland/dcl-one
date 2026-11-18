// Joint search of the clock start (ds, ratio) with d0/first/phase, beyond tracefit's ds 0.9..1.1.
//   tsx s3-replay-diag/jointfit.ts <scene> <trace> <dsFrom> <dsTo> <dsStep>
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, file, a, b, s] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const vq = (i: number) => t.frames[i].extra.vel_requested as number[];
const score = () => {
  const o = runBevy(code, {}, t.prof);
  let off = 0, mx = 0;
  for (let i = 0; i < t.n; i++) { const v = vq(i); const e = Math.hypot(o.vreq[2 * i] - v[0], o.vy![i] - v[1], o.vreq[2 * i + 1] - v[2]); mx = Math.max(mx, e); if (e > 1e-3) off++; }
  return { off, mx };
};
const r0 = t.reply[0]; const d0s: number[] = []; if (Math.hypot(...vq(r0)) < 1e-6) d0s.push(-1); for (let f = 0; f <= r0; f++) d0s.push(f);
let best: any = null;
for (let ds = +a; ds <= +b + 1e-9; ds += +s) for (const ratio of [1, t.autoRatio]) for (const d0 of d0s)
  for (let ph = 0; ph < 0.02 - 1e-9; ph += 0.002) for (let f0 = 0.002; f0 <= 0.0605; f0 += 0.004) {
    t.setClock(ratio, ds); t.setFit(d0, f0, ph);
    const r = { ds: +ds.toFixed(3), ratio: +ratio.toFixed(3), d0, f0: +f0.toFixed(3), ph: +ph.toFixed(3), ...score() };
    if (!best || (r.mx <= 0.05 ? 0 : 1) < (best.mx <= 0.05 ? 0 : 1) || ((r.mx <= 0.05) === (best.mx <= 0.05) && (r.off < best.off || (r.off === best.off && r.mx < best.mx)))) { best = r; console.log(JSON.stringify(best)); }
  }
