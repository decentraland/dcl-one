#!/usr/bin/env node
// node cmp-full.mjs <recorded play.jsonl> <replayed trace.jsonl> [--gap 0.5]
// Kata qmt7 item 5: a full free run against its replay (same or other build). Frames matched by t (the replay frame
// nearest each recorded frame); per 10 s: worst horizontal / vertical position gap, grounded mismatches, key
// mismatches (consumed fwd/right/walk/sprint/jump signs) and camera gap; the first t where the positions part by
// more than --gap m, and what the keys and the place were there. Replays drift once anything differs (a frame time,
// a reply schedule), so the first parting and the key/camera columns (which must stay ~0) matter more than the end.
import fs from 'node:fs';
const args = process.argv.slice(2);
const gap = args.includes('--gap') ? +args[args.indexOf('--gap') + 1] : 0.5;
const [a, b] = args.filter((x, i) => !x.startsWith('--') && !(i > 0 && args[i - 1] === '--gap'));
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
const A = load(a), B = load(b);
const s = (v) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const keys = (f) => `${s(f.in.fwd)}${s(f.in.right)}${f.in.walk ? 1 : 0}${f.in.sprint ? 1 : 0}${f.in.jump ? 1 : 0}`;
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
let j = 0, first = null;
const bins = new Map();
for (const f of A) {
  while (j + 1 < B.length && Math.abs(B[j + 1].t - f.t) <= Math.abs(B[j].t - f.t)) j++;
  const g = B[j];
  const h = Math.hypot(f.pos[0] - g.pos[0], f.pos[2] - g.pos[2]), v = Math.abs(f.pos[1] - g.pos[1]);
  const k = Math.floor(f.t / 10);
  const x = bins.get(k) ?? { h: 0, v: 0, grd: 0, key: 0, cam: 0, n: 0 };
  x.h = Math.max(x.h, h); x.v = Math.max(x.v, v); x.n++;
  if (f.grounded !== g.grounded) x.grd++;
  if (keys(f) !== keys(g)) x.key++;
  if (f.extra?.cam && g.extra?.cam) x.cam = Math.max(x.cam, Math.abs(wrap(f.extra.cam.yaw - g.extra.cam.yaw)));
  bins.set(k, x);
  if (!first && Math.hypot(h, v) > gap) first = { t: f.t, recorded: f.pos, replayed: g.pos, keys: keys(f), dt: [f.dt, g.dt] };
}
console.log(`recorded ${A.length} frames, replayed ${B.length}; first parting > ${gap} m: ${first ? JSON.stringify(first) : 'none'}`);
console.log('  t(s)   maxH(m) maxV(m) grounded≠ keys≠ cam°');
for (const [k, x] of [...bins].sort((p, q) => p[0] - q[0]))
  console.log(`${String(k * 10).padStart(6)} ${x.h.toFixed(2).padStart(8)} ${x.v.toFixed(2).padStart(7)} ${String(x.grd).padStart(9)} ${String(x.key).padStart(5)} ${x.cam.toFixed(2).padStart(5)}`);
