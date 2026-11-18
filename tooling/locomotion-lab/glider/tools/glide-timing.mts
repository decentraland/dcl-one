// Glider timing, scene (ideal: answers every frame) vs recorded Unity runs, on the scenarios where Unity opens the prop.
// Times are seconds from the press that opens the prop (Unity: the press owning the 'opening' frame; scene: the latest
// press at or before the first glider Start clip frame). open = first opening frame, clamp = first frame of a fall held
// at -1 m/s (3 frames), close = first closing frame, land = first ground frame after the opening.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx glider/tools/glide-timing.mts --scene glider/scene
//   [--suite double-jump/scenarios-dj] [--unity traces/unity-dj/unity,traces/unity-2040/dj/unity] [--const A=1,...]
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
const suite = path.resolve(ROOT, opt('suite', 'double-jump/scenarios-dj')!);
const unityDirs = opt('unity', 'traces/unity-dj/unity,traces/unity-2040/dj/unity')!.split(',').filter(Boolean).map((d) => path.resolve(ROOT, d));
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const f2 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? '  -  ' : x.toFixed(2).padStart(5));
type T = { open: number | null; clamp: number | null; close: number | null; land: number | null };

function unityT(file: string): T | null {
  const F = load(file).frames;
  const oi = F.findIndex((f: any) => f.glide === 'opening');
  if (oi < 0) return null;
  let pi = -1; for (let i = 0; i <= oi; i++) if (F[i].jump && (i === 0 || !F[i - 1].jump)) pi = i;
  const p = F[pi].t;
  const ci = F.findIndex((f: any, i: number) => i > oi && Math.abs(f.vgy + 1) < 0.01);
  const ki = F.findIndex((f: any, i: number) => i > oi && f.glide === 'closing');
  const li = F.findIndex((f: any, i: number) => i > oi && f.g);
  return { open: F[oi].t - p, clamp: ci >= 0 ? F[ci].t - p : null, close: ki >= 0 ? F[ki].t - p : null, land: li >= 0 ? F[li].t - p : null };
}

function sceneT(sc: Scenario): T | null {
  const p = scenarioProfile(sc);
  const o = runBevy(code, {}, p, true);
  const a = o.anim!, t = o.series.t, y = o.y!, vy = o.vy!;
  const oi = a.findIndex((s) => /Gliding_AvatarStartRig/.test(s));
  if (oi < 0) return null;
  // presses from the scenario events (frame = ceil)
  let pt = 0; for (const e of sc.events) if (e.jump && Math.ceil(e.t * sc.fps - 1e-6) / sc.fps <= t[oi] + 1e-9) pt = Math.ceil(e.t * sc.fps - 1e-6) / sc.fps;
  const held = (i: number) => [0, 1, 2].every((k) => i + k < vy.length && Math.abs(vy[i + k] + 1) < 0.03 && y[i + k] > 1e-4);
  const ci = vy.findIndex((_, i) => i > oi && held(i));
  const ki = a.findIndex((s, i) => i > oi && /Gliding_AvatarEndRig|Hard_Landing_GliderRig/.test(s));
  const li = y.findIndex((v, i) => i > oi && v <= 1e-4);
  // t[i] is the frame's end time in the harness series; the Unity frame time is its start: compare frame starts
  const st = (i: number) => (i >= 0 ? t[i] - o.series.dt[i] - pt : null);
  return { open: st(oi), clamp: st(ci), close: st(ki), land: st(li) };
}

const files = fs.readdirSync(suite).filter((f) => f.endsWith('.json')).sort();
console.log(`${'scenario'.padEnd(30)} | Unity open clamp close land (each repeat)                  | scene open clamp close land`);
for (const f of files) {
  const sc: Scenario = JSON.parse(fs.readFileSync(path.join(suite, f), 'utf8'));
  const key = f.replace(/\.json$/, '');
  const us = unityDirs.flatMap((d) => fs.existsSync(d) ? fs.readdirSync(d).filter((x) => x.startsWith(key + '__')).map((x) => unityT(path.join(d, x))) : []);
  const s = sceneT(sc);
  if (!us.some(Boolean) && !s) continue;
  const fmt = (x: T | null) => (x ? `${f2(x.open)} ${f2(x.clamp)} ${f2(x.close)} ${f2(x.land)}` : '  (no prop)            ');
  console.log(`${key.padEnd(30)} | ${us.map(fmt).join(' ;')} | ${fmt(s)}`);
}
