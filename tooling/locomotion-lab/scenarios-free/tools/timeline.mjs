// node timeline.mjs <run> [step=0.5] [t0] [t1]: one line per step (zone, pos, speed, gait/glide, jumps, stun, camera, key world yaw)
import { RUNS, load, zone, hspeed, worldInYaw, yawOf } from './lib.mjs';
const [run, step = 0.5, t0 = 0, t1 = 1e9] = process.argv.slice(2);
const { frames } = load(RUNS[run] ?? run);
let next = +t0;
for (let k = 1; k < frames.length; k++) {
  const f = frames[k], p = frames[k - 1];
  if (f.t < next || f.t > +t1) continue;
  next = f.t + +step;
  const L = f.extra.locomotion ?? {};
  const v = [(f.pos[0] - p.pos[0]) / f.dt, 0, (f.pos[2] - p.pos[2]) / f.dt];
  const wy = worldInYaw(f);
  console.log([f.t.toFixed(2).padStart(7), zone(f.pos).padEnd(9), f.pos.map((x) => x.toFixed(2).padStart(7)).join(' '),
    `v ${hspeed(v).toFixed(1).padStart(4)}@${hspeed(v) > 0.3 ? yawOf(v[0], v[2]).toFixed(0).padStart(4) : '   -'}`, `vy ${((f.pos[1] - p.pos[1]) / f.dt).toFixed(1).padStart(5)}`,
    `${(L.gait ?? '?').padEnd(5)} ${(L.glide ?? '?').padEnd(7)} g${f.grounded ? 1 : 0} jc${L.jump_count ?? '?'}${L.stunned ? ' STUN' : ''}${L.sliding ? ' SLIDE' : ''}`,
    `cam ${f.extra.cam.yaw.toFixed(0).padStart(4)}`, `keys ${f.in.fwd.toFixed(1)},${f.in.right.toFixed(1)}${f.in.sprint ? 'S' : ''}${f.in.walk ? 'w' : ''}${f.in.jump ? 'J' : ''} @${wy == null ? '   -' : wy.toFixed(0).padStart(4)}`].join(' | '));
}
