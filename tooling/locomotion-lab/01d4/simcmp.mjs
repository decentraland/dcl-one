// node 01d4/simcmp.mjs <dirA> <dirB>: geometry-replay frame files equal beyond their header line?
import fs from 'node:fs'; import path from 'node:path';
const [a, b] = process.argv.slice(2);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
let n = 0, diff = [];
for (const f of walk(a)) { const r = path.relative(a, f); n++; const x = fs.readFileSync(f, 'utf8'), y = fs.readFileSync(path.join(b, r), 'utf8'); if (x.slice(x.indexOf('\n')) !== y.slice(y.indexOf('\n'))) diff.push(r); }
console.log(`${b}: ${n} files, ${diff.length} differ beyond the header`, diff.slice(0, 5).join(' '));
