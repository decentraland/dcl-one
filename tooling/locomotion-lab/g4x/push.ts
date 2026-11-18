// Kata 01d4: scene pushes (Physics.applyImpulseToPlayer / applyForceToPlayer) on a flat plane, for several scene sources.
// tsx 01d4/push.ts --scenes 01d4/scenes/head,01d4/scenes/upstream,... [--fps 60] [--assist slopeLimit,snap,step|none]
//   [--delay 1] [--only name,...] [--dump name] [--json out.json]
// Engine (crates/user_input/src/avatar_movement.rs): every frame the scene is dispatched with externalVelocity = impulses
// + force * dt summed since the previous dispatch (apply_impulses / accumulate_movement_periods); its reply is applied
// from `delay` frames later; pos.y += vy * dt, clamped at the plane y = 0. With the snap assist the engine also snaps a
// step that started grounded (feet <= 0.05) and asked for no rise down to the plane when it is within 0.15 m.
import { bundleScene, SceneInstance } from '../harness/lib/scene.ts';
import * as fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const scenes = opt('scenes', '01d4/scenes/head')!.split(',');
const fpsList = opt('fps', '60')!.split(',').map(Number);
const assistArg = opt('assist', 'slopeLimit,snap,step')!;
const assist = assistArg === 'none' ? '' : assistArg;
if (assist) (globalThis as any).__explorerConfigurations = { avatarMovementAssist: assist };
const delay = +opt('delay', '1')!;
const only = opt('only')?.split(',');
const dumpName = opt('dump');

type Impulse = { t: number; v: number };
type Force = { from: number; to: number; f: number };
type Scn = {
  name: string; dur: number;
  y0?: number;                 // placed at this height at t = 0 (engine placement), else standing
  imp?: Impulse[]; force?: Force[];
  jump?: [number, number][];   // jump key held over [from, to)
  marks?: number[];            // report the height at these times
};

const every = (from: number, to: number, step: number, v: number): Impulse[] => {
  const out: Impulse[] = [];
  for (let t = from; t < to - 1e-9; t += step) out.push({ t: +t.toFixed(6), v });
  return out;
};

const SCN: Scn[] = [
  { name: 'pad6-stand', dur: 2.5, imp: [{ t: 0.5, v: 6 }] },
  { name: 'pad10-stand', dur: 3, imp: [{ t: 0.5, v: 10 }] },
  { name: 'pad6-fall', dur: 4, y0: 20, imp: [{ t: 0.8, v: 6 }], marks: [0.8, 1.0, 1.4] },
  { name: 'down5-fall', dur: 4, y0: 20, imp: [{ t: 0.5, v: -5 }], marks: [0.5, 1.0] },
  { name: 'force9-stand', dur: 3.5, force: [{ from: 0.5, to: 3.5, f: 9 }], marks: [1.5, 2.5, 3.5] },
  { name: 'force11-stand', dur: 3.5, force: [{ from: 0.5, to: 3.5, f: 11 }], marks: [1.5, 2.5, 3.5] },
  { name: 'force15-stand', dur: 3.5, force: [{ from: 0.5, to: 3.5, f: 15 }], marks: [1.5, 2.5, 3.5] },
  { name: 'force9-air', dur: 3, y0: 10, force: [{ from: 0, to: 3, f: 9 }], marks: [1, 2, 3] },
  { name: 'force11-air', dur: 3, y0: 10, force: [{ from: 0, to: 3, f: 11 }], marks: [1, 2, 3] },
  { name: 'force15-air', dur: 3, y0: 10, force: [{ from: 0, to: 3, f: 15 }], marks: [1, 2, 3] },
  // nearnshaw/Jetpack: a 6 m/s kick, then 0.8 m/s every 0.1 s for 2.7 s
  { name: 'jetpack', dur: 6, imp: [{ t: 0.5, v: 6 }, ...every(0.6, 3.3, 0.1, 0.8)], marks: [1.5, 2.5, 3.3] },
  { name: 'stream1.1x10Hz', dur: 4, imp: every(0.5, 3.5, 0.1, 1.1), marks: [1.5, 2.5, 3.5] },
  { name: 'stream0.5x10Hz', dur: 4, imp: every(0.5, 3.5, 0.1, 0.5), marks: [1.5, 2.5, 3.5] },
  { name: 'nudge0.1x10Hz-fall', dur: 4, y0: 30, imp: every(0.2, 4, 0.1, 0.1), marks: [1, 2] },
  // pushes and the player's own moves
  { name: 'tap-jump', dur: 2, jump: [[0.5, 0.6]] },
  { name: 'held-jump', dur: 2, jump: [[0.5, 1.2]] },
  { name: 'tap+pad6@rise', dur: 3, jump: [[0.5, 0.6]], imp: [{ t: 0.6, v: 6 }] },
  { name: 'held+pad6@rise', dur: 3, jump: [[0.5, 1.2]], imp: [{ t: 0.6, v: 6 }] },
  { name: 'tap+pad6@fall', dur: 3, jump: [[0.5, 0.6]], imp: [{ t: 0.95, v: 6 }] },
  { name: 'tap+down5@rise', dur: 2, jump: [[0.5, 0.6]], imp: [{ t: 0.6, v: -5 }] },
  { name: 'force9+tap', dur: 3, force: [{ from: 0, to: 3, f: 9 }], jump: [[0.5, 0.6]] },
  { name: 'pad6+jump-on-rise', dur: 3, imp: [{ t: 0.5, v: 6 }], jump: [[0.7, 0.8]] },
  { name: 'dj+pad6@hover', dur: 3.5, jump: [[0.5, 0.6], [1.0, 1.1]], imp: [{ t: 1.12, v: 6 }] },
  { name: 'glide', dur: 6, jump: [[0.5, 0.6], [0.7, 0.8], [1.3, 5.5]], marks: [2.0, 2.5, 3.0] },
  { name: 'glide+pad6', dur: 6, jump: [[0.5, 0.6], [0.7, 0.8], [1.3, 5.5]], imp: [{ t: 2.0, v: 6 }], marks: [2.0, 2.5, 3.0] },
  { name: 'glide+down5', dur: 6, jump: [[0.5, 0.6], [0.7, 0.8], [1.3, 5.5]], imp: [{ t: 2.0, v: -5 }], marks: [2.0, 2.5, 3.0] },
  { name: 'glide+force11', dur: 6, jump: [[0.5, 0.6], [0.7, 0.8], [1.3, 5.5]], force: [{ from: 2.0, to: 3.0, f: 11 }], marks: [2.0, 2.5, 3.0] },
  { name: 'pad15+dj', dur: 5, imp: [{ t: 0.5, v: 15 }], jump: [[1.2, 1.3]], marks: [1.2, 1.6] },
];

type Run = { y: number[]; vy: number[]; t: number[] };
const NO_IN = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };

function run(code: string, s: Scn, fps: number): Run {
  const dt = 1 / fps;
  const inst = new SceneInstance(code, {});
  inst.cameraYaw = 0; inst.playerYaw = 0;
  const pos = { x: 0, y: 0, z: 0 };
  let applied = { x: 0, y: 0, z: 0 };
  let periodVel: any, periodAct: any;
  let ext = 0;
  const pending = new Map<number, { x: number; y: number; z: number }>();
  const warm = Math.round(1.0 * fps);
  const n = warm + Math.round(s.dur * fps);
  const out: Run = { y: [], vy: [], t: [] };
  const impAt = new Map<number, number>();
  for (const im of s.imp ?? []) {
    const f = warm + Math.round(im.t * fps);
    impAt.set(f, (impAt.get(f) ?? 0) + im.v);
  }
  for (let i = 0; i < n; i++) {
    const t = (i - warm) * dt;
    if (i === warm && s.y0 !== undefined) { pos.y = s.y0; }
    // this frame's pushes
    ext += impAt.get(i) ?? 0;
    for (const f of s.force ?? []) if (i >= warm && t >= f.from - 1e-9 && t < f.to - 1e-9) ext += f.f * dt;
    // dispatch
    inst.playerPos = { ...pos }; inst.rayPos = { ...pos };
    const jump = i >= warm && (s.jump ?? []).some(([a, b]) => t >= a - 1e-9 && t < b - 1e-9);
    inst.input = { ...NO_IN, jump };
    inst.info = {
      stepTime: dt, previousStepTime: dt,
      requestedVelocity: periodVel && { ...periodVel }, actualVelocity: periodAct && { ...periodAct },
      externalVelocity: ext !== 0 ? { x: 0, y: ext, z: 0 } : undefined,
    };
    ext = 0;
    const rep = inst.tick(dt);
    pending.set(i + delay, { ...rep.velocity });
    // apply
    const r = pending.get(i);
    if (r) { applied = r; pending.delete(i); }
    if (applied.x !== 0 || applied.y !== 0 || applied.z !== 0) {
      const y0 = pos.y;
      const grounded = y0 <= 0.05;
      pos.y = Math.max(0, pos.y + applied.y * dt);
      if (assist.includes('snap') && grounded && applied.y <= 0 && pos.y <= 0.15) pos.y = 0;
      periodVel = { ...applied };
      periodAct = { x: applied.x, y: (pos.y - y0) / dt, z: applied.z };
    } else {
      periodVel = undefined; periodAct = undefined;
      // the engine's ground snap also settles an avatar that stands still within the grounded height
      if (assist.includes('snap') && pos.y > 1e-3 && pos.y <= 0.05) pos.y = 0;
    }
    if (i >= warm) { out.t.push(t); out.y.push(pos.y); out.vy.push(applied.y); }
  }
  return out;
}

type Sum = { peak: number; tPeak: number; land: number | null; end: number; marks: number[] };
function summarize(s: Scn, r: Run): Sum {
  // from the first push or jump (or the start)
  const t0 = Math.min(...[...(s.imp ?? []).map((x) => x.t), ...(s.force ?? []).map((x) => x.from), ...(s.jump ?? []).map((x) => x[0]), s.y0 !== undefined ? 0 : Infinity]);
  let peak = -Infinity, tPeak = 0, land: number | null = null, air = false;
  for (let k = 0; k < r.t.length; k++) {
    if (r.t[k] < t0 - 1e-9) continue;
    if (r.y[k] > peak) { peak = r.y[k]; tPeak = r.t[k]; }
    if (r.y[k] > 0.02) air = true;
    else if (air && land === null && r.y[k] <= 0.005) land = r.t[k];
  }
  const at = (tt: number) => r.y[Math.min(r.y.length - 1, Math.max(0, r.t.findIndex((x) => x >= tt - 1e-9)))];
  return { peak, tPeak, land, end: r.y[r.y.length - 1], marks: (s.marks ?? []).map(at) };
}

const f2 = (x: number | null) => (x === null ? '-' : x.toFixed(2));
const result: any = {};
for (const fps of fpsList) {
  const codes = await Promise.all(scenes.map((d) => bundleScene(d)));
  console.log(`== fps ${fps}, reply delay ${delay} frame(s), assist ${assist || 'none'}`);
  console.log(['scenario', ...scenes.map((d) => d.split('/').pop())].join(' | '));
  for (const s of SCN) {
    if (only && !only.includes(s.name)) continue;
    const cells: string[] = [];
    for (let j = 0; j < scenes.length; j++) {
      const r = run(codes[j], s, fps);
      const m = summarize(s, r);
      (result[fps] ??= {})[s.name] ??= {};
      result[fps][s.name][scenes[j]] = args.includes('--traces') ? { ...m, y: r.y, vy: r.vy } : m;
      cells.push(`peak ${f2(m.peak)}@${f2(m.tPeak)} land ${f2(m.land)} end ${f2(m.end)}${m.marks.length ? ' y(' + (s.marks ?? []).join(',') + ')=' + m.marks.map(f2).join(',') : ''}`);
      if (dumpName === s.name) {
        for (let k = 0; k < r.t.length; k++) console.error(`${scenes[j].split('/').pop()} ${r.t[k].toFixed(3)} y ${r.y[k].toFixed(4)} vy ${r.vy[k].toFixed(3)}`);
      }
    }
    console.log([s.name, ...cells].join(' | '));
    if (s.name.startsWith('glide+')) {
      // the push's share of the applied vertical speed against the glide's own fall (-1 m/s): time after the push (or
      // the force's start / end) until 63 % and 90 % of it is gone (or, for a force's start, reached)
      const dec: string[] = [];
      for (let j = 0; j < scenes.length; j++) {
        const r = run(codes[j], s, fps);
        const dev = r.vy.map((v) => v + 1);
        const from = (t0: number) => r.t.findIndex((x) => x >= t0 - 1e-9);
        const decay = (t0: number, t1: number) => {
          const k0 = from(t0), k1 = from(t1);
          let pk = k0;
          for (let k = k0; k < k1; k++) if (Math.abs(dev[k]) > Math.abs(dev[pk])) pk = k;
          const d0 = dev[pk];
          if (Math.abs(d0) < 0.05) return `max ${d0.toFixed(2)}`;
          const at = (q: number) => { for (let k = pk; k < k1; k++) if (Math.abs(dev[k]) <= q * Math.abs(d0)) return (r.t[k] - t0).toFixed(2); return '>' + (t1 - t0).toFixed(1); };
          return `max ${d0.toFixed(2)} 63% ${at(0.37)} 90% ${at(0.1)}`;
        };
        if (s.force) {
          const f = s.force[0];
          const k0 = from(f.from), k1 = from(f.to);
          const steady = dev.slice(k1 - Math.round(0.3 * fps), k1).reduce((a, x) => a + x, 0) / Math.round(0.3 * fps);
          const rise = (q: number) => { for (let k = k0; k < k1; k++) if (Math.abs(dev[k]) >= q * Math.abs(steady)) return (r.t[k] - f.from).toFixed(2); return '-'; };
          dec.push(`on: steady ${steady.toFixed(2)} 63% ${rise(0.63)} 90% ${rise(0.9)}; off: ${decay(f.to, f.to + 1.2)}`);
        } else {
          const t0 = s.imp![0].t;
          dec.push(decay(t0, t0 + 1.5));
        }
      }
      console.log([`  ${s.name} decay`, ...dec].join(' | '));
      (result[fps][s.name].decay = dec);
    }
  }
}
const jo = opt('json');
if (jo) fs.writeFileSync(jo, JSON.stringify(result, null, 1));
