// Hard-landing stun with live reply schedules (udt): the 9 S3 schedules x input shifts; per scenario the stun
// duration range and the largest horizontal speed applied between the touchdown+2 frames and the stun end.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { withBevySchedule } from '../harness/lib/jump.ts';
import { scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
import { ROOT } from '../harness/lib/profile.ts';
import { traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
setQuantize('ceil');
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const R = 4.1;
const tdir = path.join(ROOT, 'traces/stages/S3-jumps-60-2026-11-16T20-15-25');
const scheds = fs.readdirSync(tdir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => traceProfile(path.join(tdir, f)).prof);
for (const [sub, h] of [['h10', 10], ['h4.7', 4.7]] as const) {
  const dir = path.join(ROOT, 'scenarios-geo/hard-landing', sub);
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const sc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const stuns: number[] = []; let leak = 0, runs = 0;
    for (const b of scheds) for (let s = 0; s <= 60; s += 6) {
      const u = scenarioProfile(sc, 60, s);
      const p: any = { ...withBevySchedule(u, b), settle_dt: (b as any).settle_dt, settle_sdt: (b as any).settle_sdt, ledge: { h, r: R } };
      const o = runBevy(code, {}, p);
      runs++;
      const n = o.series.t.length;
      const gAt = (i: number) => (Math.hypot(o.series.x[i], o.series.z[i]) < R ? h : 0);
      const g = (i: number) => o.y![i] - gAt(i) <= 0.05;
      const hs = (i: number) => Math.hypot(o.series.vx[i], o.series.vz[i]);
      let land = -1;
      for (let i = 1; i < n; i++) if (!g(i - 1) && g(i) && o.series.t[i] > 1) { land = i; break; }
      if (land < 0) continue;
      let stop = -1, m = -1;
      for (let k = land; k <= land + 4 && k < n; k++) if (hs(k) <= 0.05) { stop = k; break; }
      if (stop < 0) { stuns.push(0); if (process.env.SHORT && f.includes(process.env.SHORT)) { let top = -1e9; for (let q = 0; q < land; q++) top = Math.max(top, o.y![q]); console.log(`  without sched ${scheds.indexOf(b)} shift ${s}: land f${land} t ${o.series.t[land].toFixed(3)} avatar top ${top.toFixed(2)}`); } continue; }
      for (let k = stop + 1; k < n; k++) if (hs(k) > 0.05) { m = k; break; }
      if (m < 0) continue;
      stuns.push(o.series.t[m] - o.series.t[land]);
      if (process.env.SHORT && f.includes(process.env.SHORT) && o.series.t[m] - o.series.t[land] < 0.7) {
        console.log(`  short sched ${scheds.indexOf(b)} shift ${s}: land f${land} stop f${stop} move f${m}`);
        if (process.env.V) for (let q = land - 3; q <= m + 6; q++) console.log(`    f${q} y ${(o.y![q] - gAt(q)).toFixed(3)} vy ${o.vy![q].toFixed(2)} hs ${hs(q).toFixed(2)}`);
      }
      // a frame that moves inside the stun and stops again (a burst)
      for (let k = m + 1; k < Math.min(n, m + 5); k++) if (hs(k) <= 0.05 && g(k)) {
        leak++;
        if (process.env.SHOW && f.includes(process.env.SHOW) && leak <= 2) {
          let d = 0; for (let q = land; q < k; q++) d += hs(q) * o.series.dt[q];
          console.log(`  burst sched ${scheds.indexOf(b)} shift ${s}: land f${land} stop f${stop} move f${m} stop f${k}; moved ${d.toFixed(3)} m after the touchdown`);
          for (let q = land - 3; q <= k + 1; q++) console.log(`    f${q} y ${(o.y![q] - gAt(q)).toFixed(3)} vy ${o.vy![q].toFixed(2)} hs ${hs(q).toFixed(2)}`);
        }
        break;
      }
    }
    const lo = Math.min(...stuns), hi = Math.max(...stuns), mean = stuns.reduce((a, b) => a + b, 0) / stuns.length;
    console.log(`${f.replace('.json', '').padEnd(32)} runs ${runs} stun ${lo.toFixed(3)}..${hi.toFixed(3)} (mean ${mean.toFixed(3)}, ${stuns.filter((x) => x === 0).length} without) bursts ${leak}`);
  }
}
