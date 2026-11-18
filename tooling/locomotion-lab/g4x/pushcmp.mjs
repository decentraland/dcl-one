// node g4x/pushcmp.mjs <push json> <sceneA> <sceneB>: per scenario and fps, max |dy| (m), max |dvy| (m/s), frames differing
import fs from 'node:fs';
const [f, a, b] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(f, 'utf8'));
let worst = 0, n = 0, same = 0;
for (const [fps, scn] of Object.entries(j)) for (const [name, r] of Object.entries(scn)) {
  const A = r[a], B = r[b]; if (!A || !B || !A.y) continue;
  let dy = 0, dv = 0, nf = 0;
  for (let k = 0; k < A.y.length; k++) {
    const e = Math.abs(A.y[k] - B.y[k]), ev = Math.abs(A.vy[k] - B.vy[k]);
    dy = Math.max(dy, e); dv = Math.max(dv, ev); if (e > 0 || ev > 0) nf++;
  }
  n++; if (nf === 0) same++; worst = Math.max(worst, dy);
  const f3 = (x) => (x == null ? '-' : x.toFixed(3));
  console.log(`${fps} ${name.padEnd(20)} frames ${A.y.length} differ ${nf} max|dy| ${dy.toExponential(2)} max|dvy| ${dv.toExponential(2)} peak ${f3(A.peak)}/${f3(B.peak)} land ${f3(A.land)}/${f3(B.land)}`);
}
console.log(`${same}/${n} scenario runs bit-identical; worst |dy| ${worst.toExponential(2)} m`);
