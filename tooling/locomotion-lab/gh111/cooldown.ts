// #111: the landing stun follows the scene's AvatarLocomotionSettings.hardLandingCooldown; unset keeps LANDING_STUN_TIME.
// Harness (ideal, 60 fps) on the 10 m / 4.7 m ledges, the keys held through the landing until the end.
// (from tooling/locomotion-lab) harness/node_modules/.bin/tsx gh111/cooldown.ts --scene <src> [--json f]
// The locomotion component reaches the scene through AvatarMovementInfo.activeAvatarLocomotionSettings; the harness
// stand-in has none, so initParamters' argument is replaced in the bundle by globalThis.__gh111Loco when set.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { runBevy } from '../harness/lib/engines.ts';
import { scenarioProfile, setQuantize } from '../harness/lib/dj.ts';
import { ROOT } from '../harness/lib/profile.ts';
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
setQuantize('ceil');
const raw = await bundleScene(path.resolve(opt('scene')!));
const HEAD = 'function initParamters(locomotion, modifiers) {';
if (raw.split(HEAD).length !== 2) throw new Error('initParamters signature not found once in the bundle');
const code = raw.replace(HEAD, HEAD + ' if (globalThis.__gh111Loco !== undefined) locomotion = globalThis.__gh111Loco;');
const R = 4.1, STEP = 0.02, FRAME = 1 / 60;

// touchdown after an airtime -> first frame with horizontal speed again (the avatar stops within 3 frames)
function stuns(t: number[], y: number[], hs: number[], g: boolean[]) {
  const out: { t: number; drop: number; stun: number | null }[] = [];
  let top = -Infinity, air = false;
  for (let i = 1; i < t.length; i++) {
    if (g[i - 1] && !g[i]) { air = true; top = y[i - 1]; }
    if (!g[i]) top = Math.max(top, y[i]);
    if (air && !g[i - 1] && g[i]) {
      let stop = -1, m = -1;
      for (let k = i; k <= i + 3 && k < t.length; k++) if (hs[k] <= 0.05) { stop = k; break; }
      if (stop >= 0) for (let k = stop + 1; k < t.length; k++) if (hs[k] > 0.05) { m = k; break; }
      out.push({ t: t[i], drop: top - y[i], stun: stop < 0 ? 0 : m >= 0 ? t[m] - t[i] : null });
      air = false;
    }
  }
  return out;
}
function run(sc: any, h: number, loco: any) {
  (globalThis as any).__gh111Loco = loco;
  try {
    const o = runBevy(code, {}, { ...scenarioProfile(sc), ledge: { h, r: R } } as any, true);
    const gAt = (i: number) => (Math.hypot(o.series.x[i], o.series.z[i]) < R ? h : 0);
    const n = o.series.t.length, g: boolean[] = [], hs: number[] = [];
    for (let i = 0; i < n; i++) { g.push(o.y![i] - gAt(i) <= 0.05); hs.push(Math.hypot(o.series.vx[i], o.series.vz[i])); }
    return stuns(o.series.t, o.y!, hs, g);
  } finally { (globalThis as any).__gh111Loco = undefined; }
}

// unset: no component (undefined) and a component without the field; then scene-set lengths
const CASES: [string, any, number | null][] = [
  ['no component', undefined, null],
  ['component, field unset', { walkSpeed: 1.5 }, null],
  ['0', { hardLandingCooldown: 0 }, 0],
  ['0.3', { hardLandingCooldown: 0.3 }, 0.3],
  ['0.75', { hardLandingCooldown: 0.75 }, 0.75],
  ['2', { hardLandingCooldown: 2 }, 2],
  ['5', { hardLandingCooldown: 5 }, 5],
  ['-1', { hardLandingCooldown: -1 }, -1],
];
// the last one drops 7.8 m: no stunning landing whatever the cooldown
const SCEN = [['h10', 10, 'hl-h10-jog-walkoff-hold'], ['h10', 10, 'hl-h10-run-walkoff-hold'], ['h10', 10, 'hl-h10-walk-walkoff-hold'],
  ['h10', 10, 'hl-h10-jog-airjump'], ['h4.7', 4.7, 'hl-h4.7-run-edgejump-airjump'], ['h4.7', 4.7, 'hl-h4.7-jog-edgejump-airjump']] as const;
const NO_STUN = new Set(['hl-h4.7-jog-edgejump-airjump']);
const f2 = (x: number | null) => (x == null ? '-' : x.toFixed(2));
let fail = 0;
const res: any = {};
for (const [sub, h, id] of SCEN) {
  const sc = JSON.parse(fs.readFileSync(path.join(ROOT, 'scenarios-geo/hard-landing', sub, id + '.json'), 'utf8'));
  // keep the keys as recorded until the last press, then hold them to the end (a 5 s stun needs the time)
  const lastHeld = [...sc.events].reverse().find((e: any) => e.fwd || e.right);
  sc.events = sc.events.filter((e: any) => e.t <= lastHeld.t);
  sc.duration = Math.max(sc.duration, 12);
  console.log(id);
  let base: number | null = null;
  for (const [name, loco, c] of CASES) {
    const all = run(sc, h, loco);
    if (NO_STUN.has(id)) {
      const ok = all.length === 1 && all[0].drop < 8 && all[0].stun === 0;
      if (!ok) fail++;
      res[`${id}/${name}`] = { lands: all, ok };
      console.log(`  ${name.padEnd(24)} landings ${all.length}  drop ${f2(all[0]?.drop ?? null)}  stun ${f2(all[0]?.stun ?? null)} s  want 0.00  ${ok ? 'ok' : 'FAIL'}`);
      continue;
    }
    const L = all.filter((l) => l.drop > 8);
    const s = L.length === 1 ? L[0].stun : null;
    if (c === null && base === null) base = s;
    // the stun covers round(c / STEP) steps from the landing step; unset = LANDING_STUN_TIME (38 steps, as 0.75)
    const steps = c === null ? 38 : Math.max(0, Math.round(c / STEP));
    // the unset run's touchdown -> first-move offset, shifted by the step difference; 0 steps: at most one stopped frame
    const want = steps === 0 ? 0 : base! + (steps - 38) * STEP;
    const ok = L.length === 1 && s != null && (steps === 0 ? s <= FRAME + 1e-6 : Math.abs(s - want) <= FRAME + 1e-6);
    if (!ok) fail++;
    res[`${id}/${name}`] = { lands: L, want, ok };
    console.log(`  ${name.padEnd(24)} stunning landings ${L.length}  stun ${f2(s)} s (${s == null ? '-' : Math.round(s / STEP)} st)  want ${f2(want)}  ${ok ? 'ok' : 'FAIL'}`);
  }
}
console.log(fail ? `FAIL ${fail}` : 'PASS');
if (opt('json')) fs.writeFileSync(opt('json')!, JSON.stringify(res, null, 1));
process.exitCode = fail ? 1 : 0;
