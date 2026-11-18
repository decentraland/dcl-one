const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Geometry replay (from stairs-slopes/sim.ts): the real movement scene driven like the engine on the ledge, wall and
// hard-landing lanes (worlds.ts), with the engine's collide-and-slide (geo.ts) and raycasts against the lane
// (geoscene.ts). Writes Bevy-format traces the scenarios-geo analysis reads.
// (from tooling/locomotion-lab)
//   harness/node_modules/.bin/tsx ledge-wall/sim.ts --scene <src> --label <name> [--suites stairs,slopes]
//     [--mode replay|u60] [--only <regex>] [--const NAME=v,...]
// replay: each live Bevy trace's own frames (dt), consumed input and reply schedule (traces/geo-bevy).
// u60:    steady 60 fps with the Unity trace's input (traces/geo-unity, same scenario and repeat) and the reply delays of
//         the Bevy trace of the same scenario (harness/lib/jump.ts withBevySchedule).
// Output: ledge-wall/sim/<label>/<suite>/<sub>/<scenario>__fps60__r<k>.jsonl
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { decodeInput, type Profile } from '../harness/lib/profile.ts';
import { withBevySchedule } from '../harness/lib/jump.ts';
import { traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
import { GeoScene } from '../stairs-slopes/geoscene.ts';
import { contactHeight, groundHeight, move, type World } from '../stairs-slopes/geo.ts';
import { worldFor } from './worlds.ts';

const ROOT = LAB;
if (process.env.LWDBG) (globalThis as any).LWDBG = 1;
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const label = opt('label', 'test')!;
const mode = opt('mode', 'replay')!;
const suites = opt('suites', 'ledge,wall,hard-landing')!.split(',');
const only = opt('only') ? new RegExp(opt('only')!) : null;
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });

type V3 = { x: number; y: number; z: number };
const NO_INPUT = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

function readTrace(file: string) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { header: lines.find((l) => l.type === 'header'), frames: lines.filter((l) => l.type === 'frame') };
}

/** Runs one profile from `start` (feet) in world w; returns Bevy-format frame lines. */
function runGeo(p: Profile, w: World, start: V3, settleS: number, placed: boolean) {
  const input = decodeInput(p);
  // --press-shift N: the first jump press starts N frames later (earlier if negative), its release unchanged
  const shift = +(opt('press-shift', '0')!);
  if (shift) {
    const s0 = input.findIndex((x) => x.jump);
    if (s0 >= 0) {
      let e0 = s0; while (e0 < input.length && input[e0].jump) e0++;
      for (let i = Math.min(s0, s0 + shift); i < Math.max(s0, s0 + shift); i++) if (i >= 0 && i < e0) input[i] = { ...input[i], jump: shift < 0 };
    }
  }
  const inst = new GeoScene(code, {});
  inst.world = w;
  inst.cameraYaw = p.camera_yaw;
  inst.playerYaw = p.camera_yaw;
  const pos: V3 = { ...start };
  const sent: V3 = { ...pos };
  let sentYaw = inst.playerYaw;
  let applied: V3 = { x: 0, y: 0, z: 0 };
  let periodVel: V3 | undefined, periodAct: V3 | undefined;
  const meanDt = p.dt.reduce((a, b) => a + b, 0) / p.n;

  const physics = (dt: number) => {
    if (applied.x === 0 && applied.y === 0 && applied.z === 0) { periodVel = undefined; periodAct = undefined; return; }
    const y0 = pos.y, x0 = pos.x;
    const [nx, ny] = move(w, [pos.x, pos.y], [applied.x, applied.y], dt);
    pos.x = nx; pos.y = Math.max(0, ny); pos.z += applied.z * dt;
    periodVel = { ...applied };
    periodAct = { x: (pos.x - x0) / dt, y: (pos.y - y0) / dt, z: applied.z };
  };
  const dispatch = (dt: number, sdt: number, inp: typeof NO_INPUT) => {
    const dx = pos.x - sent.x, dy = pos.y - sent.y, dz = pos.z - sent.z;
    if (dx * dx + dy * dy + dz * dz > 0.0001 || Math.abs(inst.playerYaw - sentYaw) * Math.PI / 180 > 0.0001) {
      sent.x = pos.x; sent.y = pos.y; sent.z = pos.z; sentYaw = inst.playerYaw;
    }
    inst.playerPos = { ...sent };
    inst.rayPos = { ...pos };
    inst.input = inp;
    inst.info = { stepTime: dt, previousStepTime: sdt, requestedVelocity: periodVel && { ...periodVel }, actualVelocity: periodAct && { ...periodAct } };
    return inst.tick(sdt);
  };

  // settle: frames of the mean dt with a reply each frame, the engine moving the avatar. A placed start then runs until
  // the engine's first grounded frame (at most 5 s), on the live schedule: a dispatch every other frame, its reply
  // applied from the next frame until the following one lands (the snap onto a ledge corner overshoots as live).
  const sdtF = (p as any).settle_dt ?? meanDt;
  let st = 0;
  while (st < settleS - 1e-9) {
    const rep = dispatch(sdtF, sdtF, NO_INPUT);
    applied = { ...rep.velocity };
    inst.playerYaw = -rep.orientation;
    physics(sdtF);
    st += sdtF;
  }
  if (placed) {
    let rep: any = null;
    for (let k = 0; contactHeight(w, [pos.x, pos.y]) > 0.05 && k * sdtF < 5; k++) {
      if (rep) { applied = { ...rep.velocity }; inst.playerYaw = -rep.orientation; rep = null; }
      else rep = dispatch(sdtF, 2 * sdtF, NO_INPUT);
      physics(sdtF);
      if (process.env.SIMDBG) console.log('settle', k, JSON.stringify(applied), pos.x.toFixed(5), pos.y.toFixed(5));
    }
  }
  if (!placed) { // a 'still' start: the recorder waits for the avatar at the spawn
    if (Math.hypot(pos.x - start.x, pos.y - start.y) > 0.05) console.warn(`  settle moved the avatar ${pos.x.toFixed(3)},${pos.y.toFixed(3)}`);
  }

  const { d, r, sdt } = p.ticks!;
  const pending = new Map<number, any>();
  for (let k = 0; k < d.length; k++) {
    if (d[k] >= 0) continue;
    pending.set(r[k], dispatch(meanDt, meanDt, NO_INPUT));
  }
  let k = d.findIndex((x) => x >= 0);
  const out: any[] = [];
  let t = 0;
  for (let i = 0; i < p.n; i++) {
    const dt = p.dt[i];
    t += i === 0 ? 0 : dt;
    while (k >= 0 && k < d.length && d[k] === i) {
      pending.set(r[k], dispatch(dt, sdt[k] ?? dt, input[i]));
      k++;
    }
    const rep = pending.get(i);
    if (rep) { applied = { ...rep.velocity }; inst.playerYaw = -rep.orientation; pending.delete(i); }
    physics(dt);
    const gh = groundHeight(w, [pos.x, pos.y]);
    out.push({
      type: 'frame', i, t: r6(t), dt: r6(dt), in: { fwd: input[i].fwd, right: input[i].right, walk: input[i].walk, sprint: input[i].sprint, jump: input[i].jump },
      pos: [r6(pos.x), r6(pos.y), r6(pos.z)], vel: [r6(applied.x), r6(applied.y), r6(applied.z)], grounded: gh <= 0.05,
      extra: { vel_requested: [r6(applied.x), r6(applied.y), r6(applied.z)], scene_tick: rep ? 1 : 0, ground: r6(gh) },
    });
  }
  return out;
}

function walkDir(dir: string): string[] {
  const res: string[] = [];
  if (!fs.existsSync(dir)) return res;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const q = path.join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith('_')) res.push(...walkDir(q));
    else if (e.name.endsWith('.jsonl')) res.push(q);
  }
  return res.sort();
}

let n = 0;
const t0 = Date.now();
for (const suite of suites) {
  const bdir = path.join(ROOT, 'traces/geo-bevy', suite);
  for (const bf of walkDir(bdir)) {
    const rel = path.relative(bdir, bf).split(path.sep).join('/');
    if (only && !only.test(rel)) continue;
    const bt = traceProfile(bf);
    const { header } = bt;
    // dispatch before t = 0 when the first reply carries no velocity, else on frame 0; first tick dt = frame dt
    const r0 = bt.reply[0];
    const vq = r0 >= 0 ? bt.frames[r0].extra.vel_requested : [0, 0, 0];
    const d0 = Math.hypot(vq[0], vq[2]) < 1e-6 ? -1 : 0;
    bt.setFit(d0, bt.prof.dt[Math.max(0, d0)], 0);
    let prof: Profile = bt.prof;
    let sp = header.extra?.start_pos ?? bt.frames[0].pos;
    const spawn = header.extra?.spawn ?? sp;
    const placed = header.extra?.start === 'placed';
    const sub = path.dirname(rel);
    const file = path.basename(rel);
    if (mode === 'u60') {
      const uf = path.join(ROOT, 'traces/geo-unity', suite, sub, 'unity', file);
      if (!fs.existsSync(uf)) { console.warn(`no unity trace ${uf}`); continue; }
      const u = readTrace(uf);
      const n = u.frames.length;
      const uprof: Profile = {
        ...prof, n, dt: u.frames.map((f: any, i: number) => (i === 0 ? 1 / 60 : r6(f.dt))),
        input: [], ticks: undefined,
      } as any;
      u.frames.forEach((f: any, i: number) => {
        const x: any = [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, f.in.jump ? 1 : 0];
        const last = uprof.input[uprof.input.length - 1];
        if (!last || last.slice(1).some((v: any, j: number) => v !== x[j + 1])) uprof.input.push(x);
      });
      prof = withBevySchedule(uprof, prof);
      sp = placed ? spawn : sp;
    }
    const w = worldFor(header.scenario);
    const start: V3 = placed ? { x: spawn[0], y: spawn[1], z: spawn[2] } : { x: sp[0], y: sp[1], z: sp[2] };
    if (process.env.LOCO_OUT) (globalThis as any).__loco = [];
    const frames = runGeo(prof, w, start, header.extra?.settle ?? 1, placed);
    const hdr = { ...header, client: 'bevy', client_version: `harness ${label} ${mode}`, extra: { ...header.extra, harness: { label, mode, consts } } };
    const outDir = path.join(ROOT, 'ledge-wall/sim', label, suite, sub);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, file), [hdr, ...frames].map((l) => JSON.stringify(l)).join('\n') + '\n');
    if (process.env.LOCO_OUT) fs.writeFileSync(path.join(outDir, file.replace(/\.jsonl$/, '.loco.txt')), (globalThis as any).__loco.join('\n') + '\n');
    n++;
  }
}
console.log(`${label} ${mode}: ${n} traces in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
