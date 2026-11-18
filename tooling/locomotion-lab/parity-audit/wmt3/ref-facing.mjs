// wmt3: the reference client's facing rule replayed on Bevy free-play traces: per frame, while keys are held the target
// is the move heading (vel - vel_external, horizontal; ApplyThirdPersonRotation), kept after release; no turn while
// stunned (RotateCharacterSystem); blend t = 10*dt (RotationSpeed 10). Bevy's course is the same law as the
// reference's, so this isolates the facing rule. Reports |yaw_trace - yaw_ref| by state, and the share of time it
// exceeds 30/90 degrees.
//   node ref-facing.mjs <play.jsonl>...
import fs from 'node:fs';
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
const R = Math.PI / 180;
const q = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const acc = {};
const cam = { b: [], r: [] };
let total = 0;
for (const f of process.argv.slice(2)) {
  const F = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
  let yaw = F[0].yaw_avatar, look = null;
  for (let i = 1; i < F.length; i++) {
    const fr = F[i], L = fr.extra.locomotion || {};
    const keys = fr.in.fwd || fr.in.right;
    const e = fr.extra.vel_external || [0, 0, 0];
    const mx = fr.vel[0] - e[0], mz = fr.vel[2] - e[2];
    if (keys && Math.hypot(mx, mz) > 0.01) look = Math.atan2(mx, mz) / R;
    if (look !== null && !L.stunned) {
      const t = Math.min(1, 10 * fr.dt), half = wrap(look - yaw) * R / 2;
      yaw = wrap(yaw + 2 * Math.atan2(t * Math.sin(half), 1 - t + t * Math.cos(half)) / R);
    }
    const st = (L.stunned ? 'stunned' : L.glide && L.glide !== 'closed' ? L.glide : fr.grounded ? 'ground' : 'air') + (keys ? '+keys' : '-nokeys');
    const g = Math.abs(wrap(fr.yaw_avatar - yaw));
    (acc[st] ??= { g: [], dt: 0, o30: 0, o90: 0 });
    acc[st].g.push(g); acc[st].dt += fr.dt; if (g > 30) acc[st].o30 += fr.dt; if (g > 90) acc[st].o90 += fr.dt;
    total += fr.dt;
    // ground, keys held, camera turning (> 30 deg/s), keys unchanged for the last 20 frames: who lags the keys more
    if (fr.grounded && keys && !L.stunned && Math.abs(wrap(fr.yaw_camera - F[i - 1].yaw_camera)) / fr.dt > 30
      && F.slice(Math.max(0, i - 20), i).every((p) => p.in.fwd === fr.in.fwd && p.in.right === fr.in.right)) {
      const k = fr.yaw_camera + Math.atan2(fr.in.right, fr.in.fwd) / R;
      cam.b.push(Math.abs(wrap(fr.yaw_avatar - k))); cam.r.push(Math.abs(wrap(yaw - k)));
    }
  }
}
console.log(`total ${total.toFixed(0)} s`);
for (const k of Object.keys(acc).sort()) {
  const a = acc[k];
  console.log(`${k.padEnd(18)} ${a.dt.toFixed(1).padStart(6)} s | |yaw_trace - yaw_ref| p50 ${q(a.g, .5).toFixed(1).padStart(5)} p90 ${q(a.g, .9).toFixed(1).padStart(5)} max ${a.g.reduce((m, v) => Math.max(m, v), 0).toFixed(0).padStart(4)} | >30: ${a.o30.toFixed(1).padStart(5)} s  >90: ${a.o90.toFixed(1).padStart(5)} s`);
}
console.log(`ground+keys while the camera turns (n ${cam.b.length}): |yaw_trace - keys| p50 ${q(cam.b, .5).toFixed(1)} p90 ${q(cam.b, .9).toFixed(1)} | |yaw_ref - keys| p50 ${q(cam.r, .5).toFixed(1)} p90 ${q(cam.r, .9).toFixed(1)}`);
