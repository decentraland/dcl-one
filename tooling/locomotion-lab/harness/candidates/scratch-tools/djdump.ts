// Per-frame dump of a scenario run: tsx djdump.ts <scene> <scenario.json> [from,to] [udt trace index] [shift] [CONST=v,...]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { withBevySchedule } from '../../lib/jump.ts';
import { decodeInput } from '../../lib/profile.ts';
import { runDj, scenarioProfile, simDj } from '../../lib/dj.ts';
import { traceProfile } from './tracefit.ts';
const [scene, file, range = '0,99', tr = '-1', sh = '0', cs = ''] = process.argv.slice(2);
const consts = Object.fromEntries(cs.split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const sc = JSON.parse(fs.readFileSync(file, 'utf8'));
if (process.env.LEDGE) sc.ledge = { leave: 0.38, h: +process.env.LEDGE };
const code = await bundleScene(path.resolve(scene), { constants: consts });
const [a, b] = range.split(',').map(Number);
let p: any = scenarioProfile(sc, +tr >= 0 ? sc.fps : 0, +sh);
const withL = (q: any) => (sc.ledge ? { ...q, ledge: { h: sc.ledge.h, r: 1.0 } } : q);
p = withL(p);
let o;
if (+tr >= 0) {
  const dir = 'traces/stages/S3-jumps-60-2026-11-16T20-15-25';
  const f = fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()[+tr];
  const bp = traceProfile(path.join(dir, f)).prof as any;
  p = withL({ ...withBevySchedule(p, bp), settle_dt: bp.settle_dt, settle_sdt: bp.settle_sdt });
  o = runBevy(code, {}, p);
} else o = runBevy(code, {}, p, true);
const inp = decodeInput(p);
const rset = new Set(p.ticks!.r);
for (let i = 0; i < p.n; i++) {
  const t = o.series.t[i];
  if (t < a || t > b) continue;
  console.log(`${String(i).padStart(4)} t ${t.toFixed(3)} r ${Math.hypot(o.series.x[i], o.series.z[i]).toFixed(2)} y ${o.y![i].toFixed(3)} vy ${o.vy![i].toFixed(3)} vh ${Math.hypot(o.series.vx[i], o.series.vz[i]).toFixed(2)} ${inp[i].jump ? 'J' : '.'}${inp[i].fwd ? 'W' : ''}${rset.has(i) ? ' r' : '  '} ${o.anim![i].replace(/.*\//, '')}`);
}
console.log(JSON.stringify(runDj(o, p)));
console.log(JSON.stringify(simDj(sc).ev));
