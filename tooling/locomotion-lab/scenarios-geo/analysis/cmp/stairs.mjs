// Stairs, Unity vs Bevy, from out/stairs-rows.json and out/bevy-stairs-rows.json (run stairs.mjs for both first).
import fs from 'node:fs';
import { OUT } from '../lib.mjs';
import { r, join, save } from './common.mjs';
const U = JSON.parse(fs.readFileSync(`${OUT}/stairs-rows.json`, 'utf8')), B = JSON.parse(fs.readFileSync(`${OUT}/bevy-stairs-rows.json`, 'utf8'));
const gaits = ['walk', 'jog', 'run'];
const risers = [...new Set(U.map((x) => x.r))].sort((a, b) => a - b);
const pick = (R, rr, dir, g) => R.filter((x) => x.r === rr && x.dir === dir && x.gait === g).sort((a, b) => a.rep - b.rep);
let out = 'Stairs: Unity (U) vs Bevy (B), r1/r2. Lane steps x 130 + 0.5 s, top 132.5..134.5.\n\n== UP: climbs (Y/N), stop x if blocked, mean hs on the stairs (pos, x 129.7 -> 132.5), min hs, frames per riser (r1)\n';
out += 'climbs: Y = on top at the end, R = still climbing when W is released (y at release), N = blocked at the first riser (stop x)\n';
out += 'riser gait  c  climbs  stop x / y@rel     stairs hs     min hs        frames/riser r1\n';
for (const rr of risers) for (const g of gaits) for (const [c, R] of [['U', U], ['B', B]]) {
  const A = pick(R, rr, 'up', g);
  if (!A.length) { out += `${String(rr).padEnd(5)} ${g.padEnd(5)} ${c}  (no Bevy run)\n`; continue; }
  out += `${(c === 'U' ? String(rr) : '').padEnd(5)} ${(c === 'U' ? g : '').padEnd(5)} ${c}  ${A.map((x) => (x.climbed ? 'Y' : x.blocked ? 'N' : 'R')).join('/').padEnd(6)}  ${A.map((x) => (x.blocked ? r(x.blockX) : x.climbed ? '-' : 'y' + r(x.relY))).join('/').padEnd(18)} ${join(A.map((x) => x.stairHs)).padEnd(13)} ${join(A.map((x) => x.stairMinHs)).padEnd(13)} ${(A[0].rises ?? []).map((q) => q.frames).join(',')}\n`;
}
out += '\n== DOWN: air segments (grounded flag), longest air s, max centre height above the stair surface under it (m), x of the first floor frame, stairs avg hs, descent s (x 132.5 -> 130)\n';
out += 'riser gait  c  air segs  max air s     max gap m     floor x         stairs hs     descent s\n';
for (const rr of risers) for (const g of gaits) for (const [c, R] of [['U', U], ['B', B]]) {
  const A = pick(R, rr, 'down', g);
  if (!A.length) { out += `${String(rr).padEnd(5)} ${g.padEnd(5)} ${c}  (no Bevy run)\n`; continue; }
  out += `${(c === 'U' ? String(rr) : '').padEnd(5)} ${(c === 'U' ? g : '').padEnd(5)} ${c}  ${A.map((x) => x.segs).join('/').padEnd(8)}  ${join(A.map((x) => x.maxAirDur), 3).padEnd(13)} ${join(A.map((x) => x.maxGap)).padEnd(13)} ${join(A.map((x) => x.floorX)).padEnd(15)} ${join(A.map((x) => x.stairHs)).padEnd(13)} ${join(A.map((x) => x.descT))}\n`;
}
save('stairs.txt', out);
