const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Closest approach to the wall face x 150 (wall suite): capsule centre to face, on the ground vs in the air.
// usage: node wall-gap.mjs [traceDir ...]
import fs from 'node:fs';
import path from 'node:path';
const root = LAB + '/traces';
const dirs = process.argv.slice(2).length ? process.argv.slice(2) : [`${root}/geo-unity/wall`, `${root}/geo-bevy-39a0f3a4e/wall`];
function walk(d) {
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : []);
}
for (const d of dirs) {
  let ground = Infinity, air = Infinity, groundY = NaN;
  for (const f of walk(d)) {
    if (f.includes('ctl-')) continue;
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!l) continue;
      const r = JSON.parse(l);
      if (r.type !== 'frame') continue;
      const gap = 150 - r.pos[0];
      if (r.grounded && gap < ground) { ground = gap; groundY = r.pos[1]; }
      if (!r.grounded && gap < air) air = gap;
    }
  }
  console.log(`${d}\tground gap ${ground.toFixed(3)} m (feet y ${groundY.toFixed(3)})\tair gap ${air.toFixed(3)} m`);
}
