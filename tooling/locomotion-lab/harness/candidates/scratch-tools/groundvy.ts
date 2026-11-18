// Grounded frames (y = 0 on this and the previous frame) with a non-zero applied vy and no launch: where and how big.
// usage: tsx groundvy.ts label=dir ...   (Bevy jump profiles, bevy mode)
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles } from '../../lib/profile.ts';
const profiles = loadProfiles('bevy-jump');
for (const spec of process.argv.slice(2)) {
  const [label, dir] = spec.split('=');
  const code = await bundleScene(dir, {});
  const hist: Record<string, number> = {}; let n = 0; const ex: string[] = [];
  for (const p of profiles) {
    const o = runBevy(code, {}, p); const y = o.y!, vy = o.vy!;
    let sinceLand = 1e9;
    for (let i = 2; i < p.n; i++) {
      if (y[i - 1] <= 1e-4 && y[i - 2] > 1e-4) sinceLand = 0; else sinceLand++;
      if (y[i] <= 1e-4 && y[i - 1] <= 1e-4 && Math.abs(vy[i]) > 1e-3 && vy[i] < 0.5) {
        n++; const k = sinceLand > 5 ? 'later' : `land+${sinceLand}`; hist[k] = (hist[k] ?? 0) + 1;
        if (ex.length < 6) ex.push(`${p.scenario}@${i} vy ${vy[i - 1].toFixed(2)} -> ${vy[i].toFixed(2)} (${k})`);
      }
    }
  }
  console.log(`${label}: ${n} grounded frames with vy != 0`, JSON.stringify(hist)); for (const e of ex) console.log('   ' + e);
}
