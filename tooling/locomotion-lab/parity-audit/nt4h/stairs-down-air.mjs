const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Stairs down: how often each client leaves the ground on the staircase (x 130..133), per riser and gait.
// usage: node stairs-down-air.mjs [bevyDir]   (default traces/geo-bevy)
import fs from 'node:fs';
import path from 'node:path';
const root = LAB + '/traces';
const bevyDir = process.argv[2] ?? `${root}/geo-bevy`;
function read(f) {
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'frame');
}
function stats(frames) {
  let air = 0, n = 0, segs = 0, prev = true, maxAir = 0, cur = 0;
  for (const f of frames) {
    const x = f.pos[0];
    if (x < 130 || x > 133) continue;
    n++;
    if (!f.grounded) { air++; cur += f.dt; if (prev) segs++; } else { maxAir = Math.max(maxAir, cur); cur = 0; }
    prev = f.grounded;
  }
  maxAir = Math.max(maxAir, cur);
  return { n, airPct: n ? Math.round(100 * air / n) : NaN, segs, maxAir: +maxAir.toFixed(2) };
}
const rows = [];
for (const r of ['0.1', '0.2', '0.3', '0.35', '0.4', '0.5', '0.6']) {
  for (const g of ['walk', 'jog', 'run']) {
    for (const rep of [1, 2]) {
      const name = `stairs-r${r}-down-${g}__fps60__r${rep}.jsonl`;
      const u = path.join(root, 'geo-unity/stairs', `r${r}-down`, 'unity', name);
      const b = path.join(bevyDir, 'stairs', `r${r}-down`, name);
      const su = fs.existsSync(u) ? stats(read(u)) : null;
      const sb = fs.existsSync(b) ? stats(read(b)) : null;
      rows.push([`r${r}`, g, rep, su ? `${su.airPct}% ${su.segs}seg max${su.maxAir}s` : '-', sb ? `${sb.airPct}% ${sb.segs}seg max${sb.maxAir}s` : '-'].join('\t'));
    }
  }
}
console.log('riser\tgait\trep\tunity air on stairs\tbevy air on stairs');
console.log(rows.join('\n'));
