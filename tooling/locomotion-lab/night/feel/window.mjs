// Dump frames around a time: node window.mjs <play.jsonl> <t> [before=8] [after=8]
import fs from 'node:fs';
const [file, ts, b = 8, a = 8] = process.argv.slice(2);
const fr = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith('{"type":"frame"')).map(l => JSON.parse(l));
const k0 = fr.findIndex(f => f.t >= +ts);
const hv = v => Math.hypot(v[0], v[2]) > 0.2 ? (Math.atan2(v[0], v[2]) * 180 / Math.PI).toFixed(0) : '-';
for (let k = Math.max(0, k0 - b); k <= Math.min(fr.length - 1, k0 + +a); k++) {
  const f = fr[k], e = f.extra, l = e.locomotion || {};
  console.log([f.i, f.t.toFixed(3), (f.dt * 1e3).toFixed(1), `in ${f.in.fwd.toFixed(2)},${f.in.right.toFixed(2)}${f.in.sprint ? 'S' : ''}${f.in.jump ? 'J' : ''}`,
    `yawA ${f.yaw_avatar.toFixed(1)}`, `cam ${e.cam.yaw.toFixed(1)}/${e.cam.pitch.toFixed(1)}`, `hVel ${hv(f.vel)} hReq ${hv(e.vel_requested)} |v| ${Math.hypot(f.vel[0], f.vel[2]).toFixed(1)}`,
    `tick ${e.scene_tick} sent ${e.scene_sent?.toFixed(2) ?? '-'} redis ${e.scene_redispatch ?? '-'} late ${e.scene_reply_late?.toFixed(1) ?? '-'} rf ${e.scene_reply_frames ?? '-'}`,
    `${l.gait}/${l.glide} gr ${f.grounded ? 1 : 0} lt ${l.t}`].join(' | '));
}
