// Edge-slip placements (ledge/edge-d<drop>-o<offset>) and the walk/jog release-at-edge runs (ledge/h0.5, h1).
// Per run: start centre offset past the edge (x 130 - x0), start y vs the top, final offset and y, outcome,
// first-frame sink, time until the centre leaves the top band, slide speed (pos-derived), time to reach the ground.
import { TR, YOFF, walk, load, r2, writeOut, ms } from './lib.mjs';

const EDGE_X = 130;
const rows = [];
const classify = (t, top) => {
  const fr = t.frames;
  const f0 = fr[0], fl = fr[fr.length - 1];
  const ground = YOFF;
  const fellT = fr.find((f) => f.pos[1] < ground + 0.02)?.t ?? null; // reached the lower floor
  const leftTopT = fr.find((f) => f.pos[1] < top + YOFF - 0.12)?.t ?? null; // centre more than 0.12 m below top (beyond a corner sink)
  const dx = Math.abs(fl.pos[0] - f0.pos[0]);
  let outcome;
  if (fellT != null) outcome = 'falls';
  else if (dx < 0.005) outcome = 'stays';
  else outcome = 'creeps';
  const maxHs = Math.max(...fr.slice(1).map((f) => f.hs));
  const air = fr.filter((f) => !f.grounded).length;
  // slide phase: from first frame moving (>0.05 m/s) to leaving the top band
  const mv0 = fr.find((f, i) => i > 0 && f.hs > 0.05)?.t ?? null;
  return { f0, fl, fellT, leftTopT, outcome, maxHs, air, dx, mv0, gr0: f0.grounded };
};

let out = '== placements: drop x offset (centre past the edge), settle 0, no input 4 s\n';
out += 'run                       x0 off   y0-top  sink(y1)  final off  final y-top  outcome  t_move  t_leaveTop  t_floor  maxHs(pos)  airborneFrames grounded@0\n';
const byKey = new Map();
for (const f of walk(`${TR}/ledge`).filter((f) => /edge-d/.test(f))) {
  const t = load(f);
  const m = t.id.match(/edge-d([\d.]+)-o([\d.]+)/);
  const drop = +m[1], off = +m[2];
  const top = drop; // ledge top = drop (floor at 0)
  const c = classify(t, top);
  const sink = (top + YOFF) - Math.min(...t.frames.slice(0, 5).map((f) => f.pos[1]));
  const k = `d${drop} o${off.toFixed(2)}`;
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push({ ...c, rep: t.rep, sink, off });
  out += `${(t.id + ' r' + t.rep).padEnd(26)}${r2(EDGE_X - c.f0.pos[0], 3).padStart(6)} ${r2(c.f0.pos[1] - top - YOFF, 3).padStart(8)} ${r2(sink, 3).padStart(8)} ${r2(EDGE_X - c.fl.pos[0], 3).padStart(10)} ${r2(c.fl.pos[1] - top - YOFF, 3).padStart(11)}  ${c.outcome.padEnd(7)} ${r2(c.mv0).padStart(6)} ${r2(c.leftTopT).padStart(10)} ${r2(c.fellT).padStart(8)} ${r2(c.maxHs).padStart(10)} ${String(c.air).padStart(8)} ${c.gr0}\n`;
}
// matrix
out += '\n== matrix (outcome r1/r2; falls: t to floor)\n';
const drops = [0.3, 0.4, 0.5, 1];
const offs = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4];
out += 'offset '.padEnd(8) + drops.map((d) => `d${d}`.padEnd(26)).join('') + '\n';
for (const o of offs) {
  out += o.toFixed(2).padEnd(8);
  for (const d of drops) {
    const v = byKey.get(`d${d} o${o.toFixed(2)}`) ?? [];
    v.sort((a, b) => a.rep - b.rep);
    out += v.map((x) => (x.outcome === 'falls' ? `F${r2(x.fellT)}` : x.outcome === 'stays' ? `S` : `C${r2(x.dx, 3)}`) + `(${r2(x.sink, 3)})`).join(' ').padEnd(26);
  }
  out += '\n';
}
writeOut('edge.txt', out);
console.log(out);
