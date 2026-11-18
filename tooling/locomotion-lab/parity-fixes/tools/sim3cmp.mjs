// node parity-fixes/tools/sim3cmp.mjs <dirA> <dirB>: scenarios-free sim3 outputs (orig and conv runs) of two scene
// variants, frame by frame: largest position difference per case.
import * as fs from 'node:fs';
const [A, B] = process.argv.slice(2);
for (const f of fs.readdirSync(A).filter((x) => x.endsWith('.sim.json')).sort()) {
  let a = JSON.parse(fs.readFileSync(`${A}/${f}`, 'utf8')); let b = JSON.parse(fs.readFileSync(`${B}/${f}`, 'utf8'));
  const parts = [];
  a = a.frames; b = b.frames;
  for (const k of ['orig', 'conv']) {
    if (!Array.isArray(a[k]) || !a[k].length || !a[k][0]?.pos) continue;
    let m = 0;
    for (let i = 0; i < Math.min(a[k].length, b[k].length); i++) for (let j = 0; j < 3; j++) m = Math.max(m, Math.abs(a[k][i].pos[j] - b[k][i].pos[j]));
    parts.push(`${k} ${m === 0 ? 'identical' : m.toFixed(4) + ' m'}`);
  }
  console.log(f.padEnd(30), parts.join(' | '));
}
