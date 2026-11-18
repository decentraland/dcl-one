const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Stairs and slopes: Unity (traces/geo-unity) vs a Bevy-format trace set (live traces/geo-bevy or harness
// stairs-slopes/sim/<label>), one verdict per scenario and class counts.
// node stairs-slopes/score.mjs <bevy root relative to tooling/locomotion-lab> <tag>   -> stairs-slopes/out/score-<tag>.txt
// Metrics: scenarios-geo/analysis/stairs.mjs (stairs rows) and cmp/slopes.mjs (slopes run()), copied here so they can
// read any trace root. Verdict rules (match = M, differs = D):
//  stairs up      climbs/blocked as Unity; climbing jog/run: mean hs on the stairs within 10 % of Unity and min hs at
//                 least 60 % of Unity's; walk: mean hs within 0.2 m/s.
//  stairs down    class per run: fly (longest air >= 0.25 s, floor first touched west of x 129), hop (>= 3 air segments of >= 0.05 s), stick (else); the
//                 Bevy classes must be among Unity's; hop/hop also needs the longest air within x0.5..2 of Unity's.
//  slopes up      status P/R/B as Unity; climbing ramps: hs factor within 0.04.
//  stand4         slides as Unity.
//  down (plateau) <= 46: on the ramp (contact >= 0.9) as Unity and factor within 0.04; >= 47 walk: crest -> track
//                 within 0.2 s of Unity; jog/run: lands >= 2 m past the foot as Unity (ballistic) or not.
//  S walk down    factor within 0.04.   across: hs within 0.1, downslope drift < 0.05.   jump: apex within 0.2 m.
import fs from 'node:fs';
import path from 'node:path';
const ROOT = LAB;
const [broot, tag] = process.argv.slice(2);
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name.startsWith('_') ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.jsonl') ? [path.join(d, e.name).split(path.sep).join('/')] : [])) : []);
function load(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const header = lines.find((l) => l.type === 'header');
  const frames = lines.filter((l) => l.type === 'frame');
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i], p = frames[i - 1];
    f.hs = p && f.dt > 0 ? Math.hypot(f.pos[0] - p.pos[0], f.pos[2] - p.pos[2]) / f.dt : 0;
    f.vy = p && f.dt > 0 ? (f.pos[1] - p.pos[1]) / f.dt : 0;
  }
  const m = file.match(/([^/]+)__fps(\d+)__r(\d+)\.jsonl$/);
  return { id: m[1], rep: +m[3], header, frames };
}
const r = (x, d = 2) => (x == null || Number.isNaN(x) ? '-' : Number(x).toFixed(d));
const join = (A, k, d = 2) => A.map((x) => r(x[k], d)).join('/');
const mean = (A) => A.reduce((a, b) => a + b, 0) / A.length;

// ------------------------------------------------------------------ stairs rows (scenarios-geo/analysis/stairs.mjs)
function stairRow(t) {
  const m = t.id.match(/r([\d.]+)-(up|down)-(walk|jog|run)/);
  const rr = +m[1], dir = m[2], gait = m[3];
  const fr = t.frames;
  const OFF = fr[0].pos[1] - (dir === 'down' ? 6 * rr : 0);
  const rel = fr.find((x, i) => i > 0 && x.in.fwd === 0 && fr[i - 1].in.fwd !== 0) ?? fr[fr.length - 1];
  const segs = [];
  let s0 = null;
  for (let i = 1; i < fr.length; i++) {
    if (!fr[i].grounded && fr[i - 1].grounded) s0 = i;
    if (fr[i].grounded && !fr[i - 1].grounded && s0 != null) { segs.push({ dur: fr[i].t - fr[s0].t }); s0 = null; }
  }
  const row = { rr, dir, gait, rep: t.rep, segs: segs.length, maxAir: Math.max(0, ...segs.map((s) => s.dur)), hops: segs.filter((s) => s.dur >= 0.05).length };
  if (dir === 'up') {
    const top = 6 * rr, fl = fr[fr.length - 1], maxX = Math.max(...fr.map((x) => x.pos[0]));
    row.climbed = fl.pos[1] - OFF > top - 0.05;
    row.blocked = maxX < 130.2;
    row.out = row.climbed ? 'Y' : row.blocked ? 'N' : 'R';
    const i0 = fr.findIndex((x) => x.pos[0] >= 129.7);
    let i1 = fr.findIndex((x) => x.pos[0] >= 132.5);
    if (i1 < 0 || fr[i1].t > rel.t) i1 = fr.indexOf(rel);
    row.hs = i0 > 0 && i1 > i0 ? (fr[i1].pos[0] - fr[i0].pos[0]) / (fr[i1].t - fr[i0].t) : null;
    row.minHs = i0 > 0 && i1 > i0 ? Math.min(...fr.slice(i0 + 1, i1 + 1).map((x) => x.hs)) : null;
    row.relY = rel.pos[1] - OFF;
    // frames per riser
    row.rises = [];
    for (let s = 0; s < 6; s++) {
      const a = fr.findIndex((x) => x.pos[1] - OFF > s * rr + 0.005), b = fr.findIndex((x) => x.pos[1] - OFF >= (s + 1) * rr - 0.005);
      if (a < 0 || b < 0) break;
      row.rises.push(b - a + 1);
    }
  } else {
    const i0 = fr.findIndex((x) => x.pos[0] <= 132.5), i1 = fr.findIndex((x) => x.pos[0] <= 130);
    row.hs = i0 > 0 && i1 > i0 ? (fr[i0].pos[0] - fr[i1].pos[0]) / (fr[i1].t - fr[i0].t) : null;
    row.floorX = fr.find((x) => x.pos[1] - OFF < 0.01)?.pos[0] ?? null;
    // fly: one flight over the stairs (longest air >= 0.25 s and the floor first touched > 1 m past the foot x 130)
    row.cls = row.maxAir >= 0.25 && row.floorX != null && row.floorX < 129 ? 'fly' : row.hops >= 3 ? 'hop' : 'stick';
  }
  return row;
}

// ------------------------------------------------------------------ slopes (scenarios-geo/analysis/cmp/slopes.mjs run())
const rad = (d) => (d * Math.PI) / 180;
const foot = (a) => 148 - 3 / Math.tan(rad(a));
const surf = (a, x) => (x < foot(a) ? 0 : x <= 148 ? 3 - (148 - x) * Math.tan(rad(a)) : 3);
const med = (A) => { const s = A.filter((x) => x != null && !Number.isNaN(x)).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : null; };
const gaitSpeed = { walk: 1.5, jog: 8, run: 10 };
const gaitOf = (id) => (/walk/.test(id) ? 'walk' : /jog/.test(id) ? 'jog' : /run/.test(id) ? 'run' : null);
const held = (f) => f.in.fwd !== 0 || f.in.right !== 0;
function slopeRow(t) {
  const a = +t.id.match(/slope-a(\d+)/)[1];
  const fr = t.frames;
  const yoff = t.header.client === 'bevy' ? 0 : 0.08;
  const Y = (f) => f.pos[1] - yoff;
  const xf = foot(a);
  const cont = 0.3 * (1 / Math.cos(rad(a)) - 1) + 0.05;
  const hAbove = (f) => Y(f) - surf(a, f.pos[0]);
  const onRampX = (f) => f.pos[0] > xf + 0.3 && f.pos[0] < 147.7;
  const o = { a, gait: gaitOf(t.id) };
  if (/-up-/.test(t.id)) {
    o.kind = 'up';
    const v0 = gaitSpeed[o.gait];
    const maxY = Math.max(...fr.map(Y));
    o.status = maxY > 2.95 ? 'P' : maxY > 0.2 ? 'R' : 'B';
    const rf = fr.filter((f) => held(f) && onRampX(f) && hAbove(f) < cont);
    o.hs = med(rf.map((f) => f.hs)); o.fac = o.hs != null ? o.hs / v0 : null; o.maxY = maxY;
  } else if (/stand4/.test(t.id)) {
    o.kind = 'stand';
    const f0 = fr[0], fl = fr.at(-1);
    o.disp = Math.hypot(fl.pos[0] - f0.pos[0], Y(fl) - Y(f0));
    o.slides = o.disp > 0.05 ? 'Y' : 'N';
  } else if (/-down-/.test(t.id) && !/S-walk/.test(t.id)) {
    o.kind = 'down';
    const v0 = gaitSpeed[o.gait];
    const i0 = fr.findIndex((f) => f.pos[0] < 148);
    const i1 = fr.findIndex((f, i) => i > i0 && Y(f) < 0.01);
    const seg = i0 >= 0 ? fr.slice(i0, i1 < 0 ? fr.length : i1) : [];
    o.contact = seg.length ? seg.filter((f) => hAbove(f) < cont).length / seg.length : null;
    o.maxAbove = seg.length ? Math.max(...seg.map(hAbove)) : null;
    o.landPast = i1 >= 0 ? xf - fr[i1].pos[0] : null;
    o.crest = i1 >= 0 && i0 >= 0 ? fr[i1].t - fr[i0].t : null;
    const rf = seg.filter((f) => onRampX(f) && hAbove(f) < cont && held(f));
    o.hs = med(rf.map((f) => f.hs)); o.fac = o.hs != null ? o.hs / v0 : null;
  } else if (/S-walk-down/.test(t.id)) {
    o.kind = 'S';
    const rf = fr.filter((f) => held(f) && onRampX(f) && hAbove(f) < cont);
    o.hs = med(rf.map((f) => f.hs)); o.fac = o.hs != null ? o.hs / 1.5 : null;
  } else if (/across/.test(t.id)) {
    o.kind = 'across';
    o.hs = med(fr.filter(held).slice(5).map((f) => f.hs));
    o.dxDown = Math.abs(fr.at(-1).pos[0] - fr[0].pos[0]);
  } else if (/jump/.test(t.id)) {
    o.kind = 'jump';
    const g0 = Y(fr[0]);
    o.apex = Math.max(...fr.map(Y)) - g0;
  }
  return o;
}

// ------------------------------------------------------------------ verdicts
const near = (A, B, k, tol) => A.every((x) => x[k] != null) && B.every((x) => x[k] != null) && Math.abs(mean(A.map((x) => x[k])) - mean(B.map((x) => x[k]))) <= tol;
function stairVerdict(U, B) {
  const g = U[0].gait;
  if (U[0].dir === 'up') {
    const uo = new Set(U.map((x) => (x.blocked ? 'N' : 'Y'))), bo = B.map((x) => (x.blocked ? 'N' : x.climbed ? 'Y' : 'R'));
    if (!bo.every((o) => uo.has(o))) return 'D';
    if (uo.has('N')) return 'M';
    if (g === 'walk') return near(U, B, 'hs', 0.2) ? 'M' : 'D';
    const uh = mean(U.map((x) => x.hs)), bh = mean(B.map((x) => x.hs)), um = mean(U.map((x) => x.minHs)), bm = mean(B.map((x) => x.minHs));
    return Math.abs(bh - uh) <= 0.1 * uh && bm >= 0.6 * um ? 'M' : 'D';
  }
  const uc = new Set(U.map((x) => x.cls));
  if (!B.every((x) => uc.has(x.cls))) return 'D';
  if (B.every((x) => x.cls === 'hop') && [...uc].every((c) => c === 'hop')) {
    const k = mean(B.map((x) => x.maxAir)) / mean(U.map((x) => x.maxAir));
    return k >= 0.5 && k <= 2 ? 'M' : 'D';
  }
  return 'M';
}
function slopeVerdict(U, B) {
  const o = U[0];
  switch (o.kind) {
    case 'up': {
      const us = new Set(U.map((x) => x.status));
      if (!B.every((x) => us.has(x.status))) return 'D';
      return o.a <= 46 ? (near(U, B, 'fac', 0.04) ? 'M' : 'D') : 'M';
    }
    case 'stand': return B.every((x) => U.some((u) => u.slides === x.slides)) ? 'M' : 'D';
    case 'down': {
      if (o.a <= 46) { const uc = new Set(U.map((x) => x.contact >= 0.9)); return B.every((x) => uc.has(x.contact >= 0.9)) && near(U, B, 'fac', 0.04) ? 'M' : 'D'; }
      if (o.gait === 'walk') return near(U, B, 'crest', 0.2) ? 'M' : 'D';
      const ub = new Set(U.map((x) => (x.landPast ?? 0) >= 2));
      return B.every((x) => ub.has((x.landPast ?? 0) >= 2)) ? 'M' : 'D';
    }
    case 'S': return near(U, B, 'fac', 0.04) ? 'M' : 'D';
    case 'across': return near(U, B, 'hs', 0.1) && B.every((x) => x.dxDown < 0.05) ? 'M' : 'D';
    case 'jump': return near(U, B, 'apex', 0.2) ? 'M' : 'D';
  }
}

function group(root, suite) {
  const m = new Map();
  for (const f of walk(path.join(root, suite))) { const t = load(f); if (!m.has(t.id)) m.set(t.id, []); m.get(t.id).push(t); }
  for (const A of m.values()) A.sort((a, b) => a.rep - b.rep);
  return m;
}
let out = `Unity vs ${broot} (${tag})\n`;
const counts = {};
const add = (cls, v) => { counts[cls] ??= { M: 0, D: 0 }; counts[cls][v]++; };
const verdicts = {};

// stairs
{
  const U = group(path.join(ROOT, 'traces/geo-unity'), 'stairs'), B = group(path.join(ROOT, broot), 'stairs');
  const ids = [...U.keys()].sort((a, b) => { const p = (s) => { const m = s.match(/r([\d.]+)-(up|down)-(walk|jog|run)/); return [m[2], +m[1], { walk: 0, jog: 1, run: 2 }[m[3]]]; }; const [x, y] = [p(a), p(b)]; return x[0].localeCompare(y[0]) || x[1] - y[1] || x[2] - y[2]; });
  out += '\n== STAIRS UP: out (Y top, R climbing at release, N blocked) | mean hs on stairs | min hs | frames per riser r1\nscenario                 v  U out  B out  U hs        B hs        U min       B min       U frames      B frames\n';
  let downHdr = false;
  for (const id of ids) {
    const ur = U.get(id).map(stairRow), br = (B.get(id) ?? []).map(stairRow);
    if (!br.length) continue;
    const v = stairVerdict(ur, br);
    verdicts[id] = v;
    add(`stairs ${ur[0].dir} ${ur[0].gait === 'walk' ? 'walk' : 'jog/run'}`, v);
    if (ur[0].dir === 'up') {
      out += `${id.padEnd(24)} ${v}  ${ur.map((x) => x.out).join('/').padEnd(5)}  ${br.map((x) => x.out).join('/').padEnd(5)}  ${join(ur, 'hs').padEnd(10)}  ${join(br, 'hs').padEnd(10)}  ${join(ur, 'minHs').padEnd(10)}  ${join(br, 'minHs').padEnd(10)}  ${ur[0].rises.join(',').padEnd(13)} ${br[0].rises.join(',')}\n`;
    } else {
      if (!downHdr) { out += '\n== STAIRS DOWN: class (fly/hop/stick) | air segments | longest air s | floor x | mean hs x 132.5 -> 130\nscenario                 v  U class      B class      U segs B segs U air        B air        U floor        B floor        U hs        B hs\n'; downHdr = true; }
      out += `${id.padEnd(24)} ${v}  ${ur.map((x) => x.cls).join('/').padEnd(11)}  ${br.map((x) => x.cls).join('/').padEnd(11)}  ${ur.map((x) => x.segs).join('/').padEnd(5)}  ${br.map((x) => x.segs).join('/').padEnd(5)}  ${join(ur, 'maxAir').padEnd(11)}  ${join(br, 'maxAir').padEnd(11)}  ${join(ur, 'floorX').padEnd(13)}  ${join(br, 'floorX').padEnd(13)}  ${join(ur, 'hs').padEnd(10)}  ${join(br, 'hs')}\n`;
    }
  }
}
// slopes
{
  const U = group(path.join(ROOT, 'traces/geo-unity'), 'slopes'), B = group(path.join(ROOT, broot), 'slopes');
  const kinds = [['up', 'SLOPES UP: status P/R/B | hs factor', (A) => `${A.map((x) => x.status).join('/')} ${join(A, 'fac', 3)}`],
    ['stand', 'STAND 4 s: slides | displacement', (A) => `${A.map((x) => x.slides).join('/')} ${join(A, 'disp')}`],
    ['down', 'DOWN from the plateau: contact frac | factor | land past foot | crest->track s', (A) => `${join(A, 'contact')} ${join(A, 'fac', 3)} ${join(A, 'landPast')} ${join(A, 'crest')}`],
    ['S', 'S walk down: factor', (A) => join(A, 'fac', 3)], ['across', 'ACROSS: hs | drift', (A) => `${join(A, 'hs')} ${join(A, 'dxDown', 3)}`], ['jump', 'JUMP: apex', (A) => join(A, 'apex')]];
  const rows = [...U.keys()].map((id) => ({ id, U: U.get(id).map(slopeRow), B: (B.get(id) ?? []).map(slopeRow) })).filter((x) => x.B.length);
  for (const [k, title, fmt] of kinds) {
    out += `\n== ${title}\n`;
    for (const R of rows.filter((x) => x.U[0].kind === k).sort((p, q) => p.U[0].a - q.U[0].a || p.id.localeCompare(q.id))) {
      const v = slopeVerdict(R.U, R.B);
      verdicts[R.id] = v;
      const steep = R.U[0].a >= 47 ? '>=47' : '<=46';
      add(`slopes ${k} ${steep}`, v);
      out += `${R.id.padEnd(26)} ${v}  U ${fmt(R.U).padEnd(44)} B ${fmt(R.B)}\n`;
    }
  }
}
out += '\n== COUNTS (match / total)\n';
let tm = 0, tt = 0;
for (const [k, c] of Object.entries(counts)) { out += `${k.padEnd(26)} ${c.M}/${c.M + c.D}\n`; tm += c.M; tt += c.M + c.D; }
out += `${'total'.padEnd(26)} ${tm}/${tt}\n`;
fs.mkdirSync(`${ROOT}/stairs-slopes/out`, { recursive: true });
fs.writeFileSync(`${ROOT}/stairs-slopes/out/score-${tag}.txt`, out);
fs.writeFileSync(`${ROOT}/stairs-slopes/out/verdicts-${tag}.json`, JSON.stringify(verdicts, null, 1));
console.log(out);
