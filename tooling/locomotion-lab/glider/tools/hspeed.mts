// Horizontal speed per frame from the first opening frame: Unity repeats vs the scene (ideal), every 3rd frame.
// NODE_OPTIONS=...quiet-loco.mjs harness/node_modules/.bin/tsx glider/tools/hspeed.mts --scene glider/scene
//   --suite glider/scenarios-glide --unity traces/unity-glide/glide/unity --only W-
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { ROOT } from '../../harness/lib/profile.ts';
import { scenarioProfile, setQuantize, type Scenario } from '../../harness/lib/dj.ts';
// @ts-ignore
import { load } from '../../double-jump/real/lib.mjs';
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
setQuantize('ceil');
const suite = path.resolve(ROOT, opt('suite')!);
const ud = path.resolve(ROOT, opt('unity')!);
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const step = +opt('step', '3')!;
for (const f of fs.readdirSync(suite).filter((f) => f.endsWith('.json') && f.includes(opt('only', '')!)).sort()) {
  const sc: Scenario = JSON.parse(fs.readFileSync(path.join(suite, f), 'utf8'));
  const key = f.replace(/\.json$/, '');
  const rows: string[][] = [];
  for (const x of fs.readdirSync(ud).filter((x) => x.startsWith(key + '__')).sort()) {
    const F = load(path.join(ud, x)).frames; const oi = F.findIndex((q: any) => q.glide === 'opening');
    rows.push(F.slice(oi).map((q: any) => Math.hypot(q.vel[0], q.vel[2]).toFixed(2)));
  }
  (globalThis as any).__loco = [];
  const o = runBevy(code, {}, scenarioProfile(sc), true);
  const oi = o.anim!.findIndex((s) => /Gliding_AvatarStartRig/.test(s));
  rows.push(o.series.vx.slice(oi).map((vx, i) => Math.hypot(vx, o.series.vz[oi + i]).toFixed(2)));
  console.log(key + '  (unity r1 / r2 / scene, every ' + step + ' frames from the opening frame)');
  for (const [k, r] of rows.entries()) console.log('  ' + (k < rows.length - 1 ? `u${k + 1}` : 'sc') + ' ' + r.filter((_, i) => i % step === 0).slice(0, 40).join(' '));
}
