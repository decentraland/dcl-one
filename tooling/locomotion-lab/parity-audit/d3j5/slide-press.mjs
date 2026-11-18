// d3j5: jump presses made while the avatar slides on a steep slope (extra.locomotion.sliding), that the reference would
// turn into an air jump: jump_count 1, at least 0.34 s after the avatar last left the ground (the ground jump's press is
// earlier still), no ground within the next 0.12 s (not a buffered ground jump). Outcome in the trace: jump_count reaching
// 2 within 0.15 s (an air jump) or not.
// Usage: node slide-press.mjs <trace.jsonl>...
import fs from 'node:fs';
let n = 0, airJumped = 0; const per = {}; const ex = [];
for (const file of process.argv.slice(2)) {
  const fr = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.type === 'frame');
  const name = file.replace(/.*out\//, '').replace(/\/play\.jsonl$/, '');
  let prevJ = false, lastGroundT = -1e9;
  for (let i = 0; i < fr.length; i++) {
    const f = fr[i], lc = f.extra.locomotion;
    if (lc.grounded) lastGroundT = f.t;
    const press = f.in.jump && !prevJ;
    prevJ = f.in.jump;
    if (!press || !lc.sliding || lc.jump_count !== 1 || f.t - lastGroundT < 0.34) continue;
    let landsSoon = false, cnt = 1;
    for (let k = i; k < fr.length && fr[k].t - f.t < 0.15; k++) { if (fr[k].extra.locomotion.grounded && fr[k].t - f.t < 0.12) landsSoon = true; cnt = Math.max(cnt, fr[k].extra.locomotion.jump_count); }
    if (landsSoon) continue;
    n++; per[name] = (per[name] ?? 0) + 1; if (cnt >= 2) airJumped++;
    if (ex.length < 12) ex.push(`${name} t ${f.t.toFixed(2)} pos ${f.pos.map(v => v.toFixed(1)).join(',')} vy ${f.vel[1].toFixed(1)}`);
  }
}
console.log(`presses while sliding that Unity would air-jump: ${n}; air-jumped in the trace: ${airJumped}`);
console.log('per run', JSON.stringify(per));
console.log(ex.join('\n'));
