// Slopes suite (Kata 5974): per angle and gait metrics from the Unity traces. node slopes.mjs -> out/slopes.txt, out/slopes.json
// Geometry: ramp surface y = 3 - (148 - x) tan a for foot <= x <= 148, foot = 148 - 3/tan a; plateau y 3 (x 148..152).
// Recorded pos y sits 0.08 m above the support on flat ground (y 0.08 on the track, 3.08 on the plateau).
import { TR, walk, load, fpsInfo, lowFps, r2, spread, writeOut, airSegments } from './lib.mjs';

const rad = (d) => (d * Math.PI) / 180;
const foot = (a) => 148 - 3 / Math.tan(rad(a));
const surf = (a, x) => (x < foot(a) ? 0 : x <= 148 ? 3 - (148 - x) * Math.tan(rad(a)) : 3);
const factor = (a, up) => Math.min(1.35, Math.max(0.65, 1 + (up ? -1 : 1) * 0.35 * a / 55));
const med = (a) => { const s = a.filter((x) => x != null && !Number.isNaN(x)).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : null; };
const gaitSpeed = { walk: 1.5, jog: 8, run: 10 };
const gaitOf = (id) => (/walk/.test(id) ? 'walk' : /jog/.test(id) ? 'jog' : /run/.test(id) ? 'run' : null);
const G = 10; // Unity gravity: vel_gravity_y changes 0.2 per 0.02 s physics tick in free fall

function linFit(p) {
  const n = p.length; if (n < 3) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of p) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const b = (n * sxy - sx * sy) / (n * sxx - sx * sx); return [(sy - b * sx) / n, b];
}
function quadFit(p) {
  const n = p.length; if (n < 4) return null;
  const S = Array(5).fill(0), T = Array(3).fill(0);
  for (const [x, y] of p) { for (let k = 0; k < 5; k++) S[k] += x ** k; for (let k = 0; k < 3; k++) T[k] += y * x ** k; }
  const A = [[S[0], S[1], S[2], T[0]], [S[1], S[2], S[3], T[1]], [S[2], S[3], S[4], T[2]]];
  for (let c = 0; c < 3; c++) {
    let p2 = c; for (let r = c + 1; r < 3; r++) if (Math.abs(A[r][c]) > Math.abs(A[p2][c])) p2 = r;
    [A[c], A[p2]] = [A[p2], A[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 4; k++) A[r][k] -= f * A[c][k]; }
  }
  return A.map((r, i) => r[3] / r[i]);
}

const rows = [];
for (const f of walk(`${TR}/slopes`)) {
  const tr = load(f);
  const a = +tr.id.match(/slope-a(\d+)/)[1];
  const fr = tr.frames;
  const q = fpsInfo(tr);
  const r = { id: tr.id, a, rep: tr.rep, low: lowFps(q), drop: q.dropped, fps: q.fps, maxDt: q.maxDt };
  const xf = foot(a);
  const spawn = tr.header.extra.spawn;
  const held = (fi) => fi.in.fwd !== 0 || fi.in.right !== 0;
  const relI = fr.findIndex((fi, k) => k > 0 && !held(fi) && held(fr[k - 1]));
  r.release = relI > 0 ? fr[relI].t : null;
  r.endX = fr.at(-1).pos[0]; r.endY = fr.at(-1).pos[1];
  r.maxY = Math.max(...fr.map((fi) => fi.pos[1]));
  r.grFlips = fr.slice(1).filter((fi, k) => fi.grounded !== fr[k].grounded).length;
  const onRamp = (fi) => fi.pos[0] > xf + 0.3 && fi.pos[0] < 147.7 && fi.pos[1] > 0.2 && fi.pos[1] < 2.9;
  if (/-up-/.test(tr.id)) {
    r.kind = 'up';
    const v0 = gaitSpeed[gaitOf(tr.id)];
    const rf = fr.filter((fi) => held(fi) && onRamp(fi) && fi.grounded);
    r.hsRamp = med(rf.map((fi) => fi.hs));
    r.vyRamp = med(rf.map((fi) => fi.vy));
    r.fac = r.hsRamp != null ? r.hsRamp / v0 : null;
    r.facCode = factor(a, true);
    r.vAlong = r.hsRamp != null ? Math.hypot(r.hsRamp, r.vyRamp) : null;
    r.climbed = r.maxY > 2.95;
    r.status = r.climbed ? 'P' : r.maxY > 0.2 ? 'R' : 'B'; // P plateau, R still on the ramp at release, B blocked at the foot
    if (r.status === 'B') {
      const blk = fr.filter((fi) => held(fi) && fi.pos[1] < 0.2);
      r.stopX = Math.max(...blk.map((fi) => fi.pos[0]));
      r.stopGap = xf - r.stopX;
      const at = fr.filter((fi) => held(fi) && Math.abs(fi.pos[0] - r.stopX) < 0.01 && fi.pos[1] < 0.2);
      r.blockFrames = at.length;
      r.mvFlips = at.slice(1).filter((fi, k) => (fi.mv > 0.5) !== (at[k].mv > 0.5)).length;
      const k0 = fr.indexOf(at[0]);
      r.backslide = r.stopX - Math.min(...fr.slice(k0).map((fi) => fi.pos[0]));
      r.blockedGr = at.filter((fi) => fi.grounded).length / at.length;
    }
    r.hsMax = Math.max(...fr.map((fi) => fi.hs));
  } else if (/stand4/.test(tr.id)) {
    r.kind = 'stand';
    const p0 = fr[0].pos;
    r.disp = Math.hypot(r.endX - p0[0], r.endY - p0[1], fr.at(-1).pos[2] - p0[2]);
    r.slides = r.disp > 0.03;
    r.vgy0 = fr[0].extra?.vel_gravity_y;
    r.preT0 = Math.hypot(p0[0] - spawn[0], p0[1] - spawn[1]);
    r.gsin = G * Math.sin(rad(a));
    if (r.slides) {
      const k1 = fr.findIndex((fi) => fi.pos[1] <= 0.081);
      const sl = fr.slice(0, k1 + 1);
      r.tFoot = fr[k1]?.t;
      const sa = rad(a);
      const on = sl.filter((fi) => fi.pos[1] > 0.12);
      const fit = quadFit(on.map((fi) => [fi.t, (p0[1] - fi.pos[1]) / Math.sin(sa)]));
      r.acc = fit ? 2 * fit[2] : null; r.v0 = fit ? fit[1] : null;
      const lf = linFit(on.map((fi) => [fi.t, -fi.extra.vel_gravity_y])); r.vgAcc = lf ? lf[1] : null;
      // mean along-slope speed over the ramp part
      r.vMean = (p0[1] - on.at(-1).pos[1]) / Math.sin(sa) / (on.at(-1).t - on[0].t || 1);
      r.vgyFoot = fr[k1 - 1]?.extra?.vel_gravity_y;
      r.grFrac = sl.filter((fi) => fi.grounded).length / sl.length;
      const steps = sl.slice(1).map((fi, k) => Math.hypot(fi.pos[0] - sl[k].pos[0], fi.pos[1] - sl[k].pos[1]));
      const mx = Math.max(...steps);
      r.smallStepFrac = steps.filter((s) => s < 0.35 * mx).length / steps.length;
      r.afterFootHs = fr[k1 + 1]?.hs; r.afterDx = r.endX - fr[k1].pos[0];
      r.preSlideS = (-r.vgy0 - 0.2) / G; // time needed to grow |vgy| from 0.2 to its t=0 value at g
    }
  } else if (/across/.test(tr.id)) {
    r.kind = 'across';
    const hf = fr.filter((fi) => held(fi));
    r.hsWalk = Math.max(...hf.map((fi) => fi.hs));
    r.dxWalk = hf.at(-1).pos[0] - fr[0].pos[0]; r.dyWalk = hf.at(-1).pos[1] - fr[0].pos[1];
    const rel = fr[relI];
    r.dxIdle = r.endX - rel.pos[0]; r.dyIdle = r.endY - rel.pos[1];
    r.dz = fr.at(-1).pos[2] - fr[0].pos[2];
  } else if (/S-walk-down/.test(tr.id)) {
    r.kind = 'Sdown';
    const rf = fr.filter((fi) => held(fi) && onRamp(fi) && fi.grounded);
    r.hsRamp = med(rf.map((fi) => fi.hs)); r.nRamp = rf.length;
    r.fac = r.hsRamp != null ? r.hsRamp / 1.5 : null; r.facCode = factor(a, false);
    r.hsFlat = med(fr.filter((fi) => held(fi) && fi.pos[1] < 0.085 && fi.pos[0] < xf - 0.3).map((fi) => fi.hs));
    r.dxIdle = relI > 0 ? r.endX - fr[relI].pos[0] : null;
    r.ungr = fr.filter((fi) => !fi.grounded).length;
  } else if (/jump-tap/.test(tr.id)) {
    r.kind = 'jump';
    const segs = airSegments(fr);
    const seg = segs.find((s) => fr[s.i0].t > 0.25);
    r.nAir = segs.length;
    if (seg) {
      const y0 = fr[seg.i0 - 1].pos[1];
      r.rise = Math.max(...fr.slice(seg.i0, seg.i1 ?? fr.length).map((fi) => fi.pos[1])) - y0;
      r.air = seg.i1 ? fr[seg.i1].t - fr[seg.i0 - 1].t : null;
      r.landDx = seg.i1 ? fr[seg.i1].pos[0] - fr[seg.i0 - 1].pos[0] : null;
      r.landDy = seg.i1 ? fr[seg.i1].pos[1] - y0 : null;
      r.vLaunch = fr[seg.i0].extra?.vel_gravity_y;
      r.drift = seg.i1 ? r.endX - fr[seg.i1].pos[0] : null;
    }
  } else if (/-down-/.test(tr.id)) {
    r.kind = 'down';
    const v0 = gaitSpeed[gaitOf(tr.id)];
    const i0 = fr.findIndex((fi) => fi.pos[0] < 148);
    const i1 = fr.findIndex((fi, k) => k > i0 && fi.pos[1] <= 0.085);
    const seg = fr.slice(i0, i1 < 0 ? fr.length : i1 + 1);
    r.hAbove = Math.max(...seg.map((fi) => fi.pos[1] - surf(a, fi.pos[0])));
    r.grFrac = seg.filter((fi) => fi.grounded).length / seg.length;
    const air = seg.filter((fi) => !fi.grounded);
    r.leaveX = air[0]?.pos[0] ?? null;
    r.leaveDrop = air[0] ? 148 - air[0].pos[0] : null;
    r.landX = i1 > 0 ? fr[i1].pos[0] : null; r.landT = i1 > 0 ? fr[i1].t - fr[i0].t : null;
    r.landPastFoot = r.landX != null ? xf - r.landX : null;
    const rf = seg.filter((fi) => fi.grounded && onRamp(fi) && held(fi));
    r.hsRamp = med(rf.map((fi) => fi.hs)); r.nRamp = rf.length;
    r.fac = r.hsRamp != null ? r.hsRamp / v0 : null; r.facCode = factor(a, false);
    r.hsAir = air.length ? med(air.map((fi) => fi.hs)) : null;
    r.hsMax = Math.max(...seg.map((fi) => fi.hs));
    r.landVy = i1 > 0 ? fr[i1 - 1].vy : null;
    r.hsAfter = med(fr.slice(i1 + 2, i1 + 20).filter((fi) => held(fi)).map((fi) => fi.hs));
    r.jc = Math.max(...seg.map((fi) => fi.extra.jump_count));
    r.hsOverCrest = fr[i0 + 2]?.hs;
  }
  rows.push(r);
}

const by = new Map();
for (const r of rows) { if (!by.has(r.id)) by.set(r.id, []); by.get(r.id).push(r); }
const ms = (rs, key, d = 2) => {
  const v = rs.map((r) => r[key]).filter((x) => x != null && Number.isFinite(x));
  if (!v.length) return '-';
  const s = spread(v); return v.length > 1 && s.sp >= 10 ** -d ? `${r2(s.mean, d)}±${r2(s.sp / 2, d)}` : r2(s.mean, d);
};
const lowTag = (rs) => { const l = rs.filter((r) => r.low || r.drop); return l.length ? ` [${l.map((r) => `r${r.rep}${r.low ? ' LOW' : ''} drop${r.drop} max${r2(r.maxDt * 1000, 0)}ms`).join(', ')}]` : ''; };
let out = `Slopes suite, Unity traces ${TR}/slopes (${rows.length} traces). mean±half-spread over repeats; n = repeats. Speeds horizontal m/s from positions.\n`;
const sect = (title, kind, cols) => {
  out += `\n== ${title}\n${cols.map((c) => c[0]).join(' | ')}\n`;
  const ids = [...by.keys()].filter((k) => by.get(k)[0].kind === kind).sort((p, q) => by.get(p)[0].a - by.get(q)[0].a || p.localeCompare(q));
  for (const id of ids) { const rs = by.get(id); out += cols.map((c) => c[1](rs)).join(' | ') + lowTag(rs) + '\n'; }
};
const col = (h, key, d) => [h, (rs) => ms(rs, key, d)];
const idc = ['id', (rs) => rs[0].id.replace('slope-', '')], nc = ['n', (rs) => rs.length];
sect('UP (W from 3 m before the foot)', 'up', [idc, nc, ['P plateau/R on ramp at release/B blocked', (rs) => rs.map((r) => r.status).join('')],
  col('hs ramp', 'hsRamp'), col('vy ramp', 'vyRamp'), col('factor', 'fac', 3), col('code', 'facCode', 3),
  col('stop x', 'stopX', 3), col('gap to foot', 'stopGap', 3), col('blocked frames', 'blockFrames', 0), col('grounded frac blocked', 'blockedGr', 2), col('mv 0/full flips', 'mvFlips', 0), col('backslide', 'backslide', 3), col('maxY', 'maxY', 3), col('hs max', 'hsMax'), col('along-slope v', 'vAlong')]);
sect('STAND 4 s (settle 0; Unity waits for grounded before t=0)', 'stand', [idc, nc, ['slides', (rs) => rs.map((r) => (r.slides ? 'Y' : 'N')).join('')],
  col('disp', 'disp', 3), col('moved before t0', 'preT0', 3), col('vgy t0', 'vgy0'), col('pre-slide s', 'preSlideS', 2), col('t to foot', 'tFoot', 3), col('acc fit s(t)', 'acc'), col('d|vgy|/dt', 'vgAcc'), col('g sin a', 'gsin'), col('v0 fit', 'v0'), col('v mean', 'vMean'), col('vgy @foot', 'vgyFoot'), col('grounded frac', 'grFrac'), col('small-step frac', 'smallStepFrac'), col('hs after foot', 'afterFootHs'), col('dx after foot', 'afterDx', 3)]);
sect('ACROSS (walk D 0.4 s, idle 2 s)', 'across', [idc, nc, col('hs walk', 'hsWalk'), col('dz', 'dz', 3), col('dx walk', 'dxWalk', 3), col('dy walk', 'dyWalk', 3), col('dx idle', 'dxIdle', 3), col('dy idle', 'dyIdle', 3), col('gr flips', 'grFlips', 0)]);
sect('WALK DOWN the ramp (S 2 s, idle 1 s)', 'Sdown', [idc, nc, col('hs ramp', 'hsRamp'), col('n ramp frames', 'nRamp', 0), col('factor', 'fac', 3), col('code', 'facCode', 3), col('hs flat', 'hsFlat'), col('dx idle', 'dxIdle', 3), col('ungrounded frames', 'ungr', 0)]);
sect('JUMP TAP on the ramp', 'jump', [idc, nc, col('rise', 'rise', 3), col('air s', 'air', 3), col('vLaunch', 'vLaunch'), col('land dx', 'landDx', 3), col('land dy', 'landDy', 3), col('drift after', 'drift', 3), col('air segs', 'nAir', 0)]);
sect('DOWN from the plateau (W, 3.5 m run-up)', 'down', [idc, nc, col('grounded frac', 'grFrac'), col('max h above ramp', 'hAbove'), col('leave x', 'leaveX'), col('leave dx past crest', 'leaveDrop'),
  col('hs ramp gr', 'hsRamp'), col('factor', 'fac', 3), col('code', 'facCode', 3), col('hs air', 'hsAir'), col('hs max', 'hsMax'), col('land past foot', 'landPastFoot'), col('t crest->flat', 'landT', 3), col('vy land', 'landVy'), col('hs after', 'hsAfter'), col('max jc', 'jc', 0)]);
writeOut('slopes.txt', out);
writeOut('slopes.json', JSON.stringify(rows, null, 1));
console.log(out);
