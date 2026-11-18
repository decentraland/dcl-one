// Sanity check of vertical/jump behaviour, old vs candidate scene, flat ground, scene answers every
// frame at a fixed fps. Not validated against any client; only compares the two scenes.
//   pnpm dlx tsx harness/tuning/jumpcheck.ts <candidate src>     (from tooling/locomotion-lab)
import * as path from 'node:path';
import { bundleScene, SceneInstance } from '../lib/scene.ts';
import { ROOT } from '../lib/profile.ts';

const OLD = path.resolve(process.argv[3] ?? path.resolve(ROOT, 'harness/candidates/baseline'));
const cand = path.resolve(process.argv[2]);

type In = { fwd: number; right: number; walk: boolean; sprint: boolean; jump: boolean };
type Step = (t: number) => In;

function run(code: string, fps: number, T: number, input: Step, push?: (t: number) => any) {
  const inst = new SceneInstance(code, {});
  const dt = 1 / fps;
  const pos = { x: 0, y: 0, z: 0 };
  let v = { x: 0, y: 0, z: 0 };
  let last: any = undefined;
  inst.input = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };
  for (let k = 0; k < 60; k++) { inst.info = { stepTime: dt, previousStepTime: dt }; const r = inst.tick(dt); inst.playerYaw = -r.orientation; }
  let apex = 0, airStart = -1, airEnd = -1, xAtTakeoff = 0, xAtLand = 0, landSpeed = 0;
  let restAfterLand = -1;
  const n = Math.round(T * fps);
  for (let i = 0; i < n; i++) {
    const t = i * dt;
    inst.playerPos = { ...pos };
    inst.input = input(t);
    inst.info = { stepTime: dt, previousStepTime: dt, requestedVelocity: last && { ...last }, actualVelocity: last && { ...last }, externalVelocity: push?.(t) };
    const r = inst.tick(dt);
    inst.playerYaw = -r.orientation;
    v = r.velocity;
    pos.x += v.x * dt; pos.y = Math.max(0, pos.y + v.y * dt); pos.z += v.z * dt;
    last = Math.hypot(v.x, v.y, v.z) > 0 ? { ...v } : undefined;
    if (pos.y > 0.01 && airStart < 0) { airStart = t; xAtTakeoff = Math.hypot(pos.x, pos.z); }
    if (airStart >= 0 && airEnd < 0 && pos.y <= 0 && t > airStart + 0.05) { airEnd = t; xAtLand = Math.hypot(pos.x, pos.z); landSpeed = Math.hypot(v.x, v.z); }
    if (airEnd >= 0 && restAfterLand < 0 && Math.hypot(v.x, v.z) < 0.05) restAfterLand = t - airEnd;
    apex = Math.max(apex, pos.y);
  }
  return { side: pos.x, apex, air: airEnd - airStart, airDist: xAtLand - xAtTakeoff, landSpeed, restAfterLand, total: Math.hypot(pos.x, pos.z) };
}

const I = (o: Partial<In>): In => ({ fwd: 0, right: 0, walk: false, sprint: false, jump: false, ...o });
const scenarios: [string, Step][] = [
  ['stand, jump held 0.6 s', (t) => I({ jump: t < 0.6 })],
  ['stand, jump tap 0.1 s', (t) => I({ jump: t < 0.1 })],
  ['jog 1 s, jump held 0.6 s, keep W', (t) => I({ fwd: 1, jump: t > 1 && t < 1.6 })],
  ['sprint 1 s, jump held 0.6 s, keep W', (t) => I({ fwd: 1, sprint: true, jump: t > 1 && t < 1.6 })],
  ['jog 1 s, jump tap, release W at 1.05 s', (t) => I({ fwd: t < 1.05 ? 1 : 0, jump: t > 1 && t < 1.1 })],
  ['jog 1 s, jump tap, reverse S at 1.2 s', (t) => I({ fwd: t < 1.2 ? 1 : -1, jump: t > 1 && t < 1.1 })],
];

const fmt = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : 'n/a').padStart(7);
for (const fps of [30, 60, 144]) {
  for (const [name, inp] of scenarios) {
    const o = run(await bundleScene(OLD), fps, 4, inp);
    const c = run(await bundleScene(cand), fps, 4, inp);
    console.log(`${String(fps).padStart(3)} ${name.padEnd(42)} apex ${fmt(o.apex)}/${fmt(c.apex)}  air ${fmt(o.air)}/${fmt(c.air)}  airDist ${fmt(o.airDist)}/${fmt(c.airDist)}  landSpeed ${fmt(o.landSpeed)}/${fmt(c.landSpeed)}  restAfterLand ${fmt(o.restAfterLand)}/${fmt(c.restAfterLand)}`);
  }
}

console.log('\nimpulse 6 m/s sideways (+x) for one tick at t=1 s; final sideways offset (m), old/new');
for (const fps of [30, 60, 144]) {
  const push = (t: number) => (t >= 1 && t < 1 + 1 / fps - 1e-9 ? { x: 6, y: 0, z: 0 } : undefined);
  for (const [name, inp] of [['standing', (t: number) => I({})], ['jogging W', (t: number) => I({ fwd: 1 })], ['jogging W, released at 1.2 s', (t: number) => I({ fwd: t < 1.2 ? 1 : 0 })]] as [string, Step][]) {
    const o = run(await bundleScene(OLD), fps, 3, inp, push);
    const c = run(await bundleScene(cand), fps, 3, inp, push);
    console.log(`${String(fps).padStart(3)} ${name.padEnd(30)} ${fmt(o.side)}/${fmt(c.side)}`);
  }
}
