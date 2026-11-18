// Walk-off per gait and height (ledge/h*/ *-walkoff and hard-landing/*walkoff-hold): leave, air speed, fall, landing.
import { TR, walk, load, r2, writeOut, ms } from './lib.mjs';
import { events } from './events.mjs';
const EDGE_X = 130;
const g = new Map();
for (const f of [...walk(`${TR}/ledge`), ...walk(`${TR}/hard-landing`)].filter((f) => /walkoff(-hold)?__/.test(f) && !/dj-ledge/.test(f))) {
  const t = load(f);
  const m = t.id.match(/-h([\d.]+)-(walk|jog|run)-/);
  const h = +m[1], gait = m[2];
  const ev = events(t);
  const lv = ev.find((e) => e.e === 'leave');
  const ld = ev.find((e) => e.e === 'land' && e.y < 0.2);
  const fr = t.frames;
  const air = fr.slice(lv.i + 3, ld.i - 1).map((x) => x.hs);
  const hsAir = air.reduce((a, b) => a + b, 0) / air.length;
  const after = fr[ld.i + 2];
  const k = `${String(h).padStart(4)} ${gait}`;
  if (!g.has(k)) g.set(k, { h, gait, rows: [] });
  g.get(k).rows.push({ src: /hard-landing/.test(f) ? 'HL' : 'L', leaveT: lv.t, leaveOff: EDGE_X - lv.x, edgeHs: lv.hs, hsAir, airMin: Math.min(...air), airMax: Math.max(...air), airT: ld.t - lv.t, landT: ld.t, vgy: ld.vgyLast, landHs: ld.hsLand, afterHs: after?.mv, moveTicks: ld.ticksToMove, stunT: ld.stopT });
}
let out = `Walk-offs (W held through the landing). n = runs (ledge + hard-landing suites); mean±half-spread.\nfree fall = sqrt(2h/10)\n`;
out += 'h m   gait  n  leave t s     leave off m   edge hs   air hs (min..max)       airtime s    free fall  vgy land m/s   land hs   hs 2 fr after  ticks to move\n';
for (const [k, v] of [...g.entries()].sort((a, b) => a[1].h - b[1].h || a[1].gait.localeCompare(b[1].gait))) {
  const R = v.rows;
  const col = (n, d = 2) => ms(R.map((x) => x[n]), d);
  out += `${k.padEnd(10)} ${String(R.length).padStart(2)}  ${col('leaveT').padEnd(12)} ${col('leaveOff', 3).padEnd(13)} ${col('edgeHs').padEnd(9)} ${(col('hsAir') + ` (${r2(Math.min(...R.map((x) => x.airMin)))}..${r2(Math.max(...R.map((x) => x.airMax)))})`).padEnd(23)} ${col('airT', 3).padEnd(12)} ${r2(Math.sqrt((2 * v.h) / 10), 3).padEnd(10)} ${col('vgy').padEnd(13)} ${col('landHs').padEnd(9)} ${col('afterHs').padEnd(14)} ${R.map((x) => x.moveTicks).join('/')}\n`;
}
writeOut('walkoff.txt', out);
console.log(out);
