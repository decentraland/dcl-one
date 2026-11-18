// Synthetic prediction for stage S3's buffered-press scenario (no recorded profile exists for it).
// usage (from tooling/locomotion-lab): harness/node_modules/.bin/tsx harness/candidates/scratch-tools/buffer-pred.ts <scene src> <scenario.json>
import * as fs from 'node:fs';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { runJumps } from '../../lib/jump.ts';
import type { Profile, InputRun } from '../../lib/profile.ts';

const [sceneDir, scenarioFile] = process.argv.slice(2);
const sc = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const code = await bundleScene(sceneDir);
function profile(fps: number, delay: number): Profile {
  const dt = 1 / fps, n = Math.round(sc.duration * fps);
  const input: InputRun[] = sc.events.map((e: any) => [Math.round(e.t * fps), e.fwd, e.right, e.walk ? 1 : 0, e.sprint ? 1 : 0, e.jump ? 1 : 0]);
  const d: number[] = [], r: number[] = [], sdt: number[] = [];
  let prevD = -1 - delay;
  for (let i = 0; i < n; i += delay + 1) { d.push(i); r.push(i + delay); sdt.push((i - prevD) * dt); prevD = i; }
  return { version: 1, client: 'bevy', scenario: sc.id, fps, repeat: 1, source: '', camera_yaw: 0, n, dt: Array(n).fill(dt), input,
    ticks: { d, r, sdt }, first_sdt: { value: dt, source: 'synthetic' }, meas: { metrics: {} as any, vel: [] } } as any;
}
const out: any = {};
for (const [fps, delay] of [[60, 0], [60, 1], [30, 0], [144, 1]]) {
  const p = profile(fps, delay);
  const o = runBevy(code, {}, p);
  out[`fps${fps}-delay${delay}`] = runJumps(o, p);
}
console.log(JSON.stringify(out, null, 1));
