// Wall vs ctl twin: y(t) difference over the airborne part, aligned on the take-off frame; in-air MoveVelocity at the wall.
import { TR, walk, load, r2, writeOut } from './lib.mjs';
let out = 'pair (r1..r2 x r1..r2)            max|dy| m over air (aligned on take-off)   in-air MoveVel at wall (wall) vs ctl\n';
const files = walk(`${TR}/wall`);
const ids = [...new Set(files.map((f) => load(f).id))].filter((i) => !i.startsWith('ctl-'));
const airOf = (t) => { const fr = t.frames; const k = fr.findIndex((q, i) => i > 0 && !q.grounded && fr[i - 1].grounded); if (k < 0) return null; const e = fr.findIndex((q, i) => i > k && q.grounded); return fr.slice(k, e < 0 ? fr.length : e).map((q) => ({ dt: q.t - fr[k].t, y: q.pos[1], mv: q.mv, x: q.pos[0] })); };
for (const id of ids) {
  const W = files.filter((f) => f.includes(`/${id}__`)).map(load), C = files.filter((f) => f.includes(`/ctl-${id}__`)).map(load);
  let maxd = 0;
  for (const w of W) for (const c of C) { const a = airOf(w), b = airOf(c); if (!a || !b) continue; for (const p of a) { const q = b.reduce((m, s) => (Math.abs(s.dt - p.dt) < Math.abs(m.dt - p.dt) ? s : m)); if (Math.abs(q.dt - p.dt) < 0.009) maxd = Math.max(maxd, Math.abs(q.y - p.y)); } }
  const wa = W.map(airOf).filter(Boolean).flat().filter((p) => p.x > 149.55);
  const ca = C.map(airOf).filter(Boolean).flat();
  const avg = (A) => (A.length ? A.reduce((s, p) => s + p.mv, 0) / A.length : null);
  out += `${id.padEnd(34)} ${W.map(airOf)[0] ? r2(maxd, 3) : '-'}`.padEnd(80) + `${r2(avg(wa))} vs ${r2(avg(ca))}\n`;
}
writeOut('wallpair.txt', out); console.log(out);
