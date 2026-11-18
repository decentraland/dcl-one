// for each first-tick time f0 and clock start, the phase that matches the launch reply on one frame, then frames off
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [file, sceneDir, frame] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const t = traceProfile(file);
const F = t.frames as any[];
const i = Number(frame), want = F[i].extra.vel_requested[1];
const run = (f0: number, ph: number, r: number, ds: number) => {
  t.setClock(r, ds); t.setFit(0, f0, ph);
  const o = runBevy(code, {}, t.prof);
  let n = 0, fo = -1, mx = 0; for (let j = 0; j < t.n; j++) { const v = F[j].extra.vel_requested; const e = Math.hypot(o.vreq[2*j]-v[0], o.vy![j]-v[1], o.vreq[2*j+1]-v[2]); mx = Math.max(mx, e); if (e > 1e-3) { n++; if (fo < 0) fo = j; } }
  return { v: o.vy![i], n, fo, mx };
};
let best: any = null;
for (const [r, ds] of [[1, 1], [1, 1.02], [1.3, 1], [1.6, 1], [2, 1]]) for (let f0 = 0.002; f0 <= 0.0605; f0 += 0.002) {
  // coarse phase pass, then refine around each sign change of (rep - want)
  let prev: any = null;
  for (let ph = 0; ph <= 0.02; ph += 0.0005) {
    const s = run(f0, ph, r, ds);
    if (prev && (prev.s.v - want) * (s.v - want) <= 0 && Math.abs(prev.s.v - s.v) < 0.1) {
      let a = prev.ph, b = ph, va = prev.s.v;
      for (let it = 0; it < 14; it++) { const m = (a + b) / 2; const vm = run(f0, m, r, ds).v; if ((va - want) * (vm - want) <= 0) b = m; else { a = m; va = vm; } }
      const x = run(f0, (a + b) / 2, r, ds);
      if (!best || x.n < best.n) best = { r, ds, f0, ph: (a + b) / 2, ...x };
    }
    prev = { ph, s };
  }
}
console.log(JSON.stringify(best));
