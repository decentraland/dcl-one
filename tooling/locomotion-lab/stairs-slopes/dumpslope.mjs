// node stairs-slopes/dumpslope.mjs <file> [xmin xmax]: per-frame height above the ramp
import fs from 'node:fs';
const [f, x0 = 140, x1 = 150] = process.argv.slice(2);
const L = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const a = +L[0].scenario.match(/a(\d+)/)[1] * Math.PI / 180, foot = 148 - 3 / Math.tan(a);
const surf = (x) => (x < foot ? 0 : x <= 148 ? 3 - (148 - x) * Math.tan(a) : 3);
const yoff = L[0].client === 'bevy' ? 0 : 0.08;
for (const f of L.filter((l) => l.type === 'frame')) {
  if (f.pos[0] < +x0 || f.pos[0] > +x1) continue;
  console.log(f.i, f.t.toFixed(3), 'x', f.pos[0].toFixed(3), 'y', (f.pos[1] - yoff).toFixed(3), 'above', (f.pos[1] - yoff - surf(f.pos[0])).toFixed(3), 'v', (f.vel ?? []).map((v) => v.toFixed(2)).join(','), 'g', +f.grounded, f.extra?.scene_tick ?? '');
}
