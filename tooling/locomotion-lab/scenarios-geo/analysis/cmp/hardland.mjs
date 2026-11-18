// Hard landing / stun, Unity vs Bevy: node cmp/hardland.mjs -> out/cmp/hardland.txt
// Per run: main landing (first airborne->grounded at y < 0.3), drop from the highest point since the last grounded frame,
// vy at touchdown (pos), zero span = frames with horizontal vel < 0.01 after the touchdown (start delay, length),
// motion = first frame after it with vel > 0.01 (from touchdown), speed then and 0.1 s later, time to 90 % gait speed,
// jump after landing: press -> launch, apex above ground.
import { both, r, join, save } from './common.mjs';
const gaitSpeed = (id) => (/-run-/.test(id) ? 10 : /-walk-/.test(id) ? 1.5 : 8);
function run(t) {
  const fr = t.frames;
  let lastG = 0, land = -1;
  for (let i = 1; i < fr.length; i++) {
    if (fr[i].grounded) { if (!fr[i - 1].grounded && fr[i].pos[1] < 0.3) { land = i; break; } lastG = i; }
  }
  if (land < 0) return null;
  const top = Math.max(...fr.slice(lastG, land).map((f) => f.pos[1]));
  const L = fr[land];
  const drop = top - L.pos[1];
  const vyLand = fr[land - 1].vy;
  // zero span
  let z0 = -1;
  for (let i = land; i < fr.length && fr[i].t - L.t < 0.35; i++) if (fr[i].mv < 0.01) { z0 = i; break; }
  let z1 = -1;
  if (z0 >= 0) for (let i = z0; i < fr.length; i++) if (fr[i].mv > 0.01) { z1 = i; break; }
  const zeroLen = z0 >= 0 ? (z1 >= 0 ? fr[z1].t : fr[fr.length - 1].t) - fr[z0].t : 0;
  const stun = zeroLen > 0.3 && fr.slice(z0, z1 < 0 ? fr.length : z1).some((f) => f.in.fwd);
  // motion start after landing (first vel > 0.01 after the zero span, or at once)
  const m = stun ? z1 : -1;
  const target = gaitSpeed(t.id);
  let t90 = null;
  if (m >= 0) { const k = fr.findIndex((f, i) => i >= m && f.mv >= 0.9 * target); if (k >= 0) t90 = fr[k].t - fr[m].t; }
  const sp01 = m >= 0 ? fr.find((f) => f.t >= fr[m].t + 0.1)?.mv : null;
  // jump after the landing
  const press = fr.findIndex((f, i) => i > land && f.in.jump && !fr[i - 1].in.jump);
  let launch = null, apex = null, hsJumpLand = null;
  if (press >= 0) {
    const k = fr.findIndex((f, i) => i >= press && f.pos[1] > L.pos[1] + 0.02);
    if (k >= 0) {
      launch = fr[k - 1].t - fr[press].t;
      const e = fr.findIndex((f, i) => i > k && f.grounded);
      const seg = fr.slice(k, e < 0 ? fr.length : e);
      apex = Math.max(...seg.map((f) => f.pos[1])) - L.pos[1];
      hsJumpLand = e > 0 ? fr[e - 1].hs : null;
    }
  }
  return { drop, vyLand, stun, zStart: z0 >= 0 ? fr[z0].t - L.t : null, zeroLen, moveAt: m >= 0 ? fr[m].t - L.t : null, sp0: m >= 0 ? fr[m].mv : null, sp01, t90, launch, apex, hsJumpLand };
}
let out = 'Hard landing / stun: Unity (U) vs Bevy (B), r1/r2. drop m = top since last ground - touchdown y; zero = horizontal vel 0 after touchdown\n';
out += '(start s after touchdown, length s); move@ = first motion after the zero span, s from touchdown; sp0 / sp+0.1 = speed then and 0.1 s later; t90 = s to 90 % gait speed.\n\n';
out += 'scenario                          c  drop m       vy land       stun     zero start   zero len     move@        sp0          sp+0.1        t90          jump press->launch  apex\n';
const rows = [];
for (const { id, U, B } of both('hard-landing')) {
  for (const [c, T] of [['U', U], ['B', B]]) {
    const R = T.map(run).filter(Boolean);
    rows.push({ id, c, R });
    out += `${(c === 'U' ? id : '').padEnd(34)}${c}  ${join(R.map((x) => x.drop)).padEnd(12)} ${join(R.map((x) => x.vyLand), 1).padEnd(13)} ${join(R.map((x) => (x.stun ? 'yes' : 'no'))).padEnd(8)} ${join(R.map((x) => x.zStart)).padEnd(12)} ${join(R.map((x) => x.zeroLen)).padEnd(12)} ${join(R.map((x) => x.moveAt)).padEnd(12)} ${join(R.map((x) => x.sp0)).padEnd(12)} ${join(R.map((x) => x.sp01)).padEnd(13)} ${join(R.map((x) => x.t90)).padEnd(12)} ${join(R.map((x) => x.launch)).padEnd(19)} ${join(R.map((x) => x.apex))}\n`;
  }
}
save('hardland.txt', out);
