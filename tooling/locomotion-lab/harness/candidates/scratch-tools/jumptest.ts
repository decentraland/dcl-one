// Synthetic jump scenarios on a flat plane, through the harness's Bevy pipeline replay.
// usage: pnpm dlx tsx jumptest.ts <scene dir> [<scene dir> ...]
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import type { Profile, InputRun } from '../../lib/profile.ts';

type Seg = [number, number, number, 0 | 1, 0 | 1, 0 | 1]; // [start s, fwd, right, walk, sprint, jump]

function profile(fps: number, delay: number, dur: number, segs: Seg[]): Profile {
  const dt = 1 / fps;
  const n = Math.round(dur * fps);
  const dts = Array(n).fill(dt);
  const input: InputRun[] = segs.map(([t, f, r, w, s, j]) => [Math.round(t * fps), f, r, w, s, j]);
  const d: number[] = [], r: number[] = [], sdt: number[] = [];
  let prevD = -1 - delay;
  for (let i = 0; i < n; i += delay + 1) {
    d.push(i); r.push(i + delay); sdt.push((i - prevD) * dt); prevD = i;
  }
  return {
    version: 1, client: 'bevy', scenario: 'synthetic', fps, repeat: 1, source: '', camera_yaw: 0, n, dt: dts, input,
    ticks: { d, r, sdt }, first_sdt: { value: dt, source: 'synthetic' },
    meas: { metrics: {} as any, vel: [] },
  };
}

const scenarios: [string, number, Seg[]][] = [
  ['idle tap (1 frame)', 2.0, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [0.52, 0, 0, 0, 0, 0]]],
  ['idle press 0.1 s', 2.0, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [0.6, 0, 0, 0, 0, 0]]],
  ['idle held', 2.5, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [2.0, 0, 0, 0, 0, 0]]],
  ['jog tap', 3.5, [[0, 1, 0, 0, 0, 0], [2.0, 1, 0, 0, 0, 1], [2.02, 1, 0, 0, 0, 0]]],
  ['jog held', 4.0, [[0, 1, 0, 0, 0, 0], [2.0, 1, 0, 0, 0, 1], [3.5, 1, 0, 0, 0, 0]]],
  ['run tap', 3.5, [[0, 1, 0, 0, 1, 0], [2.0, 1, 0, 0, 1, 1], [2.02, 1, 0, 0, 1, 0]]],
  ['run held', 4.0, [[0, 1, 0, 0, 1, 0], [2.0, 1, 0, 0, 1, 1], [3.5, 1, 0, 0, 1, 0]]],
  ['run jump, release W at launch', 4.0, [[0, 1, 0, 0, 1, 0], [2.0, 1, 0, 0, 1, 1], [2.05, 0, 0, 0, 0, 0]]],
  ['double press (0.3 s apart)', 3.0, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [0.55, 0, 0, 0, 0, 0], [0.8, 0, 0, 0, 0, 1], [0.85, 0, 0, 0, 0, 0]]],
  ['press again at 0.3 s, hold (glide)', 4.0, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [0.55, 0, 0, 0, 0, 0], [0.8, 0, 0, 0, 0, 1], [3.5, 0, 0, 0, 0, 0]]],
  ['buffer: re-press at 1.10 s (tap lands ~1.23)', 3.0, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [0.52, 0, 0, 0, 0, 0], [1.10, 0, 0, 0, 0, 1], [1.12, 0, 0, 0, 0, 0]]],
  ['buffer: re-press at 1.00 s (too early)', 3.0, [[0, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 1], [0.52, 0, 0, 0, 0, 0], [1.00, 0, 0, 0, 0, 1], [1.02, 0, 0, 0, 0, 0]]],
];

const scenes = process.argv.slice(2);
const codes = await Promise.all(scenes.map((s) => bundleScene(s)));
const rigs: [number, number][] = [[30, 0], [60, 0], [144, 1]];
for (const [name, dur, segs] of scenarios) {
  console.log(`\n${name}`);
  for (let k = 0; k < scenes.length; k++) {
    const parts: string[] = [];
    for (const [fps, delay] of rigs) {
      const p = profile(fps, delay, dur, segs);
      const o = runBevy(codes[k], {}, p);
      const y = o.y!;
      const t0 = Math.round(segs.find((s) => s[5])![0] * fps);
      let apex = 0, apexT = 0, lift = -1, land = -1, air = 0, v0 = 0, hAt = 0, hLand = 0, takeoffs = 0;
      for (let i = 0; i < p.n; i++) {
        if (y[i] > apex) { apex = y[i]; apexT = i; }
        if (lift < 0 && y[i] > 1e-3) { lift = i; hAt = Math.hypot(o.series.vx[i], o.series.vz[i]); }
        if (i > 1 && y[i] > y[i - 1] + 1e-4 && y[i - 1] <= y[i - 2] + 1e-4 && y[i-1] < 0.05) takeoffs++;
        if (lift >= 0 && land < 0 && i > lift && y[i] <= 1e-3) { land = i; hLand = Math.hypot(o.series.vx[i - 1], o.series.vz[i - 1]); }
      }
      if (lift >= 0) air = ((land >= 0 ? land : p.n) - lift) / fps;
      parts.push(`${String(fps).padStart(3)}: apex ${apex.toFixed(2)} @${((apexT - lift) / fps).toFixed(2)}s air ${air.toFixed(2)}s lag ${lift >= 0 ? ((lift - t0) / fps * 1000).toFixed(0) : '-'}ms h ${hAt.toFixed(1)}->${hLand.toFixed(1)} jumps ${takeoffs}`);
    }
    console.log(`  ${scenes[k].split(/[\\/]/).slice(-1)[0].padEnd(10)} ${parts.join(' | ')}`);
  }
}
