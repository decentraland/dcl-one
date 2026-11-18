// One scenario's udt sweep: per run the strict classes and the scene's LOCO glide states (model prop) with frame times.
// harness/node_modules/.bin/tsx glider/tools/probe.mts --scene glider/scene --scenario double-jump/scenarios-dj/x.json
//   [--want 'ground air glide+buffered'] [--max 5] [--const A=1]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { withBevySchedule } from '../../harness/lib/jump.ts';
import { ROOT } from '../../harness/lib/profile.ts';
import { runDj, scenarioProfile, setQuantize, type Scenario } from '../../harness/lib/dj.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
setQuantize('ceil');
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const sc: Scenario = JSON.parse(fs.readFileSync(path.resolve(ROOT, opt('scenario')!), 'utf8'));
const want = opt('want'), max = +opt('max', '5')!;
const traceDir = path.resolve(ROOT, 'traces/stages/S3-jumps-60-2026-11-16T20-15-25');
const schedules = fs.readdirSync(traceDir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => traceProfile(path.join(traceDir, f)).prof);
let shown = 0;
const only = opt('run')?.split(',').map(Number);
for (const [si, b] of schedules.entries()) for (let s = 0; s <= sc.fps; s++) {
  if (only && (only[0] !== si || only[1] !== s)) continue;
  const p = { ...withBevySchedule(scenarioProfile(sc, sc.fps, s), b), settle_dt: (b as any).settle_dt, settle_sdt: (b as any).settle_sdt } as any;
  (globalThis as any).__loco = []; (globalThis as any).__dbg = !!process.env.DBG;
  const o = runBevy(code, {}, p);
  const cls = runDj(o, p).presses.map((x) => x.cls).join(' ');
  if (want && cls === want) continue;
  if (shown++ >= max) continue;
  const loco = ((globalThis as any).__loco as string[]).map((l) => JSON.parse(l.slice(5))).filter((x: any, i: number, a: any[]) => i === 0 || x.glide !== a[i - 1].glide || x.grounded !== a[i - 1].grounded || x.jump_count !== a[i - 1].jump_count);
  console.log(`sched ${si} shift ${s}: ${cls}`);
  console.log('  loco ' + loco.map((x: any) => `t${x.t} g${+x.grounded} jc${x.jump_count} ${x.glide}`).join(' | '));
  const t = o.series.t, y = o.y!, a = o.anim!;
  const lines: string[] = [];
  for (let i = 1; i < t.length; i++) if (a[i] !== a[i - 1] || (y[i] <= 1e-4) !== (y[i - 1] <= 1e-4)) lines.push(`${(t[i] - s / sc.fps).toFixed(3)} y${y[i].toFixed(2)} ${a[i].replace(/.*\//, '')}`);
  console.log('  frames ' + lines.slice(-8).join(' | '));
}
console.log(`${shown} runs differ${want ? ` from '${want}'` : ''}`);
