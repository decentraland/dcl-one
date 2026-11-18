// Slopes, Unity vs Bevy: node cmp/slopes.mjs -> out/cmp/slopes.txt
// Geometry (slopes.mjs): ramp y = 3 - (148 - x) tan a for foot <= x <= 148, foot = 148 - 3 / tan a; plateau y 3.
// Client-agnostic: feet y = pos.y - first-frame offset of the client (Unity 0.08, Bevy 0); contact with the ramp by
// height: the capsule (r 0.3) touching a slope stands r (1 / cos a - 1) above the surface under its centre.
import { both, r, join, save } from './common.mjs';
const rad = (d) => (d * Math.PI) / 180;
const foot = (a) => 148 - 3 / Math.tan(rad(a));
const surf = (a, x) => (x < foot(a) ? 0 : x <= 148 ? 3 - (148 - x) * Math.tan(rad(a)) : 3);
const med = (A) => { const s = A.filter((x) => x != null && !Number.isNaN(x)).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : null; };
const gaitSpeed = { walk: 1.5, jog: 8, run: 10 };
const gaitOf = (id) => (/walk/.test(id) ? 'walk' : /jog/.test(id) ? 'jog' : /run/.test(id) ? 'run' : null);
const held = (f) => f.in.fwd !== 0 || f.in.right !== 0;
function run(t) {
  const a = +t.id.match(/slope-a(\d+)/)[1];
  const fr = t.frames;
  const yoff = t.header.client === 'bevy' ? 0 : 0.08;
  const Y = (f) => f.pos[1] - yoff;
  const xf = foot(a);
  const cont = 0.3 * (1 / Math.cos(rad(a)) - 1) + 0.05;
  const hAbove = (f) => Y(f) - surf(a, f.pos[0]);
  const onRampX = (f) => f.pos[0] > xf + 0.3 && f.pos[0] < 147.7;
  const o = { a };
  if (/-up-/.test(t.id)) {
    const v0 = gaitSpeed[gaitOf(t.id)];
    const maxY = Math.max(...fr.map(Y));
    o.status = maxY > 2.95 ? 'P' : maxY > 0.2 ? 'R' : 'B';
    const rf = fr.filter((f) => held(f) && onRampX(f) && hAbove(f) < cont);
    o.hs = med(rf.map((f) => f.hs));
    o.fac = o.hs != null ? o.hs / v0 : null;
    o.vy = med(rf.map((f) => f.vy));
    o.stopGap = o.status === 'B' ? xf - Math.max(...fr.map((f) => f.pos[0])) : null; // centre to the foot
    o.maxY = maxY;
  } else if (/stand4/.test(t.id)) {
    const f0 = fr[0], fl = fr.at(-1);
    o.disp = Math.hypot(fl.pos[0] - f0.pos[0], Y(fl) - Y(f0));
    o.slides = o.disp > 0.05;
    o.y0 = Y(f0); o.x0 = f0.pos[0];
    const k = fr.findIndex((f) => Y(f) < 0.01);
    o.tFoot = k >= 0 ? fr[k].t : null;
    // along-slope speed from pos while on the ramp, fit v(t) over the sliding part (slope = acceleration)
    const sl = fr.slice(1, k >= 0 ? k : fr.length).filter((f) => Y(f) > 0.05);
    const v = sl.map((f) => [f.t, Math.hypot(f.hs, f.vy)]);
    if (v.length >= 4) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0; for (const [x, y] of v) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
      const n = v.length; o.acc = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    }
    o.vMean = sl.length ? sl.reduce((s, f) => s + Math.hypot(f.hs, f.vy), 0) / sl.length : null;
    o.vFoot = k > 0 ? Math.hypot(fr[k - 1].hs, fr[k - 1].vy) : null;
    o.afterDx = k >= 0 ? Math.abs(fl.pos[0] - fr[k].pos[0]) : null;
    o.gsin = 10 * Math.sin(rad(a));
  } else if (/-down-/.test(t.id) && !/S-walk/.test(t.id)) {
    const v0 = gaitSpeed[gaitOf(t.id)];
    const i0 = fr.findIndex((f) => f.pos[0] < 148);
    const i1 = fr.findIndex((f, i) => i > i0 && Y(f) < 0.01);
    const seg = i0 >= 0 ? fr.slice(i0, i1 < 0 ? fr.length : i1) : [];
    o.contactFrac = seg.length ? seg.filter((f) => hAbove(f) < cont).length / seg.length : null;
    o.maxAbove = seg.length ? Math.max(...seg.map(hAbove)) : null;
    o.landPastFoot = i1 >= 0 ? xf - fr[i1].pos[0] : null;
    o.crestToTrack = i1 >= 0 && i0 >= 0 ? fr[i1].t - fr[i0].t : null;
    const rf = seg.filter((f) => onRampX(f) && hAbove(f) < cont && held(f));
    o.hs = med(rf.map((f) => f.hs));
    o.fac = o.hs != null ? o.hs / v0 : null;
    const air = seg.filter((f) => hAbove(f) >= cont);
    o.hsAir = air.length > 3 ? med(air.map((f) => f.hs)) : null;
  } else if (/S-walk-down/.test(t.id)) {
    const rf = fr.filter((f) => held(f) && onRampX(f) && hAbove(f) < cont);
    o.hs = med(rf.map((f) => f.hs)); o.fac = o.hs != null ? o.hs / 1.5 : null;
    const rel = fr.findIndex((f, i) => i > 0 && !held(f) && held(fr[i - 1]));
    o.dxIdle = rel > 0 ? Math.abs(fr.at(-1).pos[0] - fr[rel].pos[0]) : null;
    o.air = fr.filter((f) => hAbove(f) > cont + 0.05).length;
  } else if (/across/.test(t.id)) {
    o.hs = med(fr.filter(held).slice(5).map((f) => f.hs));
    o.dxDown = Math.abs(fr.at(-1).pos[0] - fr[0].pos[0]);
    o.dyDown = Y(fr[0]) - Y(fr.at(-1));
  } else if (/jump/.test(t.id)) {
    const g0 = Y(fr[0]);
    o.apex = Math.max(...fr.map(Y)) - g0;
    const up = fr.findIndex((f) => Y(f) > g0 + 0.02);
    const dn = up >= 0 ? fr.findIndex((f, i) => i > up && Y(f) <= g0 + 0.02) : -1;
    o.airT = up >= 0 && dn >= 0 ? fr[dn].t - fr[up - 1].t : null;
    o.dx = Math.abs(fr.at(-1).pos[0] - fr[0].pos[0]);
  }
  return o;
}
const rows = both('slopes').map(({ id, U, B }) => ({ id, U: U.map(run), B: B.map(run), nB: B.length }));
const ang = (id) => +id.match(/slope-a(\d+)/)[1];
let out = 'Slopes: Unity (U) vs Bevy (B), r1/r2. Contact with the ramp by height (capsule r 0.3 on a slope a: r (1/cos a - 1) + 0.05).\n';
const sect = (title, re, cols) => {
  out += `\n== ${title}\nscenario                       c  ${cols.map(([h]) => h.padEnd(14)).join(' ')}\n`;
  for (const R of rows.filter((x) => re.test(x.id)).sort((p, q) => ang(p.id) - ang(q.id) || p.id.localeCompare(q.id))) {
    for (const c of ['U', 'B']) {
      const A = R[c];
      if (!A.length) { out += `${(c === 'U' ? R.id : '').padEnd(31)}${c}  (no run)\n`; continue; }
      out += `${(c === 'U' ? R.id : '').padEnd(31)}${c}  ${cols.map(([, f]) => f(A).padEnd(14)).join(' ')}\n`;
    }
  }
};
const col = (k, d = 2) => (A) => join(A.map((x) => x[k]), d);
sect('UP (W from the track; P plateau, R on the ramp at release, B blocked at the foot)', /-up-/, [['status', (A) => A.map((x) => x.status).join('/')], ['hs ramp', col('hs')], ['factor', col('fac', 3)], ['vy ramp', col('vy')], ['stop gap m', col('stopGap', 3)], ['max y', col('maxY')]]);
sect('STAND 4 s on the ramp middle (Bevy: placed start)', /stand4/, [['slides', (A) => A.map((x) => (x.slides ? 'Y' : 'N')).join('/')], ['disp m', col('disp')], ['t to foot', col('tFoot')], ['acc fit', col('acc', 1)], ['g sin a', col('gsin', 1)], ['v mean', col('vMean')], ['v @foot', col('vFoot')], ['dx after foot', col('afterDx')]]);
sect('DOWN from the plateau (W)', /-down-(walk|jog|run)/, [['contact frac', col('contactFrac')], ['max above', col('maxAbove')], ['hs ramp', col('hs')], ['factor', col('fac', 3)], ['hs air', col('hsAir')], ['land past foot', col('landPastFoot')], ['crest->track s', col('crestToTrack')]]);
sect('S walk down the ramp', /S-walk-down/, [['hs ramp', col('hs')], ['factor', col('fac', 3)], ['dx idle', col('dxIdle', 3)], ['air frames', col('air', 0)]]);
sect('ACROSS (D 0.4 s, idle 2 s)', /across/, [['hs', col('hs')], ['dx downslope', col('dxDown', 3)], ['dy', col('dyDown', 3)]]);
sect('JUMP tap on the ramp', /jump-tap/, [['apex', col('apex')], ['air s', col('airT', 3)], ['dx', col('dx', 3)]]);
save('slopes.txt', out);
