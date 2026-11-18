// Per-frame replay diff for a stage trace (jump-replay-check.ts fit, then frames whose vel_requested differs).
//   harness/node_modules/.bin/tsx s3-replay-diag/framediff.ts <scene dir> <trace.jsonl>...
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { fitTrace, traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, ...files] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const f4 = (x: number) => x.toFixed(4);
for (const file of files) {
  const t = traceProfile(file);
  const fit = fitTrace(code, t);
  const o = runBevy(code, {}, t.prof);
  console.log(path.basename(file), JSON.stringify(fit));
  const y0 = t.frames[0].pos[1];
  for (let i = 0; i < t.n; i++) {
    const v = t.frames[i].extra.vel_requested;
    const e = Math.hypot(o.vreq[2 * i] - v[0], o.vy![i] - v[1], o.vreq[2 * i + 1] - v[2]);
    if (e > 1e-3 || process.env.ALL) {
      const fr = t.frames[i];
      for (let j = Math.max(0, i - 3); j <= Math.min(t.n - 1, i + 2); j++) {
        const g = t.frames[j], w = g.extra.vel_requested;
        console.log(`${j === i ? '*' : ' '} i=${j} t=${f4(g.t)} tick=${g.extra.scene_tick} in=${g.in.fwd}${g.in.jump ? 'J' : ''} pos=${g.pos.map(f4)} real v=${w.map(f4)} rep v=${f4(o.vreq[2*j])},${f4(o.vy![j])},${f4(o.vreq[2*j+1])} repY=${f4(o.y![j])} loco=${JSON.stringify(g.extra.locomotion)} anim=${o.anim![j]}`);
      }
      console.log('---');
    }
  }
}
