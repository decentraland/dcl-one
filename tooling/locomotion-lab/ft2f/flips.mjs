const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node ft2f/flips.mjs <A> <B>: verdict flips between two ft2f/run.sh labels (stairs-slopes, ledge-wall, hard landing).
import fs from 'node:fs';
const ROOT = LAB;
const [A, B] = process.argv.slice(2);
const files = [['stairs-slopes/out/verdicts-ft2f-', '.json'], ['ledge-wall/out/verdicts-ft2f-', '.json'], ['ft2f/out/hardland-verdicts-ft2f-', '.json']];
const v = (x) => (typeof x === 'string' ? x : x?.v);
for (const [p, s] of files) {
  const fa = `${ROOT}/${p}${A}${s}`, fb = `${ROOT}/${p}${B}${s}`;
  if (!fs.existsSync(fa) || !fs.existsSync(fb)) continue;
  const VA = JSON.parse(fs.readFileSync(fa, 'utf8')), VB = JSON.parse(fs.readFileSync(fb, 'utf8'));
  for (const id of Object.keys(VA)) if (v(VA[id]) !== v(VB[id])) console.log(`  ${id.padEnd(44)} ${v(VA[id])} -> ${v(VB[id])}${VB[id]?.cls ? ` (${VB[id].cls})` : ''}`);
}
