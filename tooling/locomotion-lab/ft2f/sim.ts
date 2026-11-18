const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// ft2f item 0: the geometry replay of stairs-slopes/sim.ts (stairs, slopes) and ledge-wall/sim.ts (ledge, wall,
// hard-landing) in one file, with a choice of trace set and of reply schedule.
// (from tooling/locomotion-lab)
//   harness/node_modules/.bin/tsx ft2f/sim.ts --scene <src> --label <name> --bevy traces/geo-bevy
//     [--suites stairs,slopes,ledge,wall,hard-landing] [--sched replay|inframe] [--only <regex>] [--press-shift N]
// replay:  each live trace's own frames, consumed input and reply schedule (a dispatch on the frame after the last
//          reply landed, its reply on the frame the live one landed), as the two source scripts.
// inframe: the same frames and input, but every frame dispatches and its reply lands in that frame (the engine never
//          misses the frame deadline). Settle and placement are the replay's, so t = 0 starts from the same state.
// Output: ft2f/sim/<label>/<suite>/<sub>/<scenario>__fps60__r<k>.jsonl
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../harness/lib/scene.ts';
import { decodeInput, type Profile } from '../harness/lib/profile.ts';
import { traceProfile } from '../harness/candidates/scratch-tools/tracefit.ts';
import { GeoScene } from '../stairs-slopes/geoscene.ts';
import { contactHeight, groundHeight, move, type World } from '../stairs-slopes/geo.ts';
import { worldFor } from '../ledge-wall/worlds.ts';
import { moveAssist, parseAssist, resetAssist } from './assist.ts';

const ROOT = LAB;
const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const label = opt('label', 'test')!;
const sched = opt('sched', 'replay')!;
const bevyRoot = opt('bevy', 'traces/geo-bevy')!;
const suites = opt('suites', 'stairs,slopes,ledge,wall,hard-landing')!.split(',');
const only = opt('only') ? new RegExp(opt('only')!) : null;
// --assist slopeLimit,snap,step: the engine's movement assists (assist.ts), announced to the scene as the explorer
// configuration avatarMovementAssist
const assistArg = opt('assist', '')!;
const assist = parseAssist(assistArg);
if (assistArg) (globalThis as any).__explorerConfigurations = { avatarMovementAssist: assistArg };
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });

type V3 = { x: number; y: number; z: number };
const NO_INPUT = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
let curFrame = -1;

/** Runs one profile from `start` (feet) in world w; returns Bevy-format frame lines. lw: the ledge-wall settle. */
function runGeo(p: Profile, w: World, start: V3, settleS: number, placed: boolean, lw: boolean) {
  const input = decodeInput(p);
  const shift = +(opt('press-shift', '0')!);
  if (shift) {
    const s0 = input.findIndex((x) => x.jump);
    if (s0 >= 0) {
      let e0 = s0; while (e0 < input.length && input[e0].jump) e0++;
      for (let i = Math.min(s0, s0 + shift); i < Math.max(s0, s0 + shift); i++) if (i >= 0 && i < e0) input[i] = { ...input[i], jump: shift < 0 };
    }
  }
  resetAssist();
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
    if (applied.x === 0 && applied.y === 0 && applied.z === 0) {
      periodVel = undefined; periodAct = undefined;
      // the engine's ground snap also settles an avatar that stands still
      if (assist.snap && groundHeight(w, [pos.x, pos.y]) > 1e-3) {
        const [nx, ny] = moveAssist(w, [pos.x, pos.y], [0, 0], dt, assist);
        if (nx !== pos.x || ny !== pos.y) {
          periodVel = { x: 0, y: 0, z: 0 }; periodAct = { x: (nx - pos.x) / dt, y: (ny - pos.y) / dt, z: 0 };
          pos.x = nx; pos.y = Math.max(0, ny);
        }
      }
      return;
    }
    const y0 = pos.y, x0 = pos.x;
    const [nx, ny] = assistArg ? moveAssist(w, [pos.x, pos.y], [applied.x, applied.y], dt, assist) : move(w, [pos.x, pos.y], [applied.x, applied.y], dt);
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
    const L = (globalThis as any).__loco;
    const n0 = Array.isArray(L) ? L.length : 0;
    const rep = inst.tick(sdt);
    if (Array.isArray(L) && opt('loco')) {
      for (const l of L.slice(n0)) console.error(`  d@${curFrame} x ${pos.x.toFixed(3)} ${l}`);
      console.error(`  d@${curFrame} x ${pos.x.toFixed(3)} y ${pos.y.toFixed(3)} req ${periodVel ? periodVel.x.toFixed(2) : '-'} -> v ${rep.velocity.x.toFixed(2)},${rep.velocity.y.toFixed(2)}`);
    }
    return rep;
  };

  const sdtF = (p as any).settle_dt ?? meanDt;
  let st = 0;
  if (lw) {
    // ledge-wall/sim.ts: settle, then a placed start runs until the first grounded frame on the live schedule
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
      }
    }
  } else {
    // stairs-slopes/sim.ts: settle with a reply each frame (a placed start: until grounded, at most 5 s more)
    for (let k = 0; ; k++) {
      const rep = dispatch(sdtF, sdtF, NO_INPUT);
      applied = { ...rep.velocity };
      inst.playerYaw = -rep.orientation;
      physics(sdtF);
      st += sdtF;
      const g = contactHeight(w, [pos.x, pos.y]) <= (placed ? 0.01 : 0.05);
      if (st >= settleS && (!placed || g || st >= settleS + 5)) break;
      if (!placed && st >= settleS) break;
    }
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
    curFrame = i;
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
if (opt('loco')) (globalThis as any).__loco = [];
for (const suite of suites) {
  const bdir = path.join(ROOT, bevyRoot, suite);
  const lw = !['stairs', 'slopes'].includes(suite);
  for (const bf of walkDir(bdir)) {
    const rel = path.relative(bdir, bf).split(path.sep).join('/');
    if (only && !only.test(rel)) continue;
    const bt = traceProfile(bf);
    const { header } = bt;
    if (!bt.frames.length) continue;
    const r0 = bt.reply[0];
    const vq = r0 >= 0 ? bt.frames[r0].extra.vel_requested : [0, 0, 0];
    const d0 = Math.hypot(vq[0], vq[2]) < 1e-6 ? -1 : 0;
    bt.setFit(d0, bt.prof.dt[Math.max(0, d0)], 0);
    const prof: Profile = bt.prof;
    if (sched === 'inframe') {
      // every frame dispatches and its reply lands in it; the scene's step dt as tracefit's setFit derives it from
      // the dispatch frames (frame start to frame start), the first one the replay's
      const start = bt.frames.map((f: any) => f.t - f.dt);
      const first = prof.ticks!.sdt.find((x) => x != null) ?? prof.dt[0];
      const d: number[] = [], r: number[] = [], sdt: (number | null)[] = [];
      for (let i = 0; i < prof.n; i++) { d.push(i); r.push(i); sdt.push(i === 0 ? first : r6(start[i] - start[i - 1])); }
      prof.ticks = { d, r, sdt };
    } else if (sched === 'redispatch' || sched === 'nore') {
      // ft2f item 1: a dispatch whenever the scene is not in flight at the frame's start; a normal dispatch is late
      // (reply in a later frame) as the live ticks were, in order (cyclic); a reply that lands in a later frame than
      // its dispatch is answered at once by a re-dispatch in that frame (redispatch), itself late with probability
      // --re-late (deterministic per trace and frame). nore: no re-dispatch (the engine before item 1).
      const start = bt.frames.map((f: any) => f.t - f.dt);
      const live = prof.ticks!;
      const L = live.d.map((x, k) => (x >= 0 ? Math.min(2, live.r[k] - x) : -1)).filter((x) => x >= 0);
      const pre = live.d.findIndex((x) => x >= 0);
      const d: number[] = live.d.slice(0, pre), r: number[] = live.r.slice(0, pre), sdt: (number | null)[] = live.sdt.slice(0, pre);
      const pRe = +(opt('re-late', '0')!);
      let seed = [...rel].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
      const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
      let li = 0, busy = r.length ? r[r.length - 1] : -1, lastD = -1;
      for (let i = Math.max(0, live.d[pre] ?? 0); i < prof.n; i++) {
        const u = rnd();
        if (i < busy) continue;
        const re = busy === i && busy > lastD && lastD >= 0;
        if (re && sched === 'nore') continue;
        const late = re ? (u < pRe ? 1 : 0) : (L.length ? L[li++ % L.length] : 0);
        sdt.push(lastD < 0 ? (prof.ticks!.sdt.find((x) => x != null) ?? prof.dt[i]) : r6(start[i] - start[lastD]));
        d.push(i); r.push(i + late); lastD = i; busy = i + late;
      }
      prof.ticks = { d, r, sdt };
    }
    const sp = header.extra?.start_pos ?? bt.frames[0].pos;
    const spawn = header.extra?.spawn ?? sp;
    const placed = header.extra?.start === 'placed';
    const sub = path.dirname(rel);
    const file = path.basename(rel);
    const w = worldFor(header.scenario);
    const start: V3 = placed ? { x: spawn[0], y: spawn[1], z: spawn[2] } : { x: sp[0], y: sp[1], z: sp[2] };
    const frames = runGeo(prof, w, start, header.extra?.settle ?? 1, placed, lw);
    const hdr = { ...header, client: 'bevy', client_version: `harness ${label} ${sched}`, extra: { ...header.extra, harness: { label, sched, bevy: bevyRoot, consts } } };
    const outDir = path.join(ROOT, 'ft2f/sim', label, suite, sub);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, file), [hdr, ...frames].map((l) => JSON.stringify(l)).join('\n') + '\n');
    n++;
  }
}
console.log(`${label} ${sched}: ${n} traces in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
