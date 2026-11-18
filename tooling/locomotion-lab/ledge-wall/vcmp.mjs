const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node ledge-wall/vcmp.mjs <tagA> <tagB>: verdict agreement between two scored trace sets
import fs from 'node:fs';
const [a, b] = process.argv.slice(2).map((t) => JSON.parse(fs.readFileSync(`${LAB}/ledge-wall/out/verdicts-${t}.json`, 'utf8')));
let same = 0; const diff = [];
for (const k in a) { const x = a[k], y = b[k]; if (y && x.v === y.v && x.h === y.h) same++; else diff.push(`${k} ${x.v}${x.h ? ' h' + x.h : ''} -> ${y?.v}${y?.h ? ' h' + y.h : ''}`); }
console.log(`same ${same} of ${Object.keys(a).length}`); if (diff.length) console.log(diff.join('\n'));
