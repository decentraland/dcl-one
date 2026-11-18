// Approach-and-release runs on the 0.5 / 1 m ledges: where the centre is when W is released, where it stops,
// whether it stays on the top, sinks onto the corner, or falls; edge leave (first ungrounded frame) offset.
import { TR, YOFF, walk, load, r2, writeOut } from './lib.mjs';
const EDGE_X = 130;
let out = 'run                                   rel_t  off@rel  1st-ungr off  stop off  final off  final y-top  minY-top  outcome  t_floor  landHs\n';
for (const f of walk(`${TR}/ledge`).filter((f) => /release/.test(f))) {
  const t = load(f);
  const top = +t.id.match(/-h([\d.]+)-/)[1];
  const fr = t.frames;
  const rel = fr.find((x, i) => i > 0 && x.in.fwd === 0 && fr[i - 1].in.fwd !== 0);
  const ung = fr.find((x) => !x.grounded);
  const stopF = fr.find((x) => x.t > rel.t && x.hs < 0.01);
  const fl = fr[fr.length - 1];
  const minY = Math.min(...fr.map((x) => x.pos[1]));
  const floorF = fr.find((x) => x.pos[1] < YOFF + 0.02);
  const outcome = floorF ? 'falls' : fl.pos[1] < top + YOFF - 0.02 ? 'corner' : 'top';
  const landF = floorF ? fr.find((x, i) => i > 0 && x.grounded && !fr[i - 1].grounded && x.pos[1] < YOFF + 0.02) : null;
  const prevLand = landF ? fr[landF.i - 1] : null;
  out += `${(t.id.replace('ledge-', '') + ' r' + t.rep).padEnd(37)} ${r2(rel.t).padStart(5)} ${r2(EDGE_X - rel.pos[0], 3).padStart(8)} ${r2(ung ? EDGE_X - ung.pos[0] : null, 3).padStart(12)} ${r2(stopF ? EDGE_X - stopF.pos[0] : null, 3).padStart(9)} ${r2(EDGE_X - fl.pos[0], 3).padStart(10)} ${r2(fl.pos[1] - top - YOFF, 3).padStart(12)} ${r2(minY - top - YOFF, 3).padStart(9)}  ${outcome.padEnd(7)} ${r2(floorF?.t).padStart(7)} ${r2(prevLand?.hs).padStart(7)}\n`;
}
writeOut('release.txt', out);
console.log(out);
