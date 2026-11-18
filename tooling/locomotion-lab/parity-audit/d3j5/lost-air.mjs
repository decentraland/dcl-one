// d3j5: air presses (not grounded, not sliding) that the reference would turn into an air jump (jump_count 1, at least
// 0.32 s after the previous press that jumped) but the trace shows none (jump_count stays 1 for 0.15 s). Split by whether
// the same airtime touched a steep slope (sliding) before the press.
// Usage: node lost-air.mjs <trace.jsonl>...
import fs from 'node:fs';
const res = [];
for (const file of process.argv.slice(2)) {
  const fr = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.type === 'frame');
  const name = file.replace(/.*out\//, '').replace(/\/play\.jsonl$/, '');
  let prevJ = false, lastJumpT = -1e9, slidSinceGround = false, prevCount = 0;
  for (let i = 0; i < fr.length; i++) {
    const f = fr[i], lc = f.extra.locomotion;
    if (lc.grounded) slidSinceGround = false;
    if (lc.sliding) slidSinceGround = true;
    if (lc.jump_count > prevCount) lastJumpT = f.t; // a jump (ground or air) started around here
    const press = f.in.jump && !prevJ;
    if (press && !lc.grounded && !lc.sliding && lc.jump_count === 1 && f.t - lastJumpT > 0.34 && lc.glide === 'closed') {
      let cnt = 1;
      for (let k = i; k < fr.length && fr[k].t - f.t < 0.15; k++) cnt = Math.max(cnt, fr[k].extra.locomotion.jump_count);
      // ground below: the trace has no distance; landing within 0.1 s means a buffered ground jump, skip those
      let landsSoon = false;
      for (let k = i; k < fr.length && fr[k].t - f.t < 0.12; k++) if (fr[k].extra.locomotion.grounded) landsSoon = true;
      if (cnt === 1 && !landsSoon) res.push({ file: name, t: +f.t.toFixed(2), y: +f.pos[1].toFixed(2), vy: +f.vel[1].toFixed(2), slidBefore: slidSinceGround });
    }
    prevJ = f.in.jump; prevCount = lc.jump_count;
  }
}
console.log('lost air presses:', res.length, '| after a slide in the same airtime:', res.filter(r => r.slidBefore).length);
for (const r of res) console.log(JSON.stringify(r));
