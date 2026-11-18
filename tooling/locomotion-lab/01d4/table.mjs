// node 01d4/table.mjs <push json> [fps]: markdown table peak / land / marks per scene
import fs from 'node:fs';
const j = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const fps = process.argv[3] ?? Object.keys(j)[0];
const t = j[fps];
const scenes = Object.keys(Object.values(t)[0]);
const f = (x) => (x === null ? '–' : x.toFixed(2));
console.log('| сценарий | ' + scenes.map((s) => s.split('/').pop()).join(' | ') + ' |');
console.log('|---|' + scenes.map(() => '---').join('|') + '|');
for (const [n, r] of Object.entries(t)) {
  console.log(`| ${n} | ` + scenes.map((s) => { const m = r[s]; return `${f(m.peak)} / ${f(m.land)}${m.marks.length ? ' (' + m.marks.map(f).join(', ') + ')' : ''}`; }).join(' | ') + ' |');
}
