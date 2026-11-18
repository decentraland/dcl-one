const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Ledge and wall: Unity (traces/geo-unity) vs a Bevy-format trace set (live traces/geo-bevy or harness
// ledge-wall/sim/<label>), one verdict per scenario and class counts.
// node ledge-wall/score.mjs <bevy root relative to tooling/locomotion-lab> <tag>  -> ledge-wall/out/score-<tag>.txt (+ verdicts-<tag>.json)
// Metrics follow scenarios-geo/analysis/cmp/{ledge,wall}.mjs (by height: Bevy's grounded flag reads true while the capsule
// grazes a vertical face). Feet y = pos.y - offset (Unity 0.08, Bevy 0). Edge x 130 (walk-offs go west).
// Verdicts (M match, D differs):
//  place     class per run S stays (dx < 5 mm, sunk < 0.2; Unity's 0.08 placement sink is a recorder artefact), H hangs
//            (stays, sunk >= 0.2), C creeps (dx >= 5 mm), F falls to the floor; M if every Bevy class is among Unity's.
//  release   outcome per run top / corner / falls; M if every Bevy outcome is among Unity's and, when Unity always falls,
//            the Bevy stop offset is within 0.3 m of Unity's range.
//  walkoff   M if every run falls (outcome); shape: landing past the edge within 0.4 m of Unity's range.
//  press     outcome per run of the first press: ground/coyote (launch <= 0.12 s, counted as one class) / air / none;
//            M if every Bevy outcome is among Unity's. height: for presses Unity always launches at once (coyote),
//            the Bevy apex within 0.1 m of Unity's range.
//  wall      with a wall (11): apex and airtime minus the client's own control run (ctl-*) within 0.15 m / 0.08 s of
//            Unity's; stop x within 0.1; along-wall speed on the ground at the wall (gZ) within 0.3 m/s, in the air
//            at the wall (aZ) within 0.3 m/s.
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
    f.vsz = p && f.dt > 0 ? (f.pos[2] - p.pos[2]) / f.dt : 0;
    f.mv = Math.hypot(f.vel?.[0] ?? 0, f.vel?.[2] ?? 0);
  }
  const m = file.match(/([^/]+)__fps(\d+)__r(\d+)\.jsonl$/);
  return { id: m[1], rep: +m[3], header, frames, unity: header.client !== 'bevy' };
}
function both(suite) {
  const U = walk(`${ROOT}/traces/geo-unity/${suite}`).map(load), B = walk(`${ROOT}/${broot}/${suite}`).map(load);
  const ids = [...new Set(U.map((t) => t.id))].sort();
  return ids.map((id) => ({ id, U: U.filter((t) => t.id === id).sort((a, b) => a.rep - b.rep), B: B.filter((t) => t.id === id).sort((a, b) => a.rep - b.rep) }));
}
const r = (x, d = 2) => (x == null || Number.isNaN(x) ? '-' : Number(x).toFixed(d));
const join = (A, d = 2) => (A.length ? A.map((x) => (typeof x === 'number' ? r(x, d) : x ?? '-')).join('/') : 'n/a');
const sub = (A, B) => B.length > 0 && A.every((x) => B.includes(x));
const within = (xs, ref, tol) => xs.every((x) => x != null && x >= Math.min(...ref) - tol && x <= Math.max(...ref) + tol);
const EDGE = 130;
const Yof = (t) => (f) => f.pos[1] - (t.unity ? 0.08 : 0);

function placement(t, drop) {
  const fr = t.frames, Y = Yof(t);
  const floor = fr.find((f) => Y(f) < 0.02);
  const dx = Math.abs(fr.at(-1).pos[0] - fr[0].pos[0]);
  const sink = drop - Math.min(...fr.map(Y));
  return { cls: floor ? 'F' : dx >= 0.005 ? 'C' : sink >= 0.2 ? 'H' : 'S', txt: floor ? `F${r(floor.t)}` : dx >= 0.005 ? `C${r(dx, 3)}` : sink >= 0.2 ? `H-${r(sink)}` : 'S', off0: EDGE - fr[0].pos[0] };
}
function release(t, top) {
  const fr = t.frames, Y = Yof(t);
  const rel = fr.find((x, i) => i > 0 && x.in.fwd === 0 && fr[i - 1].in.fwd !== 0);
  const fl = fr.at(-1), floor = fr.find((x) => Y(x) < 0.02);
  return { relOff: rel ? EDGE - rel.pos[0] : null, stopOff: EDGE - fl.pos[0], outcome: floor ? 'falls' : Y(fl) < top - 0.02 ? 'corner' : 'top', sink: top - Y(fl) };
}
function walkoff(t, top) {
  const fr = t.frames, Y = Yof(t);
  const k = fr.findIndex((f) => Y(f) < top - 0.1);
  if (k < 0) return { falls: false };
  const g = fr.findIndex((f, i) => i > k && Y(f) < 0.02);
  const air = fr.slice(k + 1, g < 0 ? fr.length : g - 1);
  return { falls: g > 0, leaveT: fr[k].t, leaveOff: EDGE - fr[k].pos[0], hsAir: air.length ? air.reduce((s, f) => s + f.hs, 0) / air.length : null, airT: g > 0 ? fr[g].t - fr[k].t : null, landX: g > 0 ? EDGE - fr[g].pos[0] : null };
}
function press(t, top) {
  const fr = t.frames, Y = Yof(t);
  const k = fr.findIndex((f) => Y(f) < top - 0.1);
  const lastTop = fr.findLastIndex((f, i) => (k < 0 || i <= k) && Y(f) > top - 0.01);
  const i = fr.findIndex((f, i) => i > 0 && f.in.jump && !fr[i - 1].in.jump);
  if (i < 0) return null;
  const f = fr[i];
  const j = fr.findIndex((q, m) => m > i && q.vy > 1);
  const dt = j >= 0 ? fr[j].t - f.t : null;
  let outcome = 'none';
  if (dt != null && dt <= 0.12) outcome = 'coyote';
  else if (dt != null && dt <= 0.4) outcome = 'air';
  const end = j >= 0 ? fr.findIndex((q, m) => m > j && q.vy < 0) : -1;
  const seg = j >= 0 ? fr.slice(j, end < 0 ? fr.length : end + 1) : [];
  return { sinceTop: lastTop >= 0 ? f.t - fr[lastTop].t : null, yBelow: top - Y(f), outcome, dt, apex: seg.length ? Math.max(...seg.map(Y)) - top : null };
}
function wallRun(t) {
  const fr = t.frames, g0 = fr[0].pos[1];
  const base = t.id.replace(/^ctl-/, '');
  const spawnX = /wall2m/.test(base) ? 148 : /wall45/.test(base) ? 145 : 146;
  const dx = spawnX - fr[0].pos[0];
  const X = (q) => q.pos[0] + dx;
  const up = fr.findIndex((q) => q.pos[1] > g0 + 0.01);
  const down = up >= 0 ? fr.findIndex((q, i) => i > up && q.pos[1] <= g0 + 0.01) : -1;
  const air = up >= 0 ? fr.slice(up, down < 0 ? fr.length : down) : [];
  const atWall = (q) => X(q) >= 149.55;
  const gW = fr.filter((q, i) => i > 0 && q.pos[1] <= g0 + 0.01 && atWall(q) && (q.in.fwd || q.in.right) && !(up >= 0 && i >= up && (down < 0 || i < down)));
  const aW = air.filter(atWall);
  const zs = (A) => (A.length > 2 ? A.slice(1).reduce((s, q) => s + Math.abs(q.vsz), 0) / (A.length - 1) : null);
  return { apex: air.length ? Math.max(...air.map((q) => q.pos[1])) - g0 : null, airT: up >= 0 && down >= 0 ? fr[down].t - fr[up - 1].t : null, stopX: Math.max(...fr.map(X)), gZ: zs(gW), aZ: zs(aW) };
}

const V = {}; // id -> { cls, v, h? }
const count = {};
const add = (cls, id, ok, extra = {}) => { V[id] = { cls, v: ok ? 'M' : 'D', ...extra }; (count[cls] ??= [0, 0])[ok ? 0 : 1]++; };
let out = `Ledge and wall: Unity (U) vs Bevy (B) from ${broot}. Rules in the header of ledge-wall/score.mjs.\n`;
const L = both('ledge'), H = both('hard-landing');

out += '\n== place (S/H/C/F; U | B)\noffset  ' + [0.3, 0.4, 0.5, 1].map((d) => `d${d}`.padEnd(30)).join('') + '\n';
const cells = {};
for (const { id, U, B } of L.filter((x) => /^edge-d/.test(x.id))) {
  const m = id.match(/edge-d([\d.]+)-o([\d.]+)/), d = +m[1];
  const pu = U.map((t) => placement(t, d)), pb = B.map((t) => placement(t, d));
  cells[`${d} ${m[2]}`] = { pu, pb };
  add('place', id, sub(pb.map((x) => x.cls), pu.map((x) => x.cls)));
}
for (const o of ['0.00', '0.05', '0.10', '0.15', '0.20', '0.25', '0.30', '0.35', '0.40']) {
  out += o.padEnd(8);
  for (const d of [0.3, 0.4, 0.5, 1]) { const c = cells[`${d} ${o}`]; out += (c ? `${c.pu.map((x) => x.cls).join(' ')} | ${c.pb.map((x) => x.txt).join(' ')} ${V[`edge-d${d}-o${o}-stand4`]?.v ?? ''}` : '-').padEnd(30); }
  out += '\n';
}

out += '\n== release: off@rel, stop off, sink, outcome\n';
for (const { id, U, B } of L.filter((x) => /release/.test(x.id))) {
  const top = +id.match(/-h([\d.]+)-/)[1];
  const RU = U.map((t) => release(t, top)), RB = B.map((t) => release(t, top));
  let ok = sub(RB.map((x) => x.outcome), RU.map((x) => x.outcome));
  if (ok && RU.every((x) => x.outcome === 'falls')) ok = within(RB.map((x) => x.stopOff), RU.map((x) => x.stopOff), 0.3);
  add('release', id, ok);
  for (const [c, R] of [['U', RU], ['B', RB]]) out += `${(c === 'U' ? id : '').padEnd(38)}${c}  ${join(R.map((x) => x.relOff), 3).padEnd(14)} ${join(R.map((x) => x.stopOff), 3).padEnd(14)} ${join(R.map((x) => x.sink), 3).padEnd(13)} ${R.map((x) => x.outcome).join('/')}${c === 'B' ? '  ' + V[id].v : ''}\n`;
}

out += '\n== walkoff: leave t, leave off, air hs, airtime, land past edge\n';
const hsR = { U: {}, B: {} }, landErr = [];
for (const { id, U, B } of [...L, ...H].filter((x) => /walkoff(-hold)?$/.test(x.id) && !/dj-/.test(x.id))) {
  const top = +id.match(/-h([\d.]+)-/)[1];
  const RU = U.map((t) => walkoff(t, top)), RB = B.map((t) => walkoff(t, top));
  add('walkoff', id, RB.length > 0 && RB.every((x) => x.falls), { shape: within(RB.map((x) => x.landX), RU.map((x) => x.landX), 0.4) });
  if (!V[id].shape) count.walkoffShapeD = (count.walkoffShapeD ?? 0) + 1;
  const g = id.match(/-(walk|jog|run)-/)[1];
  for (const [c, R] of [['U', RU], ['B', RB]]) for (const x of R) if (x.hsAir != null) (hsR[c][g] ??= []).push(x.hsAir);
  const ul = RU.map((x) => x.landX).filter((x) => x != null);
  for (const x of RB) if (x.landX != null && ul.length) landErr.push(Math.max(0, Math.min(...ul) - x.landX, x.landX - Math.max(...ul)));
  for (const [c, R] of [['U', RU], ['B', RB]]) out += `${(c === 'U' ? id : '').padEnd(38)}${c}  ${join(R.map((x) => x.leaveT)).padEnd(12)} ${join(R.map((x) => x.leaveOff), 3).padEnd(14)} ${join(R.map((x) => x.hsAir)).padEnd(12)} ${join(R.map((x) => x.airT), 3).padEnd(13)} ${join(R.map((x) => x.landX))}${c === 'B' ? '  ' + V[id].v + (V[id].shape ? '' : ' shape-D') : ''}\n`;
}

out += '\n== press: since top, y below, outcome, launch after, apex (h: height verdict for presses Unity always takes at once)\n';
for (const { id, U, B } of L.filter((x) => /coyote|dj-ledge-press|airjump/.test(x.id))) {
  const top = /dj-/.test(id) ? 4.7 : +id.match(/-h([\d.]+)-/)[1];
  const RU = U.map((t) => press(t, top)).filter(Boolean), RB = B.map((t) => press(t, top)).filter(Boolean);
  const extra = {};
  if (RU.every((x) => x.outcome === 'coyote' && x.yBelow < 0.1)) {
    extra.h = within(RB.map((x) => x.apex), RU.map((x) => x.apex), 0.1) ? 'M' : 'D';
    (count.height ??= [0, 0])[extra.h === 'M' ? 0 : 1]++;
  }
  add('press', id, sub(RB.map((x) => x.outcome), RU.map((x) => x.outcome)), extra);
  for (const [c, R] of [['U', RU], ['B', RB]]) out += `${(c === 'U' ? id : '').padEnd(32)}${c}  ${join(R.map((x) => x.sinceTop), 3).padEnd(14)} ${join(R.map((x) => x.yBelow)).padEnd(11)} ${R.map((x) => x.outcome).join('/').padEnd(14)} ${join(R.map((x) => x.dt)).padEnd(10)} ${join(R.map((x) => x.apex))}${c === 'B' ? '  ' + V[id].v + (extra.h ? ' h' + extra.h : '') : ''}\n`;
}

out += '\n== wall: apex, air s, stop x, gZ, aZ (with a wall: wall - own control)\n';
const W = both('wall');
const wr = Object.fromEntries(W.map(({ id, U, B }) => [id, { U: U.map(wallRun), B: B.map(wallRun) }]));
const mean = (A) => { const a = A.filter((x) => x != null); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };
for (const { id } of W) {
  const { U: RU, B: RB } = wr[id];
  if (!/^ctl-/.test(id)) {
    const c = wr['ctl-' + id];
    const dA = (R, C) => R.map((x) => (x.apex == null ? null : x.apex - mean(C.map((y) => y.apex))));
    const dT = (R, C) => R.map((x) => (x.airT == null ? null : x.airT - mean(C.map((y) => y.airT))));
    let ok = true;
    const ua = dA(RU, c.U), ba = dA(RB, c.B);
    if (ua.some((x) => x != null)) ok &&= within(ba, ua, 0.15) && within(dT(RB, c.B), dT(RU, c.U), 0.08);
    ok &&= within(RB.map((x) => x.stopX), RU.map((x) => x.stopX), 0.1);
    if (RU.some((x) => x.gZ != null)) ok &&= within(RB.map((x) => x.gZ), RU.map((x) => x.gZ), 0.3);
    if (RU.some((x) => x.aZ != null && x.aZ > 0.05)) ok &&= within(RB.map((x) => x.aZ), RU.map((x) => x.aZ), 0.3);
    add('wall', id, ok);
  }
  for (const [c, R] of [['U', RU], ['B', RB]]) out += `${(c === 'U' ? id : '').padEnd(28)}${c}  ${join(R.map((x) => x.apex)).padEnd(11)} ${join(R.map((x) => x.airT), 3).padEnd(13)} ${join(R.map((x) => x.stopX), 3).padEnd(16)} ${join(R.map((x) => x.gZ)).padEnd(11)} ${join(R.map((x) => x.aZ))}${c === 'B' && V[id] ? '  ' + V[id].v : ''}\n`;
}

let sum = '\n== counts (match / total)\n';
for (const k of ['place', 'release', 'walkoff', 'press', 'height', 'wall']) if (count[k]) sum += `${k.padEnd(8)} ${count[k][0]} / ${count[k][0] + count[k][1]}\n`;
sum += `walkoff shape differs: ${count.walkoffShapeD ?? 0}; landing outside Unity's range by max ${Math.max(...landErr).toFixed(2)} m\n`;
for (const g of ['walk', 'jog', 'run']) sum += `walkoff air hs ${g}: U ${Math.min(...hsR.U[g]).toFixed(2)}-${Math.max(...hsR.U[g]).toFixed(2)}, B ${Math.min(...hsR.B[g]).toFixed(2)}-${Math.max(...hsR.B[g]).toFixed(2)}\n`;
out += sum;
fs.mkdirSync(`${ROOT}/ledge-wall/out`, { recursive: true });
fs.writeFileSync(`${ROOT}/glider/results/rec/ledgewall-score-${tag}.txt`, out);
fs.writeFileSync(`${ROOT}/glider/results/rec/ledgewall-verdicts-${tag}.json`, JSON.stringify(V, null, 1));
console.log(sum.trim());
