// Steep-slope slide (Kata 5974): per physics tick growth of |vel_gravity_y| split by the grounded flag, and the
// along-slope step per tick vs |vgy|*dt (stutter). Inputs: stand4 on 47..80 and down-walk/jog/run on 47..80 (ramp part).
// node slide-ticks.mjs -> out/slide-ticks.txt
import { TR, walk, load, r2, writeOut } from './lib.mjs';

const rad = (d) => (d * Math.PI) / 180;
const foot = (a) => 148 - 3 / Math.tan(rad(a));
let out = 'id rep | ticks | d|vgy|/tick grounded (n) | airborne (n) | g sin a dt | g dt | step/(|vgy| dt) median, share < 0.5 | v along @foot (|vgy|) | mean along speed m/s\n';
for (const f of walk(`${TR}/slopes`)) {
  if (!/a(47|50|60|70|80)-(mid|top)/.test(f)) continue;
  const tr = load(f);
  const a = +tr.id.match(/slope-a(\d+)/)[1];
  // one sample per physics tick: the last frame of each tick
  const ticks = [];
  for (const fi of tr.frames) {
    const k = fi.extra.physics_tick;
    if (ticks.length && ticks.at(-1).extra.physics_tick === k) ticks[ticks.length - 1] = fi; else ticks.push(fi);
  }
  // ramp contact phase: from the first tick with |vgy| > 0.3 whose position is within 0.6 m above the ramp, to the foot
  const surf = (x) => 3 - (148 - x) * Math.tan(rad(a));
  const onSlide = (fi) => fi.pos[0] < 148 && fi.pos[0] > foot(a) - 0.5 && fi.pos[1] > 0.085 && fi.pos[1] - surf(fi.pos[0]) < 0.6 && fi.extra.vel_gravity_y < -0.3;
  const i0 = ticks.findIndex(onSlide);
  if (i0 < 0) continue;
  let i1 = ticks.findIndex((fi, k) => k > i0 && fi.pos[1] <= 0.085);
  if (i1 < 0) i1 = ticks.length - 1;
  const dg = [], da = [], ratio = [];
  for (let k = i0 + 1; k <= i1; k++) {
    const p = ticks[k - 1], c = ticks[k];
    const dt = (c.extra.physics_tick - p.extra.physics_tick) * 0.02;
    if (dt <= 0) continue;
    const d = (-c.extra.vel_gravity_y) - (-p.extra.vel_gravity_y);
    if (c.pos[1] > 0.085) (c.grounded ? dg : da).push(d / (dt / 0.02));
    const step = Math.hypot(c.pos[0] - p.pos[0], c.pos[1] - p.pos[1]);
    if (c.pos[1] > 0.085) ratio.push(step / (-p.extra.vel_gravity_y * dt));
  }
  const mean = (x) => (x.length ? x.reduce((s, v) => s + v, 0) / x.length : null);
  const med = (x) => { const s = [...x].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : null; };
  const t0 = ticks[i0], t1 = ticks[i1];
  const along = Math.hypot(t1.pos[0] - t0.pos[0], t1.pos[1] - t0.pos[1]) / (t1.t - t0.t);
  out += `${tr.id.replace('slope-', '')} r${tr.rep} | ${i1 - i0} | ${r2(mean(dg), 3)} (${dg.length}) | ${r2(mean(da), 3)} (${da.length}) | ${r2(10 * Math.sin(rad(a)) * 0.02, 3)} | 0.200 | ${r2(med(ratio), 2)}, ${r2(ratio.filter((x) => x < 0.5).length / ratio.length, 2)} | ${r2(-ticks[i1 - 1].extra.vel_gravity_y, 2)} | ${r2(along, 2)}\n`;
}
writeOut('slide-ticks.txt', out);
console.log(out);
