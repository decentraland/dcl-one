// Stairs: per riser height and gait, up (climb or block, step-up profile, speed) and down (stick vs fly off).
// Geometry: lane steps s = 0..5, step s starts at x = 130 + 0.5 s at height (s+1)*riser; top step 132.5..134.5.
import { TR, walk, load, r2, writeOut, ms } from './lib.mjs';
let OFF = 0.08; // pos.y on flat ground = floor + OFF (Unity 0.08, Bevy 0): set per trace from the spawn frame
const rows = [];
let detail = '';
for (const f of walk(`${TR}/stairs`)) {
  const t = load(f);
  const m = t.id.match(/r([\d.]+)-(up|down)-(walk|jog|run)/);
  const r = +m[1], dir = m[2], gait = m[3];
  const fr = t.frames;
  OFF = fr[0].pos[1] - (dir === 'down' ? 6 * r : 0);
  const rel = fr.find((x, i) => i > 0 && x.in.fwd === 0 && fr[i - 1].in.fwd !== 0) ?? fr[fr.length - 1];
  const moving = fr.filter((x) => x.t <= rel.t);
  const airFrames = moving.filter((x) => !x.grounded).length;
  const segs = [];
  let s0 = null;
  for (let i = 1; i < fr.length; i++) {
    if (!fr[i].grounded && fr[i - 1].grounded) s0 = i;
    if (fr[i].grounded && !fr[i - 1].grounded && s0 != null) { segs.push({ i0: s0, i1: i, dur: fr[i].t - fr[s0].t, dy: fr[s0 - 1].pos[1] - fr[i].pos[1], dx: Math.abs(fr[i].pos[0] - fr[s0 - 1].pos[0]), vgy: fr[i - 1].extra.vel_gravity_y }); s0 = null; }
  }
  const row = { id: t.id, rep: t.rep, r, dir, gait, relT: rel.t, airFrames, segs: segs.length, maxAirDur: Math.max(0, ...segs.map((s) => s.dur)), maxAirDx: Math.max(0, ...segs.map((s) => s.dx)), maxVgy: Math.min(0, ...segs.map((s) => s.vgy)) };
  if (dir === 'up') {
    const top = 6 * r;
    const maxX = Math.max(...fr.map((x) => x.pos[0]));
    const fl = fr[fr.length - 1];
    const level = Math.round((fl.pos[1] - OFF) / r);
    row.finalY = fl.pos[1] - OFF; row.maxX = maxX; row.level = level; row.climbed = fl.pos[1] - OFF > top - 0.05;
    // blocked: W held, centre near the first riser
    const blockF = fr.filter((x) => x.in.fwd && x.pos[0] > 129 && x.pos[0] < 130 && x.grounded);
    row.blockX = row.climbed ? null : maxX;
    row.blockMv = row.climbed ? null : (blockF.length ? blockF[blockF.length - 1].mv : null);
    row.blockHs = row.climbed ? null : (blockF.length ? blockF[blockF.length - 1].hs : null);
    // step-up profile per riser: rise frames, x of the centre when the rise starts (relative to the riser), max vy
    const rises = [];
    for (let s = 0; s < 6; s++) {
      const y0 = s * r + OFF, y1 = (s + 1) * r + OFF;
      const a = fr.findIndex((x) => x.pos[1] > y0 + 0.005);
      const b = fr.findIndex((x) => x.pos[1] >= y1 - 0.005);
      if (a < 0 || b < 0) break;
      const riserX = 130 + 0.5 * s;
      rises.push({ s, frames: b - a + 1, dur: fr[b].t - fr[a - 1].t, xStart: fr[a].pos[0] - riserX, xEnd: fr[b].pos[0] - riserX, maxVy: Math.max(...fr.slice(a, b + 1).map((x) => x.vy)), air: fr.slice(a, b + 1).filter((x) => !x.grounded).length, hsMin: Math.min(...fr.slice(a, b + 2).map((x) => x.hs)) });
    }
    row.rises = rises;
    // speed on the stairs: from crossing x 129.7 to x 132.5 (first riser contact to the top step) vs flat
    // to the top step, or to the release if it comes first (a slower climb is cut by the release, not blocked)
    const i0 = fr.findIndex((x) => x.pos[0] >= 129.7);
    let i1 = fr.findIndex((x) => x.pos[0] >= 132.5);
    if (i1 < 0 || fr[i1].t > rel.t) i1 = fr.indexOf(rel);
    row.relX = rel.pos[0]; row.relY = rel.pos[1] - OFF; row.blocked = maxX < 130.2;
    row.stairHs = i0 > 0 && i1 > i0 ? (fr[i1].pos[0] - fr[i0].pos[0]) / (fr[i1].t - fr[i0].t) : null;
    row.stairMinHs = i0 > 0 && i1 > i0 ? Math.min(...fr.slice(i0 + 1, i1 + 1).map((x) => x.hs)) : null;
    row.flatHs = fr.filter((x) => x.pos[0] < 129.5 && x.t > 0.5 && x.in.fwd).map((x) => x.hs).slice(-5).reduce((a, b, _, A) => a + b / A.length, 0);
    row.mvStairs = i0 > 0 && i1 > i0 ? fr.slice(i0, i1).map((x) => x.mv).reduce((a, b, _, A) => a + b / A.length, 0) : null;
    detail += `${t.id} r${t.rep}: final y ${r2(row.finalY)} maxX ${r2(maxX)} | ` + rises.map((q) => `s${q.s}: ${q.frames}fr ${r2(q.dur, 3)}s x${r2(q.xStart)}..${r2(q.xEnd)} vy${r2(q.maxVy, 1)} air${q.air} hsMin${r2(q.hsMin)}`).join(' | ') + '\n';
  } else {
    const fl = fr[fr.length - 1];
    row.finalY = fl.pos[1] - OFF;
    row.reachedFloor = fl.pos[1] < OFF + 0.02;
    const i0 = fr.findIndex((x) => x.pos[0] <= 132.5), i1 = fr.findIndex((x) => x.pos[0] <= 130);
    row.stairHs = i0 > 0 && i1 > i0 ? (fr[i0].pos[0] - fr[i1].pos[0]) / (fr[i1].t - fr[i0].t) : null;
    row.descT = i0 > 0 && i1 > i0 ? fr[i1].t - fr[i0].t : null;
    // vertical profile: per drop
    detail += `${t.id} r${t.rep}: air segs ${segs.length}: ` + segs.map((s) => `${r2(fr[s.i0].t)}s ${r2(s.dur, 3)}s dy${r2(s.dy)} dx${r2(s.dx)} vgy${r2(s.vgy, 1)}`).join(' | ') + '\n';
    // snap check: frames where y drops by > 0.05 in one frame while grounded both frames
    // fly-off by height: centre height above the stair surface under it (lane steps x 130 + 0.5 s), first floor frame x
    const surf = (x) => (x >= 132.5 ? 6 * r : x >= 130 ? (Math.floor((x - 130) / 0.5) + 1) * r : 0);
    row.maxGap = Math.max(...fr.map((x) => x.pos[1] - OFF - surf(x.pos[0])));
    row.floorX = fr.find((x) => x.pos[1] - OFF < 0.01)?.pos[0] ?? null;
    row.snaps = fr.filter((x, i) => i > 0 && x.grounded && fr[i - 1].grounded && fr[i - 1].pos[1] - x.pos[1] > 0.05).length;
  }
  rows.push(row);
}
// summary per riser x dir x gait
const g = new Map();
for (const r of rows) { const k = `${r.dir} ${r.r} ${r.gait}`; if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
const gaitOrder = { walk: 0, jog: 1, run: 2 };
const keys = [...g.keys()].sort((a, b) => { const [da, ra, ga] = a.split(' '), [db, rb, gb] = b.split(' '); return da.localeCompare(db) || +ra - +rb || gaitOrder[ga] - gaitOrder[gb]; });
let out = '== UP (W held from x 127 to release ~x 133.3). climbs = final y at the top (6 x riser).\n';
out += 'riser gait  n  climbs  final y m (r1/r2)   blocked at x (centre)  mv/hs when blocked  flat hs  stairs avg hs (pos)  min hs on stairs  mean MoveVel on stairs  rise frames per step (r1)          airborne frames\n';
for (const k of keys.filter((k) => k.startsWith('up'))) {
  const R = g.get(k).sort((a, b) => a.rep - b.rep);
  const [, r, gait] = k.split(' ');
  out += `${r.padEnd(5)} ${gait.padEnd(5)} ${R.length}  ${R.map((x) => (x.climbed ? 'Y' : 'N')).join('/').padEnd(6)}  ${R.map((x) => r2(x.finalY)).join('/').padEnd(19)}  ${R.map((x) => r2(x.blockX)).join('/').padEnd(21)}  ${R.map((x) => r2(x.blockMv) + '/' + r2(x.blockHs)).join(' ').padEnd(18)}  ${ms(R.map((x) => x.flatHs)).padEnd(7)}  ${ms(R.map((x) => x.stairHs)).padEnd(19)}  ${ms(R.map((x) => x.stairMinHs)).padEnd(16)}  ${ms(R.map((x) => x.mvStairs)).padEnd(22)}  ${R[0].rises.map((q) => q.frames).join(',').padEnd(33)}  ${R.map((x) => x.airFrames).join('/')}\n`;
}
out += '\n== DOWN (W held from the top step x 134 westward, release on the track).\n';
out += 'riser gait  n  floor  air segs  max air s  max air dx m  max fall vgy  grounded snaps (>5 cm/frame)  stairs avg hs  descent s (x 132.5->130)\n';
for (const k of keys.filter((k) => k.startsWith('down'))) {
  const R = g.get(k).sort((a, b) => a.rep - b.rep);
  const [, r, gait] = k.split(' ');
  out += `${r.padEnd(5)} ${gait.padEnd(5)} ${R.length}  ${R.map((x) => (x.reachedFloor ? 'Y' : 'N')).join('/').padEnd(5)}  ${R.map((x) => x.segs).join('/').padEnd(8)}  ${R.map((x) => r2(x.maxAirDur, 3)).join('/').padEnd(10)} ${R.map((x) => r2(x.maxAirDx)).join('/').padEnd(12)}  ${R.map((x) => r2(x.maxVgy, 1)).join('/').padEnd(12)}  ${R.map((x) => x.snaps).join('/').padEnd(29)}  ${ms(R.map((x) => x.stairHs)).padEnd(13)}  ${ms(R.map((x) => x.descT))}\n`;
}
writeOut('stairs.txt', out);
writeOut('stairs-rows.json', JSON.stringify(rows));
writeOut('stairs-detail.txt', detail);
console.log(out);
