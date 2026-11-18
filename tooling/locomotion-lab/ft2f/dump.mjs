const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node ft2f/dump.mjs <label> <suite/sub path regex> [from x] [to x]: frames of the first matching trace near the edge
import fs from 'node:fs'; import path from 'node:path';
const ROOT = LAB;
const [label, re, a = '-1e9', b = '1e9', tA = '0', tB = '1e9'] = process.argv.slice(2);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const f = walk(`${ROOT}/${label.includes('/') ? label : 'ft2f/sim/' + label}`).filter((x) => new RegExp(re).test(x.split(path.sep).join('/'))).sort()[0];
console.log(f);
for (const l of fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)).filter((x) => x.type === 'frame')) {
  if (l.pos[0] < +a || l.pos[0] > +b || l.t < +tA || l.t > +tB) continue;
  console.log(`${String(l.i).padStart(4)} t ${l.t.toFixed(3)} x ${l.pos[0].toFixed(3)} y ${l.pos[1].toFixed(3)} v ${l.vel.map((v) => v.toFixed(2)).join(',')} g ${l.grounded ? 1 : 0} in ${l.in.fwd}${l.in.jump ? 'J' : ''} tick ${l.extra?.scene_tick ?? ''}`);
}
