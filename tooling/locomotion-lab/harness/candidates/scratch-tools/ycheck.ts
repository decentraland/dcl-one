import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles } from '../../lib/profile.ts';
for (const dir of process.argv.slice(2)) {
  const code = await bundleScene(dir);
  let maxY = 0;
  for (const p of loadProfiles('bevy')) maxY = Math.max(maxY, ...runBevy(code, {}, p).y!);
  console.log(dir.split(/[\/]/).pop(), 'max y over scored runs', maxY.toFixed(4));
}
