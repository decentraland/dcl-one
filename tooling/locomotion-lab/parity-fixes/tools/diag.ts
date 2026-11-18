// Diagonal key changes through the real movement scene (flat floor, 60 fps, a tick every frame, reply the next frame).
//   harness/node_modules/.bin/tsx parity-fixes/tools/diag.ts --var A=<src> --var B=<src>
// Per variant and case: applied horizontal speed right after the key change (min over 0.4 s, dip % of the gait speed),
// time to 90 % of the heading change; diagonal air jump: apex, air distance, launch speed.
import { trackWorld, Body, type V3 } from '../../scenarios-free/sim3d/geo3.ts';
import { GeoScene3 } from '../../scenarios-free/sim3d/scene3.ts';
import { bundleScene } from '../../harness/lib/scene.ts';

const a = process.argv.slice(2);
const vars: { name: string; dir: string }[] = [];
for (let i = 0; i < a.length; i++) if (a[i] === '--var') { const [n, d] = a[i + 1].split('='); vars.push({ name: n, dir: d }); }
(globalThis as any).__explorerConfigurations = { avatarMovementAssist: 'slopeLimit,snap,step' };
const codes = new Map<string, string>();
for (const v of vars) codes.set(v.name, (await bundleScene(v.dir)) + '\n;globalThis.__sceneExports = module.exports;');
const world = { prisms: trackWorld().prisms.filter((p) => p.name === 'floor') };
type K = { fwd: number; right: number; sprint?: boolean; walk?: boolean; jump?: boolean };
const DT = 1 / 60;
const optI = a.indexOf('--sched'); const SCHED = optI >= 0 ? a[optI + 1] : 'lag1';

function run(code: string, seq: [K, number][]) {
  const log = console.log; console.log = () => {};
  const inst = new GeoScene3(code, {});
  inst.world = world;
  const body = new Body(world, [32, 0, 32]);
  let applied: V3 = [0, 0, 0], pending: any = null, pv: any, pa: any;
  const out: { t: number; hs: number; hd: number; y: number; x: number; z: number; vy: number }[] = [];
  let t = 0;
  const frames: K[] = [];
  for (let i = 0; i < 60; i++) frames.push({ fwd: 0, right: 0 });
  for (const [k, d] of seq) for (let i = 0; i < Math.round(d / DT); i++) frames.push(k);
  frames.forEach((k, i) => {
    if (pending) { applied = [pending.velocity.x, pending.velocity.y, pending.velocity.z]; inst.playerYaw = -pending.orientation; pending = null; }
    const every = SCHED === 'web2' ? 2 : 1;
    if (i % every === 0) {
      const p = body.pos;
      inst.playerPos = { x: p[0], y: p[1], z: p[2] }; inst.rayPos = { x: p[0], y: p[1], z: p[2] };
      inst.cameraYaw = 0; inst.input = { fwd: k.fwd, right: k.right, walk: !!k.walk, sprint: !!k.sprint, jump: !!k.jump };
      inst.info = { stepTime: DT, previousStepTime: DT * every, requestedVelocity: pv && { ...pv }, actualVelocity: pa && { ...pa } } as any;
      pending = inst.tick(DT * every);
      if (SCHED === 'inframe') { applied = [pending.velocity.x, pending.velocity.y, pending.velocity.z]; inst.playerYaw = -pending.orientation; pending = null; }
    }
    const act = body.move(applied, DT);
    if (applied.every((x) => x === 0)) { pv = undefined; pa = undefined; } else { pv = { x: applied[0], y: applied[1], z: applied[2] }; pa = { x: act[0], y: act[1], z: act[2] }; }
    if (i >= 60) { out.push({ t, hs: Math.hypot(applied[0], applied[2]), hd: Math.atan2(applied[0], applied[2]) * 180 / Math.PI, y: body.pos[1], x: body.pos[0], z: body.pos[2], vy: applied[1] }); t += DT; }
  });
  console.log = log;
  return out;
}

const W = { fwd: 1, right: 0 }, WD = { fwd: 1, right: 1 }, D = { fwd: 0, right: 1 }, WA = { fwd: 1, right: -1 };
const sp = (k: K, sprint: boolean): K => ({ ...k, sprint });
for (const sprint of [false, true]) {
  const gait = sprint ? 10 : 8;
  for (const [name, from, to] of [['W -> W+D', W, WD], ['W+D -> W', WD, W], ['W+D -> D', WD, D], ['W+D -> W+A', WD, WA]] as [string, K, K][]) {
    const line: string[] = [];
    for (const v of vars) {
      const o = run(codes.get(v.name)!, [[sp(from, sprint), 1.5], [sp(to, sprint), 0.8]]);
      const after = o.filter((f) => f.t >= 1.5 - 1e-9 && f.t < 1.9);
      const min = Math.min(...after.map((f) => f.hs));
      const h0 = o.find((f) => f.t >= 1.45)!.hd, h1 = o[o.length - 1].hd;
      const t90 = Math.abs(h1 - h0) > 1 ? (after.find((f) => Math.abs(f.hd - h0) >= 0.9 * Math.abs(h1 - h0))?.t ?? NaN) - 1.5 : 0;
      line.push(`${v.name}: min ${min.toFixed(2)} (${(100 * (1 - min / gait)).toFixed(1)}% dip), heading 90% +${t90.toFixed(2)} s`);
    }
    console.log(`${(sprint ? 'run ' : 'jog ') + name}`.padEnd(16), line.join(' | '));
  }
}
// air jump on a diagonal: jog/run with W+D, jump, second press at the apex region (0.45 s later)
for (const sprint of [false, true]) for (const keys of [W, WD]) {
  const line: string[] = [];
  for (const v of vars) {
    const k = sp(keys, sprint);
    const o = run(codes.get(v.name)!, [[k, 1.0], [{ ...k, jump: true }, 0.1], [k, 0.35], [{ ...k, jump: true }, 0.1], [k, 1.6]]);
    const t0 = 1.0, i2 = o.findIndex((f) => f.t >= 1.45 + 0.1);
    let apex = 0, land = o.length - 1;
    for (let i = 0; i < o.length; i++) { apex = Math.max(apex, o[i].y); if (i > i2 && o[i].y <= 1e-3 && o[i - 1].y > 1e-3) { land = i; break; } }
    const j0 = o.find((f) => f.t >= t0)!;
    const dist = Math.hypot(o[land].x - j0.x, o[land].z - j0.z);
    const launch = Math.max(...o.slice(i2 - 8, i2 + 8).map((f) => f.hs));
    line.push(`${v.name}: apex ${apex.toFixed(3)} air dist ${dist.toFixed(3)} launch ${launch.toFixed(2)} m/s`);
  }
  console.log(`dj ${sprint ? 'run' : 'jog'} ${keys.right ? 'W+D' : 'W'}`.padEnd(16), line.join(' | '));
}
