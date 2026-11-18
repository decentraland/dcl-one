// After the tracefit fit: move one dispatch frame (d[k] = its reply frame - j) and report frames off / maxDv.
//   tsx s3-replay-diag/dalt.ts <scene> <trace> <kFrom> <kTo>
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, file, a, b] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const fit = fitTrace(code, t);
const { d, r, sdt } = t.prof.ticks!;
const start = t.frames.map((f: any) => f.t - f.dt);
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const score = () => {
  const o = runBevy(code, {}, t.prof);
  let off = 0, mx = 0;
  for (let i = 0; i < t.n; i++) {
    const v = t.frames[i].extra.vel_requested;
    const e = Math.hypot(o.vreq[2 * i] - v[0], o.vy![i] - v[1], o.vreq[2 * i + 1] - v[2]);
    mx = Math.max(mx, e); if (e > 1e-3) off++;
  }
  if (process.env.SHOWOFF) for (let i = 0; i < t.n; i++) { const v = t.frames[i].extra.vel_requested; const e = Math.hypot(o.vreq[2 * i] - v[0], o.vy![i] - v[1], o.vreq[2 * i + 1] - v[2]); if (e > 1e-3) console.log("   off", i, v.map((x: number) => x.toFixed(4)).join(","), o.vreq[2 * i].toFixed(4), o.vy![i].toFixed(4), o.vreq[2 * i + 1].toFixed(4)); }
  return { off, mx: r6(mx) };
};
console.log('fit', JSON.stringify(fit), JSON.stringify(score()));
const resdt = () => { const first = d.findIndex((x) => x >= 0); for (let k = first + 1; k < d.length; k++) sdt[k] = r6(start[d[k]] - start[d[k - 1]]); };
for (let k = +a; k <= +b; k++) {
  const d0 = d[k];
  for (let f = (k > 0 ? r[k - 1] : 0); f <= r[k]; f++) {
    if (f === d0) continue;
    d[k] = f; resdt();
    console.log(`k=${k} d ${d0} -> ${f} (r ${r[k]})`, JSON.stringify(score()));
  }
  d[k] = d0; resdt();
}
