import { loadProfiles, decodeInput } from '../../harness/lib/profile.ts';
for (const p of loadProfiles('bevy-jump').filter((p) => p.scenario === 'jump-jog-W-hop3-tap')) {
  const ins = decodeInput(p); const out: string[] = []; let t = 0;
  for (let i = 0; i < p.n; i++) { if (i > 0) t += p.dt[i]; if (ins[i].jump && (i === 0 || !ins[i - 1].jump)) out.push(t.toFixed(2)); }
  console.log(p.repeat, out.join('/'));
}
