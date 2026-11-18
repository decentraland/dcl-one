// Wall, Unity vs Bevy: node cmp/wall.mjs -> out/cmp/wall.txt
// Airborne by height (y > ground + 0.01), not the grounded flag: Bevy's recorder reports grounded = true while the
// capsule touches the wall in the air (engine ground_height probe hits the wall face). Ground y = first frame's y.
// Per run: apex above ground, air time (y-based), touchdown vy (pos), stop x at the wall, along-wall |dz/dt| from pos
// on the ground at the wall and in the air at the wall, mean horizontal vel (MoveVelocity in Unity) pressed against it.
import { both, r, join, save } from './common.mjs';
function run(t) {
  const fr = t.frames, g0 = fr[0].pos[1];
  const ctl = t.id.startsWith('ctl-');
  const base = t.id.replace(/^ctl-/, '');
  const spawnX = /wall2m/.test(base) ? 148 : /wall45/.test(base) ? 145 : 146;
  const dx = spawnX - fr[0].pos[0];
  const X = (q) => q.pos[0] + dx;
  const up = fr.findIndex((q) => q.pos[1] > g0 + 0.01);
  let down = -1;
  if (up >= 0) down = fr.findIndex((q, i) => i > up && q.pos[1] <= g0 + 0.01);
  const air = up >= 0 ? fr.slice(up, down < 0 ? fr.length : down) : [];
  const apex = air.length ? Math.max(...air.map((q) => q.pos[1])) - g0 : null;
  const airT = up >= 0 && down >= 0 ? fr[down].t - fr[up - 1].t : null;
  const vyLand = down > 0 ? fr[down].vy : null;
  const atWall = (q) => X(q) >= 149.55;
  const gW = fr.filter((q, i) => i > 0 && q.pos[1] <= g0 + 0.01 && atWall(q) && (q.in.fwd || q.in.right) && !(up >= 0 && i >= up && (down < 0 || i < down)));
  const aW = air.filter(atWall);
  const zs = (A) => (A.length > 2 ? A.slice(1).reduce((s, q) => s + Math.abs(q.vsz), 0) / (A.length - 1) : null);
  const mv = (A) => (A.length ? A.reduce((s, q) => s + q.mv, 0) / A.length : null);
  return { apex, airT, vyLand, stopX: Math.max(...fr.map(X)), gZ: zs(gW), aZ: zs(aW), gMv: mv(gW), aMv: mv(aW), airZ: zs(air), ctl };
}
let out = 'Wall: Unity (U) vs Bevy (B), r1/r2. airborne by height. apex m above ground; air s; vy land m/s (pos);\n';
out += 'stop x = max centre x (wall face 150); along-wall |dz/dt| from pos on the ground at the wall (gZ) and in the air at the wall (aZ, else whole air: airZ);\n';
out += 'vel at wall = mean horizontal vel pressed against the wall on the ground (Unity: MoveVelocity).\n\n';
out += 'scenario                      c  apex m       air s         vy land      stop x           gZ           aZ (airZ)        vel at wall\n';
for (const { id, U, B } of both('wall')) {
  for (const [c, T] of [['U', U], ['B', B]]) {
    const R = T.map(run);
    out += `${(c === 'U' ? id : '').padEnd(30)}${c}  ${join(R.map((x) => x.apex)).padEnd(12)} ${join(R.map((x) => x.airT), 3).padEnd(13)} ${join(R.map((x) => x.vyLand), 1).padEnd(12)} ${join(R.map((x) => x.stopX), 3).padEnd(16)} ${join(R.map((x) => x.gZ)).padEnd(12)} ${(join(R.map((x) => x.aZ)) + ' (' + join(R.map((x) => x.airZ)) + ')').padEnd(16)} ${join(R.map((x) => x.gMv))}\n`;
  }
}
save('wall.txt', out);
