// Vertical smoothness in the air: frames where the applied vy rises mid-flight (gravity only lowers it),
// on the Bevy jump profiles (bevy mode). usage: tsx vjerk.ts label=dir ...
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles } from '../../lib/profile.ts';
const profiles = loadProfiles('bevy-jump');
for (const spec of process.argv.slice(2)) {
  const [label, dir] = spec.split('=');
  const code = await bundleScene(dir, {});
  let n = 0, mx = 0, flights = 0, groundVy = 0, groundBob = 0; const where: string[] = [];
  for (const p of profiles) {
    const o = runBevy(code, {}, p);
    const y = o.y!, vy = o.vy!;
    for (let i = 2; i < p.n; i++) {
      const air = y[i - 1] > 1e-4 && y[i - 2] > 1e-4 && vy[i - 1] < 0.5 * Math.abs(vy[i - 2]) + 50; // both frames airborne
      if (y[i - 1] > 1e-4 && y[i - 2] <= 1e-4) flights++;
      if (air && y[i] > 1e-4 && vy[i] > vy[i - 1] + 0.05) { n++; mx = Math.max(mx, vy[i] - vy[i - 1]); where.push(`${p.scenario}@${i} ${vy[i - 2].toFixed(2)} ${vy[i - 1].toFixed(2)}->${vy[i].toFixed(2)} y ${y[i-1].toFixed(3)} rise ${(vy[i]-vy[i-1]).toFixed(3)}`); }
      if (y[i] <= 1e-4 && y[i - 1] <= 1e-4 && Math.abs(vy[i]) > 1e-3 && vy[i] < 0.5) { groundVy = Math.max(groundVy, Math.abs(vy[i])); groundBob++; }
    }
  }
  console.log(`${label}: flights ${flights}, mid-air vy rises ${n} (max ${mx.toFixed(2)} m/s); grounded frames with |vy|>1e-3 (no launch) ${groundBob} (max ${groundVy.toFixed(3)})`);
  for (const w of where) console.log('   ' + w);
}
