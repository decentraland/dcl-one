const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Frame-time distribution of a Bevy trace root per suite: dt percentiles, fps, frames with dt > 1.5/60 (the footer's
// "dropped"), > 50 ms, longest frame; per-trace dropped share. node live-check/fps.mjs <root rel. to locomotion>...
import fs from 'node:fs';
import { walk } from '../scenarios-geo/analysis/lib.mjs';
const ROOT = LAB;
const q = (A, p) => A[Math.min(A.length - 1, Math.floor(p * A.length))];
for (const root of process.argv.slice(2)) {
  console.log(`== ${root}`);
  for (const suite of ['hard-landing', 'stairs', 'slopes']) {
    const files = walk(`${ROOT}/${root}/${suite}`).filter((f) => !/\/_bad/.test(f));
    if (!files.length) continue;
    const dts = [], per = [];
    let worst = { dt: 0 };
    for (const f of files) {
      const fr = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'frame').slice(1);
      let d = 0;
      for (const x of fr) { dts.push(x.dt); if (x.dt > 1.5 / 60) d++; if (x.dt > worst.dt) worst = { dt: x.dt, f: f.split('/').pop(), t: x.t }; }
      per.push(d / fr.length);
    }
    dts.sort((a, b) => a - b); per.sort((a, b) => a - b);
    const n = dts.length, mean = dts.reduce((a, b) => a + b, 0) / n;
    const over = (s) => dts.filter((x) => x > s).length;
    console.log(`${suite.padEnd(13)} traces ${String(files.length).padStart(3)} frames ${n}  mean fps ${(1 / mean).toFixed(1)}  dt ms p5 ${(q(dts, 0.05) * 1e3).toFixed(1)} p50 ${(q(dts, 0.5) * 1e3).toFixed(1)} p95 ${(q(dts, 0.95) * 1e3).toFixed(1)} p99 ${(q(dts, 0.99) * 1e3).toFixed(1)}  >25ms ${over(0.025)} (${(100 * over(0.025) / n).toFixed(1)} %)  >50ms ${over(0.05)}  >100ms ${over(0.1)}  max ${(dts[n - 1] * 1e3).toFixed(0)} ms (${worst.f} t ${worst.t.toFixed(2)})  per-trace dropped share p50 ${(100 * q(per, 0.5)).toFixed(1)} % max ${(100 * per[per.length - 1]).toFixed(1)} %`);
  }
}
