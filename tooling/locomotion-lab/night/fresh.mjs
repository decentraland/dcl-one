// share of frames with a fresh reply (scene_reply_frames 0), a late one (>0), none; and re-dispatch frames
import fs from 'node:fs'; import path from 'node:path';
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : []);
for (const d of process.argv.slice(2)) {
  let n = 0, fresh = 0, late = 0, re = 0, dts = [];
  for (const f of walk(d)) for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!l.includes('"frame"')) continue; const j = JSON.parse(l), e = j.extra || {}; n++; dts.push(j.dt);
    if (e.scene_reply_frames === 0) fresh++; else if (e.scene_reply_frames > 0) late++; if (e.scene_redispatch === true) re++;
  }
  dts.sort((a, b) => a - b);
  console.log(d.padEnd(52), 'frames', n, 'fresh', (fresh / n).toFixed(3), 'late', (late / n).toFixed(3), 'none', ((n - fresh - late) / n).toFixed(3), 'redispatch', (re / n).toFixed(3), 'dt p50/p95', dts[n >> 1].toFixed(4), dts[Math.floor(n * .95)].toFixed(4));
}
