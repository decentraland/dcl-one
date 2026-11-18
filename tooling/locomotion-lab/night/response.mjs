// press -> first motion latency (ms) per trace: first frame with any key down after an idle start, to the first frame
// whose position moved (> 1 mm) from the press frame. Median / p90 over a set.
import fs from 'node:fs'; import path from 'node:path';
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : []);
for (const d of process.argv.slice(2)) {
  const lat = [];
  for (const f of walk(d)) {
    const fr = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('"frame"')).map((l) => JSON.parse(l));
    const k = fr.findIndex((x) => x.in && (x.in.fwd || x.in.right || x.in.jump));
    if (k < 1) continue; const p = fr[k].pos;
    const m = fr.findIndex((x, i) => i >= k && Math.hypot(x.pos[0] - p[0], x.pos[1] - p[1], x.pos[2] - p[2]) > 0.001);
    if (m < 0) continue; lat.push((fr[m].t - fr[k].t) * 1000);
  }
  lat.sort((a, b) => a - b);
  console.log(d.padEnd(50), 'n', lat.length, 'median', lat[lat.length >> 1]?.toFixed(1), 'p90', lat[Math.floor(lat.length * .9)]?.toFixed(1), 'mean', (lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(1));
}
