// Wall suite: wall runs vs their open-ground ctl- twins. Wall face (west) x 150, contact centre ~149.62.
// Per run: contact t (centre x >= 149.55 first), max x, jump press/takeoff/apex/land, apex above the ground,
// air time, x at take-off, vertical speed while touching the wall, along-wall (z) speed from pos on the ground and in
// the air (45 deg runs), MoveVelocity while pressed against the wall.
import { TR, walk, load, r2, writeOut, ms } from './lib.mjs';
const OFF = 0.08;
const res = [];
for (const f of walk(`${TR}/wall`)) {
  const t = load(f);
  const fr = t.frames;
  const ctl = t.id.startsWith('ctl-');
  const x0 = fr[0].pos[0];
  // control runs: shift x so the "wall" sits at the same distance as in the twin (spawn x146 / x148 / diag 145)
  const base = t.id.replace(/^ctl-/, '');
  const spawnX = /wall2m/.test(base) ? 148 : /wall45/.test(base) ? 145 : 146;
  const dx = spawnX - x0;
  const X = (q) => q.pos[0] + dx;
  const contactF = fr.find((q) => X(q) >= 149.55);
  const press = fr.find((q, i) => i > 0 && q.in.jump && !fr[i - 1].in.jump);
  const take = fr.find((q, i) => i > 0 && !q.grounded && fr[i - 1].grounded);
  const land = take ? fr.find((q, i) => i > take.i && q.grounded) : null;
  const air = take ? fr.slice(take.i, land ? land.i : fr.length) : [];
  const apexF = air.reduce((a, q) => (q.pos[1] > a.pos[1] ? q : a), air[0] ?? fr[0]);
  // in-air contact frames (wall runs): centre at the wall while airborne
  const airContact = air.filter((q) => X(q) >= 149.55);
  const gContact = fr.filter((q) => q.grounded && X(q) >= 149.55 && (q.in.fwd || q.in.right));
  const zSpeed = (A) => (A.length > 2 ? A.slice(1).reduce((s, q) => s + Math.abs(q.vsz), 0) / (A.length - 1) : null);
  const xSpeed = (A) => (A.length > 2 ? A.slice(1).reduce((s, q) => s + q.vsx, 0) / (A.length - 1) : null);
  const mvMean = (A) => (A.length ? A.reduce((s, q) => s + q.mv, 0) / A.length : null);
  // fall after the apex: mean vy from pos over the descending part, and vgy at landing
  const desc = air.filter((q) => q.t > apexF.t);
  res.push({
    id: t.id, base, ctl, rep: t.rep,
    contactT: contactF?.t ?? null, maxX: Math.max(...fr.map(X)),
    pressT: press?.t ?? null, takeT: take?.t ?? null, takeX: take ? X(take) : null, takeHs: take ? fr[take.i - 1].hs : null,
    apex: take ? apexF.pos[1] - OFF : null, apexT: take ? apexF.t - take.t : null, landT: land?.t ?? null, airT: take && land ? land.t - take.t : null,
    airContactN: airContact.length, airN: air.length, airZ: zSpeed(airContact.length ? airContact : air), airX: xSpeed(air),
    gZ: zSpeed(gContact), gMv: mvMean(gContact), gN: gContact.length,
    gMvSeq: gContact.slice(0, 12).map((q) => q.mv.toFixed(1)).join(' '),
    vgyLand: land ? fr[land.i - 1].extra.vel_gravity_y : null, descVy: desc.length > 2 ? (desc[desc.length - 1].pos[1] - desc[0].pos[1]) / (desc[desc.length - 1].t - desc[0].t) : null,
  });
}
let out = 'Wall runs (W/A pushed into the wall face x 150; contact centre ~149.62) and the open-ground ctl- twins.\n';
out += 'x columns: ctl runs shifted to the same spawn distance. apex = max y above the ground. airZ/gZ = |dz/dt| from pos (along the wall).\n\n';
out += 'run                          contact t  max x    press  takeoff  take x   take hs  apex m  apex t  land t  air t   airborne@wall  air along-wall  ground along-wall  ground MoveVel mean (seq)              vgy land\n';
for (const r of res.sort((a, b) => a.base.localeCompare(b.base) || a.ctl - b.ctl || a.rep - b.rep)) {
  out += `${(r.id + ' r' + r.rep).padEnd(29)}${r2(r.contactT).padStart(7)}  ${r2(r.maxX, 3).padStart(7)}  ${r2(r.pressT).padStart(5)}  ${r2(r.takeT).padStart(6)}  ${r2(r.takeX).padStart(7)}  ${r2(r.takeHs).padStart(6)}  ${r2(r.apex).padStart(6)}  ${r2(r.apexT).padStart(5)}  ${r2(r.landT).padStart(6)}  ${r2(r.airT, 3).padStart(5)}  ${(r.airContactN + '/' + r.airN).padStart(12)}  ${r2(r.airZ).padStart(13)}  ${r2(r.gZ).padStart(16)}   ${(r2(r.gMv) + ' (' + r.gMvSeq + ')').padEnd(38)}  ${r2(r.vgyLand, 1)}\n`;
}
// pairs: wall vs control, mean over repeats
out += '\n== wall vs control (mean±half-spread over 2 repeats)\n';
out += 'scenario                 apex wall    apex ctl     d apex   air t wall    air t ctl    takeoff t wall/ctl     contact t\n';
const bases = [...new Set(res.filter((r) => !r.ctl).map((r) => r.base))];
for (const b of bases) {
  const W = res.filter((r) => r.base === b && !r.ctl), C = res.filter((r) => r.base === b && r.ctl);
  const a = (R, k, d = 2) => ms(R.map((x) => x[k]), d);
  const mw = W.reduce((s, x) => s + (x.apex ?? 0), 0) / W.length, mc = C.reduce((s, x) => s + (x.apex ?? 0), 0) / C.length;
  out += `${b.padEnd(24)} ${a(W, 'apex').padEnd(12)} ${a(C, 'apex').padEnd(12)} ${r2(mw - mc).padStart(6)}   ${a(W, 'airT', 3).padEnd(13)} ${a(C, 'airT', 3).padEnd(12)} ${(a(W, 'takeT') + ' / ' + a(C, 'takeT')).padEnd(22)} ${a(W, 'contactT')}\n`;
}
writeOut('wall.txt', out);
console.log(out);
