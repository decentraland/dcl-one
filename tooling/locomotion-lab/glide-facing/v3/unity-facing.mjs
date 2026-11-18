// Unity traces: in gliding frames, avatar yaw vs heading of horizontal velocity (move part: vel - vel_external) and vs keys;
// and the rotation law: per-frame yaw step / error to the previous frame's heading (expect ~ RotationSpeed*dt = 10*dt).
//   node unity-facing.mjs <trace.jsonl>...
import fs from 'node:fs';
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
const deg = (r) => r * 180 / Math.PI;
const q = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const all = { yv: [], yk: [], ratio: [], rate: [] };
for (const f of process.argv.slice(2)) {
  const F = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
  const yv = [], yk = [], ratio = [], rate = [];
  let prevHead = null, prevYaw = null;
  for (let i = 0; i < F.length; i++) {
    const fr = F[i];
    const ext = fr.extra.vel_external || [0, 0, 0];
    const mx = fr.vel[0] - ext[0], mz = fr.vel[2] - ext[2];
    const sp = Math.hypot(mx, mz);
    const head = sp > 0.3 ? deg(Math.atan2(mx, mz)) : null;
    const keys = (fr.in.fwd || fr.in.right) ? fr.yaw_camera + deg(Math.atan2(fr.in.right, fr.in.fwd)) : null;
    const gl = fr.extra.glide === 'gliding';
    if (gl && head !== null) {
      yv.push(Math.abs(wrap(fr.yaw_avatar - head)));
      if (keys !== null) yk.push(Math.abs(wrap(fr.yaw_avatar - keys)));
      if (prevHead !== null && fr.dt > 0) rate.push(Math.abs(wrap(head - prevHead)) / fr.dt);
    }
    // law: step this frame vs error to the heading the step aimed at (previous frame's physics heading)
    if ((fr.in.fwd || fr.in.right) && prevHead !== null && prevYaw !== null && fr.dt > 0) {
      const err = wrap(prevHead - prevYaw), step = wrap(fr.yaw_avatar - prevYaw);
      if (Math.abs(err) > 5 && Math.abs(err) < 90) ratio.push(step / err / (10 * fr.dt));
    }
    prevHead = head; prevYaw = fr.yaw_avatar;
  }
  const n = f.split(/[\/]/).slice(-1)[0];
  console.log(`${n.padEnd(60)} glide frames ${String(yv.length).padStart(3)} | yaw-heading p50 ${q(yv, .5).toFixed(1)} p90 ${q(yv, .9).toFixed(1)} max ${Math.max(0, ...yv).toFixed(1)} | yaw-keys p50 ${q(yk, .5).toFixed(1)} max ${Math.max(0, ...yk).toFixed(1)} | heading rate p90 ${q(rate, .9).toFixed(0)} max ${Math.max(0, ...rate).toFixed(0)} | step/(err*10dt) n ${ratio.length} p50 ${q(ratio, .5).toFixed(2)}`);
  for (const k of Object.keys(all)) all[k].push(...({ yv, yk, ratio, rate })[k]);
}
console.log(`ALL glide frames ${all.yv.length} | yaw-heading p50 ${q(all.yv, .5).toFixed(1)} p90 ${q(all.yv, .9).toFixed(1)} max ${Math.max(0, ...all.yv).toFixed(1)} | law ratio n ${all.ratio.length} p10 ${q(all.ratio, .1).toFixed(2)} p50 ${q(all.ratio, .5).toFixed(2)} p90 ${q(all.ratio, .9).toFixed(2)}`);
