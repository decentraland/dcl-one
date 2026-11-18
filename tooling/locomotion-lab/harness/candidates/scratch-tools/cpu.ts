// Rough per-tick cost: replay every Bevy profile through each scene, repeat, time the ticks.
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles } from '../../lib/profile.ts';
const ps = loadProfiles('bevy');
for (const dir of process.argv.slice(2)) {
  const code = await bundleScene(dir);
  for (let w = 0; w < 3; w++) for (const p of ps) runBevy(code, {}, p); // warm-up
  let ticks = 0;
  const t0 = performance.now();
  for (let rep = 0; rep < 10; rep++) for (const p of ps) ticks += runBevy(code, {}, p).ticks;
  const ms = performance.now() - t0;
  console.log(`${dir.split(/[\/]/).pop()!.padEnd(10)} ${(ms * 1000 / ticks).toFixed(1)} us/tick (incl. harness stand-in and 60 settle ticks per run)`);
}
