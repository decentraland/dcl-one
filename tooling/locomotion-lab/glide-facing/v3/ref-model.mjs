const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// The reference client's glide, re-implemented from its source, driven by the keys and camera of a recorded glide:
// 50 Hz physics (axis speeds with sign flip, move toward the clamped target at the air acceleration, quadratic drag,
// glide speed 6), facing per frame = rotation blend toward the move velocity's heading with t = 10 * dt, while keys
// are held. Starts at the trace's first gliding frame with its velocity and yaw.
//   node ref-model.mjs <run> [glide# ...]
import fs from 'node:fs';
const run = process.argv[2];
const pick = process.argv.slice(3).map(Number);
const T = fs.readFileSync(`${LAB}/night/feel/out/${run}/play.jsonl`, 'utf8').split('\n')
  .filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
const R = Math.PI / 180;
const mt = (c, t, m) => (Math.abs(t - c) <= m ? t : c + Math.sign(t - c) * m);
const curve = (w) => { const x = Math.min(1, Math.max(0, (w - 0.1) / 0.8)); return x * x * (3 - 2 * x); };
const sgn = (v) => (v > 0.5 ? 1 : v < -0.5 ? -1 : 0);
const wins = [];
for (let i = 1; i < T.length; i++) if (T[i].extra.locomotion.glide === 'gliding' && T[i - 1].extra.locomotion.glide !== 'gliding') {
  let k = i; while (k < T.length - 1 && T[k].extra.locomotion.glide === 'gliding') k++;
  wins.push([i, k]);
}
const H = 0.02, LIMIT = 6, DRAG = 0.2;
wins.forEach(([i0, i1], gi) => {
  if (i1 - i0 < 60 || (pick.length && !pick.includes(gi))) return;
  let vx = T[i0].vel[0], vz = T[i0].vel[2], yaw = T[i0].yaw_avatar, look = null;
  // axis speeds in the camera frame of the first frame
  const c0 = T[i0].extra.cam.yaw * R;
  let ax = vx * Math.cos(c0) - vz * Math.sin(c0), az = vx * Math.sin(c0) + vz * Math.cos(c0), w = 1, acc = 0;
  let inp = T[i0 - 1].in, cam = T[i0 - 1].extra.cam.yaw;
  const yv = [], yk = []; let revs = 0, pd = 0, maxStep = 0, turnYaw = 0, turnVel = 0, prevH = null, rates = [];
  for (let i = i0; i <= i1; i++) {
    const f = T[i];
    acc += f.dt;
    const x = sgn(inp.right), z = sgn(inp.fwd), n = Math.hypot(x, z) || 1;
    const fx = Math.sin(cam * R), fz = Math.cos(cam * R), rx = Math.cos(cam * R), rz = -Math.sin(cam * R);
    while (acc >= H) {
      acc -= H;
      const xa = LIMIT * x / n, za = LIMIT * z / n;
      w = mt(w, x || z ? 1 : 0, H / 0.5);
      const a = 15 + 5 * curve(w);
      ax = x ? mt(Math.sign(xa) * Math.abs(ax), xa, a * H) : 0;
      az = z ? mt(Math.sign(za) * Math.abs(az), za, a * H) : 0;
      let tx = fx * az + rx * ax, tz = fz * az + rz * ax;
      const tl = Math.hypot(tx, tz); if (tl > LIMIT) { tx *= LIMIT / tl; tz *= LIMIT / tl; }
      const dx = tx - vx, dz = tz - vz, dl = Math.hypot(dx, dz);
      if (dl <= a * H) { vx = tx; vz = tz; } else { vx += dx / dl * a * H; vz += dz / dl * a * H; }
      const sp = Math.hypot(vx, vz); vx -= DRAG * sp * vx * H; vz -= DRAG * sp * vz * H;
      if ((x || z) && Math.hypot(vx, vz) > 1e-6) look = Math.atan2(vx, vz) / R;
    }
    // presentation: rotation blend toward the look direction
    const prev = yaw;
    if (look !== null) {
      const t = Math.min(1, 10 * f.dt), half = wrap(look - yaw) * R / 2;
      yaw = wrap(yaw + 2 * Math.atan2(t * Math.sin(half), 1 - t + t * Math.cos(half)) / R);
    }
    const d = wrap(yaw - prev); turnYaw += d; maxStep = Math.max(maxStep, Math.abs(d));
    if (Math.abs(d) > 0.5) { if (pd && Math.sign(d) !== Math.sign(pd)) revs++; pd = d; }
    const h = Math.atan2(vx, vz) / R, sp = Math.hypot(vx, vz);
    if (sp > 0.5) { yv.push(Math.abs(wrap(yaw - h))); if (prevH !== null) { turnVel += wrap(h - prevH); rates.push(Math.abs(wrap(h - prevH)) / f.dt); } prevH = h; }
    inp = f.in; cam = f.extra.cam.yaw;
    const k = inp.fwd || inp.right ? cam + Math.atan2(sgn(inp.right), sgn(inp.fwd)) / R : null;
    if (k !== null) yk.push(Math.abs(wrap(yaw - k)));
  }
  const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  const q = (a, p) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
  console.log(`${run} glide #${gi} ${T[i0].t.toFixed(2)}-${T[i1].t.toFixed(2)} ref | yaw-vel mean ${mean(yv).toFixed(0)} max ${Math.max(...yv).toFixed(0)} >90 ${yv.filter((v) => v > 90).length} | yaw-keys mean ${mean(yk).toFixed(0)} | rev ${revs} | step max ${maxStep.toFixed(1)} | turn yaw ${turnYaw.toFixed(0)} vel ${turnVel.toFixed(0)} | heading rate p50 ${q(rates, .5).toFixed(0)} p90 ${q(rates, .9).toFixed(0)}`);
});
