// Validation detail: where the HEAD replay's jump metrics or grounded flag differ from the Bevy jump traces.
import { bundleScene } from '../lib/scene.ts';
import { runBevy } from '../lib/engines.ts';
import { loadProfiles } from '../lib/profile.ts';
import { BEVY_GROUNDED_HEIGHT, runJumps, JUMP_METRICS, type JumpSet } from '../lib/jump.ts';
const code = await bundleScene(process.argv[2]);
for (const p of loadProfiles('bevy-jump')) {
  const o = runBevy(code, {}, p);
  const g: string[] = [];
  for (let i = 0; i < p.n; i++) if ((o.y![i] < BEVY_GROUNDED_HEIGHT) !== !!p.meas.grounded![i]) g.push(`${i}(y ${o.y![i].toFixed(3)}/${p.meas.y![i].toFixed(3)} g${p.meas.grounded![i]})`);
  const h = runJumps(o, p, BEVY_GROUNDED_HEIGHT - 1e-9), t = p.meas.jump as JumpSet;
  const d: string[] = [];
  t.jumps.forEach((tj, j) => { for (const [k] of JUMP_METRICS) { const a = tj[k], b = h.jumps[j]?.[k]; if (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) > 0.005) d.push(`#${j + 1} ${k} ${a}/${b}`); } });
  if (g.length || d.length) console.log(p.scenario, 'grounded-diff', g.slice(0, 6).join(' '), g.length > 6 ? `+${g.length - 6}` : '', '|', d.join('; '));
}
