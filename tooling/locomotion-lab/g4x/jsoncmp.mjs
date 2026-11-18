// node g4x/jsoncmp.mjs <fileA> <nameA> <fileB> <nameB>: deep-compare two harness JSON outputs after mapping the scene
// names (labels, paths, tags) to one token. Prints numeric max |diff|, count of differing leaves and a few examples.
import fs from 'node:fs';
const [fa, na, fb, nb] = process.argv.slice(2);
const load = (f, n) => JSON.parse(fs.readFileSync(f, 'utf8').split(n).join('@SCENE@'));
const A = load(fa, na), B = load(fb, nb);
let max = 0, nd = 0, nl = 0; const ex = [];
const ignore = /^(created|date|time|generated|timestamp|when)$/i;
function walk(a, b, p) {
  if (typeof a === 'number' && typeof b === 'number') {
    nl++; const d = Math.abs(a - b);
    if (d > 0) { nd++; if (d > max) max = d; if (ex.length < 6) ex.push(`${p}: ${a} vs ${b}`); }
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) { if (ignore.test(k)) continue; walk(a[k], b[k], p + '.' + k); }
    return;
  }
  nl++;
  if (a !== b) { nd++; if (ex.length < 6) ex.push(`${p}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`); }
}
walk(A, B, '');
console.log(`${fa.split(/[\\/]/).slice(-1)[0]}: ${nl} leaves, ${nd} differ, max numeric |diff| ${max}`);
for (const e of ex) console.log('   ' + e);
