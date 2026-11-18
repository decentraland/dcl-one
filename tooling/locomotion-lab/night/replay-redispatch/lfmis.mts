// harness replay: ticks whose replyLateFrames misses the true lateness (previous reply landed in this tick's frame),
// where the last two published replies differ; per scene dir
import '../../ledge-wall/quiet-loco.mjs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const [sceneDir, ...files] = process.argv.slice(2);
const code = await bundleScene(path.resolve(sceneDir));
let tot = 0, mis = 0;
for (const file of files) {
  const t = traceProfile(file);
  t.setClock(t.autoRatio, 1); t.setFit((t as any).d0 ?? 0, 0.016, 0.003);
  (globalThis as any).__dbg = [];
  const o = runBevy(code, {}, t.prof);
  const D: any[] = (globalThis as any).__dbg.filter((e: any) => !e.v).slice(-o.ticks);
  const tk = (t.prof as any).ticks; const ks = tk.d.map((x: number, k: number) => k).filter((k: number) => tk.d[k] >= 0);
  // published per tick = applied on its reply frame (unless superseded)
  const pub = (k: number) => tk.r[k] < t.n ? [o.vreq[2 * tk.r[k]], o.vy![tk.r[k]], o.vreq[2 * tk.r[k] + 1]] : null;
  ks.forEach((k: number, j: number) => {
    if (j < 2) return;
    const late = tk.r[ks[j - 1]] === tk.d[k] ? 1 : 0;
    const a = pub(ks[j - 1]), b = pub(ks[j - 2]);
    if (!a || !b || tk.r[ks[j - 1]] === tk.r[k] || tk.r[ks[j-2]] === tk.r[ks[j-1]]) return;
    if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-3) return;
    tot++; if (D[j].lateFrames !== late) mis++;
  });
}
console.log(path.basename(sceneDir), 'ticks', tot, 'misread', mis);
