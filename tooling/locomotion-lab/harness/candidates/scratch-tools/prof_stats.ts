import { loadProfiles } from '../../lib/profile.ts';
for (const p of loadProfiles('bevy')) {
  const { d, r, sdt } = p.ticks!;
  const lag: Record<number, number> = {};
  const gap: Record<number, number> = {};
  for (let k = 0; k < d.length; k++) { lag[r[k]-d[k]] = (lag[r[k]-d[k]]??0)+1; if (k>0) { const g = r[k]-r[k-1]; gap[g]=(gap[g]??0)+1; } }
  console.log(p.scenario.slice(0,12), p.fps, p.repeat, 'n', p.n, 'ticks', d.length, 'r-d', JSON.stringify(lag), 'gap', JSON.stringify(gap), 'first', d.slice(0,4), r.slice(0,4));
}
