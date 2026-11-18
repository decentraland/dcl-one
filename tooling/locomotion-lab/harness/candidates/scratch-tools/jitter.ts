// Counts speed reversals while the same key stays held (non-monotone ramps) per candidate.
import * as fs from 'node:fs';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles, decodeInput } from '../../lib/profile.ts';
const scene = process.argv[2];
const params = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : {};
const code = await bundleScene(scene, params);
let total = 0, worst = 0;
const rows: string[] = [];
for (const p of loadProfiles('bevy')) {
  const o = runBevy(code, params, p);
  const inp = decodeInput(p);
  let n = 0, mx = 0;
  for (let i = 2; i < p.n; i++) {
    const same = inp[i].fwd === inp[i - 1].fwd && inp[i].right === inp[i - 1].right && inp[i].sprint === inp[i - 1].sprint && (inp[i].fwd || inp[i].right);
    if (!same) continue;
    const s0 = Math.hypot(o.series.vx[i - 1], o.series.vz[i - 1]), s1 = Math.hypot(o.series.vx[i], o.series.vz[i]);
    // accelerating phase toward the limit: any drop counts
    if (s1 < s0 - 0.05 && Math.sign(o.series.vz[i]) === Math.sign(o.series.vz[i - 1])) { n++; mx = Math.max(mx, s0 - s1); }
  }
  total += n; worst = Math.max(worst, mx);
  rows.push(`${p.scenario.slice(0, 8)} ${p.fps} r${p.repeat}: drops ${n} max ${mx.toFixed(2)}`);
}
console.log(rows.join('\n'));
console.log(`TOTAL drops ${total}, worst ${worst.toFixed(2)} m/s`);
