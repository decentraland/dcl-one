// node parity-fixes/tools/regcmp.mjs <tagA> <tagB> [--list]  (from tooling/locomotion-lab)
// Compares two g4x/regall.sh runs (tags pf-*): the summary outputs (text, modulo the tag and scene path) and, per
// geometry replay frame (ft2f/sim/g4x-<tag>-{replay,re0}), positions and avatar yaw separately.
import * as fs from 'node:fs';
import * as path from 'node:path';
const [a, b] = process.argv.slice(2);
const list = process.argv.includes('--list');
const norm = (t, tag) => t.replaceAll(`g4x-${tag}`, 'X').replaceAll(tag, 'X').replace(/pf(base|A|B|C)\b/g, 'S')
  .replace(/"started_utc":"[^"]*"/g, '').replace(/"at":"[^"]*"/g, '').replace(/"(created|generated|date|time)":"[^"]*"/g, '').replace(/[ \t]+/g, ' ');
const pairs = [];
for (const f of ['dj', 'stun', 'jump', 'run', 'jump-sweep', 'dj-sweep']) for (const ext of ['txt', 'json'])
  pairs.push([`ledge-wall/reg/g4x-${a}/${f}.${ext}`, `ledge-wall/reg/g4x-${b}/${f}.${ext}`]);
for (const f of ['geo-replay', 'geo-re0', 'glide', 'djoff']) pairs.push([`g4x/out/${a}/${f}.txt`, `g4x/out/${b}/${f}.txt`]);
let same = 0;
for (const [x, y] of pairs) {
  if (!fs.existsSync(x) || !fs.existsSync(y)) { console.log(`MISSING ${x} / ${y}`); continue; }
  const A = norm(fs.readFileSync(x, 'utf8'), a).split('\n'), B = norm(fs.readFileSync(y, 'utf8'), b).split('\n');
  const diff = A.filter((l, i) => l !== B[i]).length + Math.abs(A.length - B.length);
  if (diff === 0) same++;
  console.log(`${diff === 0 ? 'same' : `DIFF ${diff} lines`}  ${x.replace(a, '*')}  (${A.length} lines)`);
}
console.log(`${same}/${pairs.length} summary outputs identical`);

function files(d) { const out = []; const w = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); e.isDirectory() ? w(q) : out.push(q); } }; if (fs.existsSync(d)) w(d); return out; }
for (const kind of ['replay', 're0']) {
  const da = `ft2f/sim/g4x-${a}-${kind}`, db = `ft2f/sim/g4x-${b}-${kind}`;
  let n = 0, posDiff = 0, yawDiff = 0, maxP = 0, maxY = 0;
  const bad = [];
  for (const f of files(da)) {
    const g = f.replace(da, db);
    if (!fs.existsSync(g)) { console.log(`missing ${g}`); continue; }
    n++;
    const F = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
    const G = fs.readFileSync(g, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
    let mp = F.length === G.length ? 0 : Infinity, my = 0;
    for (let i = 0; i < Math.min(F.length, G.length); i++) {
      for (let k = 0; k < 3; k++) mp = Math.max(mp, Math.abs(F[i].pos[k] - G[i].pos[k]));
      if (F[i].yaw_avatar !== undefined) my = Math.max(my, Math.abs(((((F[i].yaw_avatar - G[i].yaw_avatar) + 180) % 360) + 360) % 360 - 180));
    }
    if (mp > 0) { posDiff++; bad.push([f.replace(da + path.sep, ''), mp]); }
    if (my > 0) yawDiff++;
    maxP = Math.max(maxP, mp); maxY = Math.max(maxY, my);
  }
  console.log(`geometry ${kind}: ${n} replays, positions differ in ${posDiff} (max ${maxP.toFixed(4)} m), yaw differs in ${yawDiff} (max ${maxY.toFixed(1)} deg; 0 where the replay records no yaw)`);
  if (list) for (const [f, m] of bad.sort((x, y) => y[1] - x[1])) console.log(`   ${m.toFixed(4).padStart(8)}  ${f}`);
}
