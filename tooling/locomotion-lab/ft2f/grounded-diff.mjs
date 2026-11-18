const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// ft2f item 2: frames whose grounded flag differs between two harness runs, and airborne frames (feet > 0.05 m above
// the lane's surface under the centre... simply: above the floor and not on a top) flagged grounded, per suite.
// node ft2f/grounded-diff.mjs <A> <B>
import fs from 'node:fs';
import path from 'node:path';
const ROOT = LAB;
const [A, B] = process.argv.slice(2);
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : [])) : []);
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'frame');
const by = {};
for (const fa of walk(`${ROOT}/ft2f/sim/${A}`)) {
  const rel = path.relative(`${ROOT}/ft2f/sim/${A}`, fa).split(path.sep).join('/');
  const fb = `${ROOT}/ft2f/sim/${B}/${rel}`; if (!fs.existsSync(fb)) continue;
  const SA = load(fa), SB = load(fb), suite = rel.split('/')[0];
  const s = (by[suite] ??= { frames: 0, diff: 0, aToB: {}, ex: new Set() });
  for (let i = 0; i < Math.min(SA.length, SB.length); i++) {
    s.frames++;
    if (SA[i].grounded !== SB[i].grounded) { s.diff++; const k = `${SA[i].grounded}->${SB[i].grounded}`; s.aToB[k] = (s.aToB[k] ?? 0) + 1; s.ex.add(rel.split('/')[1]); }
  }
}
for (const [k, s] of Object.entries(by)) console.log(`${k.padEnd(13)} frames ${s.frames} grounded differs ${s.diff} ${JSON.stringify(s.aToB)} in ${[...s.ex].join(',')}`);
