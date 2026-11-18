const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Per-scenario verdict differences between score.mjs runs: node vdiff.mjs <tagA> <tagB> [...]
import fs from 'node:fs';
const tags = process.argv.slice(2);
const V = tags.map((t) => JSON.parse(fs.readFileSync(`${LAB}/live-check2/out/verdicts-${t}.json`, 'utf8')));
const fmt = (v) => (v ? v.v + (v.h ? ' h' + v.h : '') + (v.shape === false ? ' shapeD' : '') : '-');
console.log('id'.padEnd(36) + tags.map((t) => t.padEnd(14)).join(''));
for (const id of Object.keys(V[0]).sort()) {
  const s = V.map((v) => fmt(v[id]));
  if (new Set(s).size > 1 || s.some((x) => x.includes('D'))) console.log(id.padEnd(36) + s.map((x) => x.padEnd(14)).join('') + `(${V[0][id].cls})`);
}
