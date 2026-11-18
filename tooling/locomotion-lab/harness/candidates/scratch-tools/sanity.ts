// Quick behaviour checks outside the scored scenarios: diagonal, camera yaw, impulse, stop.
import { bundleScene, SceneInstance } from '../../lib/scene.ts';

const code = await bundleScene(process.argv[2]);
type In = { fwd: number; right: number; walk: boolean; sprint: boolean; jump: boolean };
const NONE: In = { fwd: 0, right: 0, walk: false, sprint: false, jump: false };

function run(label: string, camYaw: number, frames: number, dt: number, inputAt: (i: number) => In, extAt: (i: number) => any = () => undefined) {
  const s = new SceneInstance(code);
  s.cameraYaw = camYaw;
  let v = { x: 0, y: 0, z: 0 };
  const pos = { x: 0, y: 0, z: 0 };
  for (let k = 0; k < 60; k++) { s.input = NONE; s.info = { stepTime: dt, previousStepTime: dt }; const r = s.tick(dt); s.playerYaw = -r.orientation; }
  const out: string[] = [];
  for (let i = 0; i < frames; i++) {
    s.input = inputAt(i);
    s.playerPos = { ...pos };
    const vv = Math.hypot(v.x, v.y, v.z) > 0 ? { ...v } : undefined;
    s.info = { stepTime: dt, previousStepTime: dt, requestedVelocity: vv, actualVelocity: vv && { ...vv }, externalVelocity: extAt(i) };
    const r = s.tick(dt);
    s.playerYaw = -r.orientation;
    v = r.velocity;
    pos.x += v.x * dt; pos.y = Math.max(0, pos.y + v.y * dt); pos.z += v.z * dt;
    out.push(`${i}:(${v.x.toFixed(2)},${v.z.toFixed(2)})`);
  }
  console.log(`${label}: final v (${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)}) |v|=${Math.hypot(v.x, v.z).toFixed(3)} pos (${pos.x.toFixed(2)}, ${pos.z.toFixed(2)})`);
  return out;
}

run('diagonal W+D 1 s', 0, 60, 1 / 60, () => ({ fwd: 1, right: 1, walk: false, sprint: false, jump: false }));
run('W 1 s, camera yaw 90', 90, 60, 1 / 60, () => ({ fwd: 1, right: 0, walk: false, sprint: false, jump: false }));
run('W 1 s, then camera yaw 90 (new instance, check axis)', 90, 60, 1 / 60, (i) => ({ fwd: 1, right: 0, walk: false, sprint: false, jump: false }));
const imp = run('impulse +5 x at frame 5, idle', 0, 90, 1 / 60, () => NONE, (i) => (i === 5 ? { x: 5, y: 0, z: 0 } : undefined));
console.log('  impulse trace:', imp.filter((_, i) => i % 6 === 5).join(' '));
const ad = run('strafe A 0.5 s then D 0.5 s', 0, 60, 1 / 60, (i) => ({ fwd: 0, right: i < 30 ? -1 : 1, walk: false, sprint: false, jump: false }));
console.log('  strafe around flip:', ad.slice(28, 34).join(' '));
const sp = run('sprint 1 s then release sprint (W held)', 0, 90, 1 / 60, (i) => ({ fwd: 1, right: 0, walk: false, sprint: i < 60, jump: false }));
console.log('  sprint->jog:', sp.slice(58, 66).join(' '));
{
  // vertical impulse: max height reached
  const s = new SceneInstance(code);
  const dt = 1 / 60; let v = { x: 0, y: 0, z: 0 }; const pos = { x: 0, y: 0, z: 0 }; let maxY = 0, landed = -1;
  for (let k = 0; k < 60; k++) { s.input = NONE; s.info = { stepTime: dt, previousStepTime: dt }; s.tick(dt); }
  for (let i = 0; i < 180; i++) {
    s.input = NONE; s.playerPos = { ...pos };
    const vv = Math.hypot(v.x, v.y, v.z) > 0 ? { ...v } : undefined;
    s.info = { stepTime: dt, previousStepTime: dt, requestedVelocity: vv, actualVelocity: vv && { ...vv }, externalVelocity: i === 5 ? { x: 0, y: 8, z: 0 } : undefined };
    v = s.tick(dt).velocity;
    pos.y = Math.max(0, pos.y + v.y * dt);
    maxY = Math.max(maxY, pos.y);
    if (i > 6 && pos.y === 0 && landed < 0) landed = i;
  }
  console.log(`vertical impulse 8 m/s: max height ${maxY.toFixed(2)} m, back on ground at frame ${landed} (impulse at 5)`);
}
