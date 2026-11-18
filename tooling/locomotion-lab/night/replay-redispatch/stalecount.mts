// Dispatches whose ground casts are stale under the new runBevy rule (a cast run at an earlier frame's start, no reply
// landed since) and the avatar moved in between (real trace positions): the only dispatches the change can affect.
import * as fs from 'node:fs';
import { traceSchedule } from '../../harness/candidates/scratch-tools/trace-sched.ts';
for (const file of process.argv.slice(2)) {
  const frames = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((l: any) => l.type === 'frame');
  const { d, r, known } = traceSchedule(frames);
  if (!known) { console.log('old-format', file); continue; }
  const landed = new Set(r);
  let lastLanded = -1, lastRun = -2, runFrame = 0, stale = 0, moved = 0;
  const posStart = (i: number) => (i > 0 ? frames[i - 1].pos : frames[0].pos);
  const disp = new Set(d.filter((x) => x >= 0));
  for (let i = 0; i < frames.length; i++) {
    if (lastLanded > lastRun) { runFrame = i; lastRun = lastLanded; }
    if (disp.has(i) && runFrame !== i) {
      stale++;
      const a = posStart(runFrame), b = posStart(i);
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 1e-9) moved++;
    }
    if (landed.has(i)) lastLanded = i;
  }
  console.log(`${stale} stale ${moved} moved  ${file.split(/[\/]/).slice(-2).join('/')}`);
}
