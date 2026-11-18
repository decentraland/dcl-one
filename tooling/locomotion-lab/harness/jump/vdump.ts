import { bundleScene } from '../lib/scene.ts';
import { runBevy } from '../lib/engines.ts';
import { loadProfiles, decodeInput } from '../lib/profile.ts';
const code = await bundleScene(process.argv[2]);
const p = loadProfiles('bevy-jump').find((q) => q.scenario === process.argv[3])!;
const o = runBevy(code, {}, p); const inp = decodeInput(p); const rs = new Set(p.ticks!.r);
const [a, b] = (process.argv[4] ?? '0,9999').split(',').map(Number);
for (let i = Math.max(0, a); i < Math.min(p.n, b); i++) console.log(i, (p.dt[i]*1000).toFixed(1), rs.has(i) ? 'R' : '.', JSON.stringify(inp[i]), 'h', o.vreq[2*i].toFixed(3), o.vy![i].toFixed(3), o.vreq[2*i+1].toFixed(3), o.y![i].toFixed(3), '| t', p.meas.vreq![2*i].toFixed(3), p.meas.vreqY![i].toFixed(3), p.meas.vreq![2*i+1].toFixed(3), p.meas.y![i].toFixed(3), p.meas.grounded![i]);
