// Hard-landing stun: harness (ideal, 60 fps, ledge of h m within r of the start) vs recorded runs.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx stun-coyote/stun.ts --scene <src> [--r 4.1] [--const K=v]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
import { ROOT } from '../harness/lib/profile.ts';
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
setQuantize('ceil');
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const R = +opt('r', '4.1')!;
const f2 = (x: any, d = 2) => (x == null || !Number.isFinite(x) ? '-' : (+x).toFixed(d));

type F = { t: number; x: number; y: number; z: number; g: boolean; hs: number; vy: number; held: boolean; jump: boolean };
// metrics over a frame list: landings (touchdowns after >= 0.3 s airborne or the first), stun = touchdown -> first
// frame that moves horizontally (W held), speed during the stun, the next jump's launch and its horizontal speed
function metrics(F: F[], ground0: number) {
  const out: any = { lands: [] as any[] };
  let airFrom = -1, top = -Infinity;
  for (let i = 1; i < F.length; i++) {
    if (F[i - 1].g && !F[i].g) { airFrom = i; top = F[i - 1].y; }
    if (!F[i].g) top = Math.max(top, F[i].y);
    if (!F[i - 1].g && F[i].g && airFrom >= 0) {
      const L: any = { t: F[i].t, drop: top - F[i].y, hsIn: F[i - 1].hs };
      // stun: the avatar stops within 3 frames of the touchdown; it lasts until the first frame that moves again
      let stop = -1, m = -1, maxStun = 0;
      for (let k = i; k <= i + 3 && k < F.length; k++) if (F[k].hs <= 0.05) { stop = k; break; }
      if (stop >= 0) for (let k = stop + 1; k < F.length; k++) if (F[k].hs > 0.05) { m = k; break; }
      L.move = stop < 0 ? 0 : m >= 0 ? F[m].t - F[i].t : null;
      L.hsMove = m >= 0 ? F[Math.min(F.length - 1, m + 1)].hs : F[Math.min(F.length - 1, i + 1)].hs;
      if (stop >= 0) for (let k = stop; k < (m >= 0 ? m : F.length); k++) maxStun = Math.max(maxStun, F[k].hs);
      L.hsDuringStun = maxStun;
      out.lands.push(L);
      airFrom = -1;
    }
  }
  return out;
}
function unityFrames(file: string): F[] {
  const L = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'frame');
  return L.map((r, i) => {
    const p = L[Math.max(0, i - 1)];
    const dt = r.dt || 1 / 60;
    return { t: r.t, x: r.pos[0], y: r.pos[1], z: r.pos[2], g: r.grounded, hs: i ? Math.hypot(r.pos[0] - p.pos[0], r.pos[2] - p.pos[2]) / dt : 0, vy: r.extra.vel_gravity_y, held: !!(r.in.fwd || r.in.right), jump: r.in.jump };
  });
}
function harnessFrames(sc: any, h: number): F[] {
  const p: any = { ...scenarioProfile(sc), ledge: { h, r: R } };
  const o = runBevy(code, {}, p, true);
  const gAt = (i: number) => (Math.hypot(o.series.x[i], o.series.z[i]) < R ? h : 0);
  return o.series.t.map((t, i) => ({
    t, x: o.series.x[i], y: o.y![i], z: o.series.z[i], g: o.y![i] - gAt(i) <= 0.05, // the scene's grounded height
    hs: Math.hypot(o.series.vx[i], o.series.vz[i]), vy: o.vy![i], held: !!o.series.held[i], jump: false,
  }));
}
const fmtL = (L: any) => `land ${f2(L.t)} drop ${f2(L.drop)} stun ${f2(L.move)} (${L.move != null ? Math.round(L.move / 0.02) : '-'}tk) hsStun ${f2(L.hsDuringStun)} hsAfter ${f2(L.hsMove)}`;
const res: any = {};
for (const [sub, h] of [['h10', 10], ['h4.7', 4.7]] as const) {
  const dir = path.join(ROOT, 'scenarios-geo/hard-landing', sub), tdir = path.join(ROOT, 'traces/geo-unity/hard-landing', sub, 'unity');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const sc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const key = f.replace(/\.json$/, '');
    const us = fs.readdirSync(tdir).filter((u) => u.startsWith(key + '__')).sort().map((u) => metrics(unityFrames(path.join(tdir, u)), h));
    const hz = metrics(harnessFrames(sc, h), h);
    res[key] = { unity: us, harness: hz };
    console.log(key);
    us.forEach((u, k) => console.log(`  ref r${k + 1}  ${u.lands.map(fmtL).join(' | ')}`));
    console.log(`  harness ${hz.lands.map(fmtL).join(' | ')}`);
  }
}
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(res, null, 1));
