// Per-run replay for the jump stage (S3): rebuild each Bevy trace's profile (dt, consumed input incl. jump,
// dispatch/reply schedule), fit d0/first/phase as replay-check.ts does but on all three axes of vel_requested,
// replay the scene, and report the jump metrics of that exact run (contact convention, as stage.mjs with
// grounded "contact"). The jump counterpart of replay-check.ts (stages/S3-investigation.txt).
//   harness/node_modules/.bin/tsx harness/candidates/scratch-tools/jump-replay-check.ts <scene dir> <trace.jsonl>...
// Prints one JSON object per trace:
//   { file, share, d0, first, phase, off, maxDv, maxDy, metrics: { airSegments, 'jump1.apex', ... } }.
// the movement scene's `LOCO {...}` console lines would break the one-JSON-per-line output (stage.mjs parses it)
import '../../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { GROUND_CONTACT, runJumps, scenarioEps } from '../../lib/jump.ts';
import { fitTrace, traceProfile } from './tracefit.ts';

const [sceneDir, ...files] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const KEYS = ['takeoffLatency', 'apex', 'airtime', 'airDist', 'landSpeed', 'stopDist'];

for (const file of files) {
  const t = traceProfile(file);
  const fit = fitTrace(code, t);
  const o = runBevy(code, {}, t.prof);
  const y0 = t.frames[0].pos[1];
  let maxDy = 0;
  for (let i = 0; i < t.n; i++) maxDy = Math.max(maxDy, Math.abs(o.y![i] - (t.frames[i].pos[1] - y0)));
  // GROUNDED_EPS (JSON, set by stage.mjs from expect.groundedEps): the grounded heights the stage measures with
  const epsMap = process.env.GROUNDED_EPS ? JSON.parse(process.env.GROUNDED_EPS) : null;
  const js: any = runJumps(o, t.prof, epsMap ? epsMap[t.header.scenario] ?? GROUND_CONTACT : scenarioEps(t.header.scenario));
  const metrics: Record<string, number> = { airSegments: js.airSegments };
  js.jumps.forEach((j: any, k: number) => {
    for (const key of KEYS) if (typeof j[key] === 'number') metrics[`jump${k + 1}.${key}`] = r5(j[key]);
    if (k > 0 && j.takeoffT != null && js.jumps[k - 1].landT != null) metrics[`jump${k + 1}.gapFromPrevLand`] = r5(j.takeoffT - js.jumps[k - 1].landT);
  });
  console.log(JSON.stringify({
    file: path.basename(file), share: r5(t.reply.length / t.n), d0: fit.d0, first: fit.first, phase: fit.phase, ratio: fit.ratio, ds: fit.ds,
    off: fit.off, maxDv: r5(fit.maxDv), maxDy: r5(maxDy), metrics,
  }));
}
