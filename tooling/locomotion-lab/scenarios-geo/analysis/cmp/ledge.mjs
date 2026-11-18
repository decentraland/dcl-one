// Ledge, Unity vs Bevy: node cmp/ledge.mjs -> out/cmp/ledge.txt
// Client-agnostic, by height (Bevy's grounded flag reads true while the capsule grazes a vertical face):
// feet y = pos.y - client offset (Unity 0.08, Bevy 0). Edge at x 130, ledge top = drop, lower floor 0.
// 1. placements edge-d<drop>-o<off>: S stays (dx < 5 mm), H hangs on the corner (stays, sunk > 0.05), C creeps, F falls (time to floor).
// 2. walk/jog release near the edge (h0.5, h1): offset at release, stop offset, outcome top / corner / falls.
// 3. walk-offs (h*): leave = first frame 0.1 m below the top; offset past the edge then; air speed; airtime to the floor.
// 4. coyote / air jump after a walk-off (h2 coyote-p*, dj-near): outcome from the motion after the press:
//    ground = launch (vy > 1) within 0.12 s of the press, air = height held ~0.2 s then launch, none.
import { both, r, join, save } from './common.mjs';
const EDGE = 130;
const yoffOf = (t) => (t.header.client === 'bevy' ? 0 : 0.08);
function placement(t, drop, ref) {
  // ref: the client's resting y on the top (end of the o0.00 run); Unity places at top - 0.08 (recorder artefact)
  const fr = t.frames, yo = yoffOf(t), Y = (f) => f.pos[1] - yo;
  const f0 = fr[0], fl = fr.at(-1);
  const floor = fr.find((f) => Y(f) < 0.02);
  const dx = Math.abs(fl.pos[0] - f0.pos[0]);
  const sink = (ref ?? drop) - Math.min(...fr.map(Y));
  const out = floor ? `F${r(floor.t)}` : dx < 0.005 ? (sink > 0.02 ? `S-${r(sink)}` : 'S') : `C${r(dx, 3)}`;
  return { out, off0: EDGE - f0.pos[0], sink };
}
function release(t, top) {
  const fr = t.frames, yo = yoffOf(t), Y = (f) => f.pos[1] - yo;
  const rel = fr.find((x, i) => i > 0 && x.in.fwd === 0 && fr[i - 1].in.fwd !== 0);
  const fl = fr.at(-1);
  const floor = fr.find((x) => Y(x) < 0.02);
  const outcome = floor ? 'falls' : Y(fl) < top - 0.02 ? 'corner' : 'top';
  return { relOff: rel ? EDGE - rel.pos[0] : null, stopOff: EDGE - fl.pos[0], outcome, sink: top - Y(fl), tFloor: floor?.t ?? null };
}
function walkoff(t, top) {
  const fr = t.frames, yo = yoffOf(t), Y = (f) => f.pos[1] - yo;
  const k = fr.findIndex((f) => Y(f) < top - 0.1);
  const g = fr.findIndex((f, i) => i > k && Y(f) < 0.02);
  if (k < 0) return null;
  const air = fr.slice(k + 1, g < 0 ? fr.length : g - 1);
  return { leaveT: fr[k].t, leaveOff: EDGE - fr[k].pos[0], hsAir: air.length ? air.reduce((s, f) => s + f.hs, 0) / air.length : null, airT: g > 0 ? fr[g].t - fr[k].t : null, landX: g > 0 ? EDGE - fr[g].pos[0] : null };
}
function presses(t, top) {
  const fr = t.frames, yo = yoffOf(t), Y = (f) => f.pos[1] - yo;
  const k = fr.findIndex((f) => Y(f) < top - 0.1); // clearly falling
  const lastTop = fr.findLastIndex((f, i) => (k < 0 || i <= k) && Y(f) > top - 0.01); // last frame at the top height
  const res = [];
  fr.forEach((f, i) => {
    if (!(i > 0 && f.in.jump && !fr[i - 1].in.jump)) return;
    const j = fr.findIndex((q, m) => m > i && q.vy > 1);
    const dt = j >= 0 ? fr[j].t - f.t : null;
    let outcome = 'none';
    if (dt != null && dt <= 0.12) outcome = Y(f) > top - 0.01 ? 'ground' : 'coyote';
    else if (dt != null && dt <= 0.4) outcome = 'air';
    const seg = j >= 0 ? fr.slice(j, fr.findIndex((q, m) => m > j && q.vy < 0) + 1 || fr.length) : [];
    res.push({ t: f.t, sinceTop: lastTop >= 0 ? f.t - fr[lastTop].t : null, yBelow: top - Y(f), outcome, dt, apex: seg.length ? Math.max(...seg.map(Y)) - top : null });
  });
  return res;
}
let out = 'Ledge: Unity (U) vs Bevy (B), r1/r2, by height. Bevy edge-* runs start placed (t = 0 on the first grounded frame after settle).\n';
// 1. placements
const P = both('ledge').filter((x) => /^edge-d/.test(x.id));
const drops = [0.3, 0.4, 0.5, 1];
const offs = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4];
out += '\n== 1. placements: S stays (S-<sink>: settled that far below the top; Unity places 0.08 low at 0.05..0.20, a recorder artefact; 0.30 = hangs on the corner), C<dx> creeps, F<t> falls (s to the floor); U | B\noffset  ' + drops.map((d) => `d${d}`.padEnd(34)).join('') + '\n';
const cell = {};
for (const { id, U, B } of P) {
  const m = id.match(/edge-d([\d.]+)-o([\d.]+)/); const d = +m[1], o = +m[2];
  const refOf = () => d;
  cell[`${d} ${o.toFixed(2)}`] = { U: U.map((t) => placement(t, d, refOf('U'))), B: B.map((t) => placement(t, d, refOf('B'))) };
}
for (const o of offs) {
  out += o.toFixed(2).padEnd(8);
  for (const d of drops) { const c = cell[`${d} ${o.toFixed(2)}`]; out += (c ? `${c.U.map((x) => x.out).join(' ')} | ${c.B.length ? c.B.map((x) => x.out).join(' ') : 'n/a'}` : '-').padEnd(34); }
  out += '\n';
}
out += 'Bevy start offset (centre past the edge at t = 0): ' + Object.entries(cell).filter(([, c]) => c.B.length).map(([k, c]) => `${k}:${c.B.map((x) => r(x.off0)).join('/')}`).join(' ') + '\n';
// 2. release
out += '\n== 2. release near the edge (W released; offset = centre past the edge, m)\nscenario                              c  off@rel        stop off       sink          outcome\n';
for (const { id, U, B } of both('ledge').filter((x) => /release/.test(x.id))) {
  const top = +id.match(/-h([\d.]+)-/)[1];
  for (const [c, T] of [['U', U], ['B', B]]) { const R = T.map((t) => release(t, top)); out += `${(c === 'U' ? id : '').padEnd(38)}${c}  ${join(R.map((x) => x.relOff), 3).padEnd(14)} ${join(R.map((x) => x.stopOff), 3).padEnd(14)} ${join(R.map((x) => x.sink), 3).padEnd(13)} ${R.map((x) => x.outcome).join('/')}\n`; }
}
// 3. walk-offs
out += '\n== 3. walk-offs (W held): leave = 0.1 m below the top\nscenario                              c  leave t        leave off      air hs         airtime        land past edge\n';
const W = [...both('ledge'), ...both('hard-landing')].filter((x) => /walkoff(-hold)?$/.test(x.id) && !/dj-/.test(x.id));
for (const { id, U, B } of W.sort((a, b) => +a.id.match(/-h([\d.]+)-/)[1] - +b.id.match(/-h([\d.]+)-/)[1] || a.id.localeCompare(b.id))) {
  const top = +id.match(/-h([\d.]+)-/)[1];
  for (const [c, T] of [['U', U], ['B', B]]) { const R = T.map((t) => walkoff(t, top)).filter(Boolean); out += `${(c === 'U' ? id : '').padEnd(38)}${c}  ${join(R.map((x) => x.leaveT)).padEnd(14)} ${join(R.map((x) => x.leaveOff), 3).padEnd(14)} ${join(R.map((x) => x.hsAir)).padEnd(14)} ${join(R.map((x) => x.airT), 3).padEnd(14)} ${join(R.map((x) => x.landX))}\n`; }
}
// 4. coyote
out += '\n== 4. jump presses after a walk-off: since top = s from the last frame at the top height; y below = m below the top at the press;\n   outcome ground / coyote (launch <= 0.12 s, from the top / below it) / air (held, then launch) / none; apex m above the top\n';
out += 'scenario                              c  since top         y below           outcome              launch after s    apex\n';
for (const { id, U, B } of both('ledge').filter((x) => /coyote|dj-ledge-press|airjump/.test(x.id))) {
  const top = /dj-/.test(id) ? 4.7 : +id.match(/-h([\d.]+)-/)[1];
  for (const [c, T] of [['U', U], ['B', B]]) {
    const R = T.map((t) => presses(t, top)[0]).filter(Boolean);
    out += `${(c === 'U' ? id : '').padEnd(38)}${c}  ${join(R.map((x) => x.sinceTop), 3).padEnd(17)} ${join(R.map((x) => x.yBelow)).padEnd(17)} ${R.map((x) => x.outcome).join('/').padEnd(20)} ${join(R.map((x) => x.dt)).padEnd(17)} ${join(R.map((x) => x.apex))}\n`;
  }
}
save('ledge.txt', out);
