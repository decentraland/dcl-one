// Scenario suite: rules model (double-jump/unity-dj-sim.mjs) vs the scene, without Unity recordings (expectations for a
// suite before it is recorded). Opening and strict classes per press as harness/lib/dj.ts; the model's events printed.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx glider/tools/dj-check.mts --scene glider/scene
//   --suite glider/scenarios-dj-off [--dj-off] [--modes ideal,udt] [--const A=1] [--json f]
// --dj-off: the model without double jump and the scene with AIR_JUMP_COUNT 0 (as Unity --double-jump false).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleScene } from '../../harness/lib/scene.ts';
import { runBevy } from '../../harness/lib/engines.ts';
import { withBevySchedule } from '../../harness/lib/jump.ts';
import { ROOT, type Profile } from '../../harness/lib/profile.ts';
import { runDj, scenarioPresses, scenarioProfile, setQuantize, type Scenario } from '../../harness/lib/dj.ts';
import { traceProfile } from '../../harness/candidates/scratch-tools/tracefit.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
setQuantize('ceil');
const djOff = argv.includes('--dj-off');
const suite = path.resolve(ROOT, opt('suite')!);
const modes = opt('modes', 'ideal,udt')!.split(',');
const consts: Record<string, number> = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
if (djOff) consts.AIR_JUMP_COUNT = 0;
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const traceDir = path.resolve(ROOT, 'traces/stages/S3-jumps-60-2026-11-16T20-15-25');
const schedules = fs.readdirSync(traceDir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => traceProfile(path.join(traceDir, f)).prof);
const simMod: any = await import(pathToFileURL(path.join(ROOT, 'double-jump/unity-dj-sim.mjs')).href);
const ORDER = ['air', 'coyote', 'glide', 'buffered', 'ground', 'lost'];
const classOf = (set: Set<string>) => { const xs = ORDER.filter((c) => set.has(c)); return { cls: xs.length ? xs.join('+') : 'lost', open: xs[0] ?? 'lost' }; };

function model(sc: Scenario) {
  const presses = scenarioPresses(sc);
  const first = sc.events.filter((e) => e.t <= presses[0]?.[0] + 1e-9).pop();
  const h0 = first?.sprint && (first.fwd || first.right) ? 1.5 : 1;
  const { ev } = simMod.sim(presses, h0, { T: sc.duration, doubleJump: !djOff });
  const sets = presses.map(() => new Set<string>());
  const owner = (t: number) => { let k = -1; presses.forEach(([p], q) => { if (p <= t + 1e-9) k = q; }); return k; };
  const lands = ev.filter((e: any) => e.e === 'land').map((e: any) => e.t);
  ev.forEach((e: any, k: number) => {
    const q = owner(e.t); if (q < 0) return;
    const pt = presses[q][0];
    if (e.e === 'jump') sets[q].add(lands.some((l: number) => l > pt - 1e-9 && l <= e.t + 1e-9) ? 'buffered' : 'ground');
    if (e.e === 'coyote-jump') sets[q].add('coyote');
    if (e.e === 'glide-open') sets[q].add('glide');
    if (e.e === 'air-jump-press' && ev.slice(k + 1).find((x: any) => x.e === 'air-launch' || x.e === 'air-jump-cancelled')?.e === 'air-launch') sets[q].add('air');
  });
  return { ev, cls: sets.map(classOf) };
}

const out: any = { suite, djOff, consts, scenarios: {} };
let n = 0, idealOk = 0, runs = 0, runsOk = 0;
for (const f of fs.readdirSync(suite).filter((x) => x.endsWith('.json')).sort()) {
  const sc: Scenario = JSON.parse(fs.readFileSync(path.join(suite, f), 'utf8'));
  const m = model(sc);
  const ref = m.cls.map((c) => c.cls).join(' ');
  const row: any = { model: ref, events: m.ev.map((e: any) => `${e.e}@${e.t.toFixed(2)}${e.y != null ? '/y' + e.y.toFixed(2) : ''}`).join(' ') };
  n++;
  for (const mode of modes) {
    const counts = new Map<string, number>();
    const add = (o: any, p: Profile) => { const k = runDj(o, p).presses.map((x) => x.cls).join(' '); counts.set(k, (counts.get(k) ?? 0) + 1); };
    if (mode === 'ideal') { const p = scenarioProfile(sc); add(runBevy(code, {}, p, true), p); }
    else for (const b of schedules) for (let s = 0; s <= sc.fps; s++) {
      const p = { ...withBevySchedule(scenarioProfile(sc, sc.fps, s), b), settle_dt: (b as any).settle_dt, settle_sdt: (b as any).settle_sdt } as any;
      add(runBevy(code, {}, p), p);
    }
    const tot = [...counts.values()].reduce((a, b) => a + b, 0), ok = counts.get(ref) ?? 0;
    row[mode] = Object.fromEntries(counts);
    if (mode === 'ideal' && ok === tot) idealOk++;
    if (mode === 'udt') { runs += tot; runsOk += ok; }
  }
  out.scenarios[sc.id] = row;
  console.log(`${sc.id.padEnd(40)} model ${ref.padEnd(26)} ${modes.map((md) => `${md} ${Object.entries(row[md]).map(([k, v]) => `${k}${md === 'udt' ? ' x' + v : ''}`).join(' | ')}`).join('   ')}`);
  console.log(`${''.padEnd(40)} model events: ${row.events}`);
}
console.log(`${path.basename(suite)}${djOff ? ' (double jump off)' : ''}: ideal strict = model ${idealOk}/${n}${modes.includes('udt') ? `, udt runs ${runsOk}/${runs}` : ''}`);
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(out, null, 1));
