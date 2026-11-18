// node durations.mjs <glb...>: animation names and durations (max of sampler inputs)
import fs from 'node:fs';
for (const f of process.argv.slice(2)) {
  const b = fs.readFileSync(f);
  if (b.readUInt32LE(0) !== 0x46546c67) { console.log(f, 'not a GLB'); continue; }
  const len = b.readUInt32LE(12);
  const j = JSON.parse(b.subarray(20, 20 + len).toString('utf8'));
  for (const a of j.animations ?? []) {
    const d = Math.max(...a.samplers.map((s) => j.accessors[s.input].max[0]));
    console.log(f.split('/').pop(), a.name, d.toFixed(4), JSON.stringify(a.extras ?? {}));
  }
}
