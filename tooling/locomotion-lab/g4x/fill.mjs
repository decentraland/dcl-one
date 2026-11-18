const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node g4x/fill.mjs: put the metrics table (g4x/out/table.md + geometry counts) and the push table into g4x/options.md
import fs from 'node:fs';
const R = LAB + '/';
const vs = ['head', 'opt1', 'opt1b', 'opt2-g10', 'opt2-g20', 'opt2-g40'];
let t = fs.readFileSync(R + 'g4x/out/table.md', 'utf8').trim().split('\n').filter((l) => !l.startsWith('| ledge/wall match counts'));
const geo = (v) => fs.readFileSync(R + `g4x/out/${v}/geo-replay.txt`, 'utf8');
const pick = (txt, re) => (txt.match(re)?.slice(1).join('/') ?? '–');
t.push(`| slopes: outcome = Unity (traces) | all | ${vs.map((v) => pick(geo(v), /^slopes (\d+)\/(\d+)/m)).join(' | ')} |`);
t.push(`| stairs: outcome = Unity (traces) | all | ${vs.map((v) => pick(geo(v), /^stairs (\d+)\/(\d+)/m)).join(' | ')} |`);
t.push(`| ledge: jump press near the edge = Unity | all | ${vs.map((v) => pick(geo(v), /press (\d+) \/ (\d+)/)).join(' | ')} |`);
t.push(`| ledge: jump height at the edge = Unity | all | ${vs.map((v) => pick(geo(v), /height (\d+) \/ (\d+)/)).join(' | ')} |`);
t[0] = t[0].replace('| head | opt1 | opt1b |', '| HEAD | 1 | 1b |').replace('| opt2-g10 | opt2-g20 | opt2-g40 |', '| 2: g=10 | 2: g=20 | 2: g=40 |');

const push = fs.readFileSync(R + 'g4x/out/push-all-d1.txt', 'utf8').split('\n');
const names = ['pad6-stand', 'pad10-stand', 'pad6-fall', 'force15-stand', 'jetpack', 'tap-jump', 'held-jump', 'tap+pad6@rise', 'glide', 'pad15+dj'];
const cols = ['HEAD = 1', '1b', '2: g=10', '2: g=20', '2: g=40'];
const p = [`| сценарий | ${cols.join(' | ')} |`, `|---|${cols.map(() => '---').join('|')}|`];
for (const n of names) {
  const l = push.find((x) => x.startsWith(n + ' |'));
  if (!l) continue;
  const cells = l.split('|').slice(1).map((c) => {
    const m = c.match(/peak ([\d.]+)@[\d.]+ land (\S+)/);
    return m ? `${m[1]} / ${m[2]}` : '?';
  });
  p.push(`| ${n} | ${cells.join(' | ')} |`);
}
let o = fs.readFileSync(R + 'g4x/options.md', 'utf8');
o = o.replace('@@TABLE@@', t.join('\n')).replace('@@PUSH@@', p.join('\n'));
fs.writeFileSync(R + 'g4x/options.md', o);
console.log('filled', t.length, p.length);
