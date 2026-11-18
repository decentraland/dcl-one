// Per-frame dump of a held-from-idle run on one Bevy schedule: tsx camdump.ts <scene> <profile-substr> run|jog [frames]
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { loadProfiles, type InputRun } from '../../lib/profile.ts';
const [dir, sel, kind, nf] = process.argv.slice(2);
const code = await bundleScene(dir, {});
const p0 = loadProfiles('bevy').find((p) => `${p.scenario}__fps${p.fps}__r${p.repeat}`.includes(sel))!;
const input: InputRun[] = [[0, 1, 0, 0, kind === 'run' ? 1 : 0, 0]];
const p = { ...p0, input };
const o = runBevy(code, {}, p);
const rf = new Set(p.ticks!.r), df = new Map(p.ticks!.d.map((d, k) => [d, k]));
console.log(p0.scenario, p0.fps, p0.repeat);
for (let i = 0; i < Number(nf ?? 40); i++) {
  const s = Math.hypot(o.series.vx[i], o.series.vz[i]);
  const k = df.get(i);
  const lag = k !== undefined ? p.ticks!.r[k] - i : '';
  const sdt = k !== undefined ? (p.ticks!.sdt[k]! * 1000).toFixed(1) : '';
  console.log(`${String(i).padStart(3)} dt ${(o.series.dt[i] * 1000).toFixed(1).padStart(5)} ${k !== undefined ? 'D' : '.'}${rf.has(i) ? 'R' : '.'} lag ${String(lag).padStart(1)} sdt ${sdt.padStart(5)}  v ${s.toFixed(3)}`);
}
