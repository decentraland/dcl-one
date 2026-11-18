// node animation/iter1/regcmp.mjs <tagA> <tagB> (from tooling/locomotion-lab): 01d4/regall.sh outputs of two tags
// equal modulo the scene label (base/new, tag, scene path) and spacing?
import * as fs from 'node:fs';
const [a, b] = process.argv.slice(2);
const norm = (f, tag) => fs.readFileSync(f, 'utf8')
  .replace(/animation\/iter1\/scenes\/\w+/g, 'X').replaceAll(tag, 'X')
  .replace(/\b(base|new)\b/g, 'X').replace(/[ \t]+/g, ' ');
const pairs = [];
for (const f of ['dj', 'stun', 'jump', 'run', 'jump-sweep', 'dj-sweep']) for (const ext of ['txt', 'json']) {
  pairs.push([`ledge-wall/reg/01d4-${a}/${f}.${ext}`, `ledge-wall/reg/01d4-${b}/${f}.${ext}`]);
}
for (const f of ['geo-replay', 'geo-re0', 'glide', 'djoff']) pairs.push([`01d4/out/${a}/${f}.txt`, `01d4/out/${b}/${f}.txt`]);
let same = 0;
for (const [x, y] of pairs) {
  const A = norm(x, a).split('\n'), B = norm(y, b).split('\n');
  const diff = A.filter((l, i) => l !== B[i]).length + Math.abs(A.length - B.length);
  if (diff === 0) same++;
  console.log(`${diff === 0 ? 'same' : `DIFF ${diff} lines`}  ${x.replace(a, '*')}  (${A.length} lines)`);
}
console.log(`${same}/${pairs.length} outputs identical`);
