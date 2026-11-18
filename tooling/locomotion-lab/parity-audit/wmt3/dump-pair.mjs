// Side-by-side Unity/Bevy timeline of one scenario: t, input, state, yaw, move heading, speed.
//   node dump-pair.mjs <unity.jsonl> <bevy.jsonl> [every=3] [t0] [t1]
import fs from 'node:fs';
const [u, b, every = 3, t0 = 0, t1 = 1e9] = process.argv.slice(2);
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{"type":"frame"')).map((l) => JSON.parse(l));
const U = load(u), B = load(b);
const deg = (r) => r * 180 / Math.PI;
const st = (fr) => { const g = fr.extra?.locomotion?.glide ?? fr.extra?.glide; const s = fr.extra?.locomotion?.stunned ? 'S' : ''; return (g && g !== 'closed' ? g.slice(0, 4) : fr.grounded ? 'gnd' : 'air') + s; };
const hd = (fr) => { const e = fr.extra?.vel_external || [0, 0, 0]; const x = fr.vel[0] - e[0], z = fr.vel[2] - e[2]; const s = Math.hypot(x, z); return s > 0.3 ? `${deg(Math.atan2(x, z)).toFixed(0).padStart(5)}@${s.toFixed(1)}` : '    -    '; };
let j = 0;
for (let i = 0; i < U.length; i += +every) {
  const fr = U[i]; if (fr.t < +t0 || fr.t > +t1) continue;
  while (j + 1 < B.length && B[j + 1].t <= fr.t) j++;
  const g = B[j];
  const inp = `${fr.in.fwd.toFixed(1)},${fr.in.right.toFixed(1)}${fr.in.jump ? 'J' : ' '}`;
  console.log(`${fr.t.toFixed(2).padStart(5)} in ${inp.padEnd(9)} | U ${st(fr).padEnd(5)} yaw ${fr.yaw_avatar.toFixed(0).padStart(5)} head ${hd(fr)} y ${fr.pos[1].toFixed(2)} | B ${st(g).padEnd(5)} yaw ${g.yaw_avatar.toFixed(0).padStart(5)} head ${hd(g)} y ${g.pos[1].toFixed(2)}`);
}
