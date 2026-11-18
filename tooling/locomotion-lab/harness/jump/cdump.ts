// Per-frame dump of a candidate on a jump scenario: udt (Unity profile r<rep> + Bevy schedule) or bevy.
// usage: tsx cdump.ts <scene> <scenario> <udt|bevy> [from,to] [rep]
import { bundleScene } from '../lib/scene.ts';
import { runBevy } from '../lib/engines.ts';
import { loadProfiles, decodeInput } from '../lib/profile.ts';
import { withBevySchedule } from '../lib/jump.ts';
const [scene, sid, mode, range, rep] = process.argv.slice(2);
const code = await bundleScene(scene);
const b = loadProfiles('bevy-jump').find((q) => q.scenario === sid)!;
const u = loadProfiles('unity-jump').find((q) => q.scenario === sid && q.repeat === +(rep ?? 1))!;
const p = mode === 'udt' ? withBevySchedule(u, b) : b;
const o = runBevy(code, {}, p); const inp = decodeInput(p); const rs = new Set(p.ticks!.r);
const [a, z] = (range ?? '0,9999').split(',').map(Number);
for (let i = Math.max(0, a); i < Math.min(p.n, z); i++) {
  const ui = mode === 'udt' ? ` | unity y ${u.meas.y![i].toFixed(3)} g${u.meas.grounded![i]} v ${Math.hypot(u.meas.vel[2*i], u.meas.vel[2*i+1]).toFixed(2)}` : '';
  console.log(String(i).padStart(4), o.series.t[i].toFixed(3), (p.dt[i]*1000).toFixed(1), rs.has(i) ? 'R' : '.', `${inp[i].fwd},${inp[i].right},${+inp[i].walk},${+inp[i].sprint},${+inp[i].jump}`, 'v', Math.hypot(o.vreq[2*i], o.vreq[2*i+1]).toFixed(2), o.vy![i].toFixed(2), 'y', o.y![i].toFixed(3) + ui);
}
