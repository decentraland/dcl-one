// Classify avatar-yaw jumps, camera jerks and position jumps in free-play traces (yzm5).
// usage: node yawjumps.mjs <play.jsonl>... [--list]
import fs from 'node:fs';
const args = process.argv.slice(2), list = args.includes('--list');
const wrap = d => ((d % 360) + 540) % 360 - 180;
const inKey = f => `${f.in.fwd.toFixed(2)},${f.in.right.toFixed(2)}`;
const moving = f => Math.abs(f.in.fwd) + Math.abs(f.in.right) > 0 || f.in.jump;
for (const file of args.filter(a => !a.startsWith('--'))) {
  const fr = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith('{"type":"frame"')).map(l => JSON.parse(l));
  const name = file.split(/[\\/]/).slice(-2, -1)[0];
  const T = fr.at(-1).t, mv = fr.filter(moving).length;
  const cls = {}, rows = [];
  let camMismatch = 0, camBig = 0, pitchBig = 0, camBigLong = 0, posJ = [];
  for (let k = 1; k < fr.length; k++) {
    const a = fr[k - 1], c = fr[k], e = c.extra;
    if (Math.abs(wrap(c.yaw_camera - e.cam.yaw)) > 0.01) camMismatch++;
    const dcam = wrap(e.cam.yaw - a.extra.cam.yaw);
    if (Math.abs(dcam) / c.dt > 720) { camBig++; if (c.dt > 0.033) camBigLong++; }
    if (Math.abs(e.cam.pitch - a.extra.cam.pitch) > 10) pitchBig++;
    const sp = Math.hypot(c.pos[0] - a.pos[0], c.pos[2] - a.pos[2]) / c.dt;
    if (sp > 14) posJ.push({ t: c.t, i: c.i, sp: sp.toFixed(1), dt: (c.dt * 1e3).toFixed(1), tick: e.scene_tick, late: e.scene_reply_late, gait: e.locomotion?.gait, glide: e.locomotion?.glide, vreq: e.vel_requested.map(v => v.toFixed(1)).join(','), vext: e.vel_external.map(v => v.toFixed(1)).join(',') });
    const dy = wrap(c.yaw_avatar - a.yaw_avatar);
    if (Math.abs(dy) <= 30) continue;
    // input change within the last 3 frames (key change) or this frame
    let inChange = false;
    for (let j = Math.max(1, k - 3); j <= k; j++) if (inKey(fr[j]) !== inKey(fr[j - 1])) inChange = true;
    const idle = !moving(c) && !moving(a);
    // heading of requested horizontal velocity, SDK yaw clockwise from north (+z): atan2(x, z)
    const hv = v => Math.hypot(v[0], v[2]) > 0.2 ? Math.atan2(v[0], v[2]) * 180 / Math.PI : null;
    const hNow = hv(e.vel_requested), hPrev = hv(a.extra.vel_requested);
    const camTurn = wrap(e.cam.yaw - fr[Math.max(0, k - 3)].extra.cam.yaw);
    let why;
    if (inChange) why = 'input-change';
    else if (idle) why = 'idle';
    else if (Math.abs(camTurn) > 30) why = 'camera-turn';
    else why = 'NO-INPUT-CHANGE';
    cls[why] = (cls[why] || 0) + 1;
    rows.push({ why, t: c.t.toFixed(2), i: c.i, dy: dy.toFixed(0), dt: (c.dt * 1e3).toFixed(1), in: inKey(a) + '>' + inKey(c), camTurn3: camTurn.toFixed(0),
      hReq: hPrev?.toFixed(0) + '>' + hNow?.toFixed(0), yaw: a.yaw_avatar.toFixed(0) + '>' + c.yaw_avatar.toFixed(0),
      tick: `${a.extra.scene_tick}${e.scene_tick}`, late: e.scene_reply_late?.toFixed(1), rf: e.scene_reply_frames, redis: e.scene_redispatch,
      gait: e.locomotion?.gait, glide: e.locomotion?.glide, gr: c.grounded, stun: e.locomotion?.stunned, slide: e.locomotion?.sliding });
  }
  const dts = fr.map(f => f.dt).sort((x, y) => x - y), q = p => (dts[Math.floor(p * (dts.length - 1))] * 1e3).toFixed(1);
  const glitch = cls['NO-INPUT-CHANGE'] || 0;
  console.log(`\n== ${name}: ${fr.length} frames, ${(T / 60).toFixed(2)} min, moving ${mv} | dt p50 ${q(.5)} p99 ${q(.99)} >33ms ${fr.filter(f => f.dt > 0.033).length}`);
  console.log(`avatarYaw>30: ${rows.length} (${(rows.length / (T / 60)).toFixed(1)}/min, ${(1e3 * rows.length / mv).toFixed(2)}/1k moving)`, cls, `glitch/1k moving ${(1e3 * glitch / mv).toFixed(2)}`);
  console.log(`camera: yaw_camera!=cam.yaw ${camMismatch}, cam yaw >720deg/s ${camBig} (of them dt>33ms ${camBigLong}), pitch step>10deg ${pitchBig}`);
  console.log(`posJump>14m/s: ${posJ.length}`, posJ);
  // Avatar-yaw flicker: consecutive frame deltas both >3 deg with opposite signs. Normal turning is
  // monotonic; alternation means two interleaved yaw chains (late reply re-dispatched before it is applied).
  const d = fr.map((f, k) => k ? wrap(f.yaw_avatar - fr[k - 1].yaw_avatar) : 0);
  let rev = 0, revIdle = 0, revLateRedis = 0, runs = [], cur = null, held = 0, steps = 0;
  for (let k = 2; k < fr.length; k++) {
    const r = Math.abs(d[k - 1]) > 3 && Math.abs(d[k]) > 3 && Math.sign(d[k - 1]) !== Math.sign(d[k]);
    if (r) {
      rev++;
      if (!moving(fr[k]) && !moving(fr[k - 1])) revIdle++;
      const e = fr[k].extra, e1 = fr[k - 1].extra;
      if ((e.scene_reply_frames === 1 && e.scene_redispatch) || (e1.scene_reply_frames === 1 && e1.scene_redispatch)) revLateRedis++;
      if (cur && cur.end === k - 1) { cur.end = k; cur.n++; cur.amp = Math.max(cur.amp, Math.abs(d[k])); }
      else { cur = { start: k, end: k, n: 1, amp: Math.max(Math.abs(d[k - 1]), Math.abs(d[k])) }; runs.push(cur); }
    }
    // stair-step turning: a held frame (|d|<0.05) between two same-sign steps >3 deg
    if (Math.abs(d[k - 1]) < 0.05 && k >= 2 && Math.abs(d[k]) > 3 && Math.abs(d[k - 2] ?? 0) > 3 && Math.sign(d[k]) === Math.sign(d[k - 2])) held++;
    if (Math.abs(d[k]) > 3) steps++;
  }
  const ep = runs.filter(r => r.n >= 2);
  const sec = ep.reduce((s, r) => s + fr[r.end].t - fr[r.start - 1].t, 0);
  console.log(`yaw flicker: reversals ${rev} (${(rev / (T / 60)).toFixed(1)}/min; idle ${revIdle}; at late+redispatch ${revLateRedis}) | episodes>=2 rev ${ep.length}, ${sec.toFixed(2)} s total, max amp ${ep.reduce((m, r) => Math.max(m, r.amp), 0).toFixed(0)} deg`);
  console.log(`  episodes: ${ep.map(r => `t${fr[r.start].t.toFixed(2)}x${r.n}/${r.amp.toFixed(0)}°`).join(' ')}`);
  console.log(`stair-step turning: held frames ${held} of ${steps} turn steps>3deg`);
  const rf = fr.filter(f => f.extra.scene_tick === 1), late = rf.filter(f => f.extra.scene_reply_frames >= 1);
  console.log(`replies ${rf.length}/${fr.length} frames (${(100 * rf.length / fr.length).toFixed(0)}%), late (rf>=1) ${(100 * late.length / rf.length).toFixed(0)}%, frames without reply ${fr.length - rf.length}`);
  if (list) for (const r of rows) console.log(JSON.stringify(r));
}
