import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
const fps = 30, n = 60, dt = 1 / fps;
const d: number[] = [], r: number[] = [], sdt: number[] = [];
for (let i = 0; i < n; i++) { d.push(i); r.push(i); sdt.push(dt); }
const p: any = { version: 1, client: 'bevy', scenario: 's', fps, repeat: 1, source: '', camera_yaw: 0, n, dt: Array(n).fill(dt),
  input: [[0, 0, 0, 0, 0, 0], [5, 0, 0, 0, 0, 1], [50, 0, 0, 0, 0, 0]], ticks: { d, r, sdt }, first_sdt: { value: dt, source: '' }, meas: { metrics: {}, vel: [] } };
const o = runBevy(await bundleScene(process.argv[2]), {}, p);
console.log(o.y!.slice(0, 30).map((v) => v.toFixed(3)).join(' '));
