// Synthetic Bevy-format traces for a stage dry run (plumbing test of bevy-drive/stage.mjs, not evidence): each scenario of
// a stage folder is run by the harness on the answer schedule of one live trace (lib/jump.ts withBevySchedule, input
// shifted by --shift frames) and written as the Bevy recorder writes it (header, frames with pos / vel /
// vel_requested / scene_tick, footer). The header's client_version says "synthetic".
//   tsx dj-synth-traces.ts --scene <dir> --stage <stage dir> --schedule <live trace.jsonl> --out <dir> [--shift 0]
//     [--const NAME=v,...] [--quantize ceil] [--sha c9b868f6c]
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bundleScene } from '../../lib/scene.ts';
import { runBevy } from '../../lib/engines.ts';
import { withBevySchedule } from '../../lib/jump.ts';
import { decodeInput, type Profile } from '../../lib/profile.ts';
import { scenarioProfile, setQuantize, type Scenario } from '../../lib/dj.ts';
import { traceProfile } from './tracefit.ts';

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
if (opt('quantize')) setQuantize(opt('quantize') as any);
const consts = Object.fromEntries((opt('const', '') || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, +v]; }));
const code = await bundleScene(path.resolve(opt('scene')!), { constants: consts });
const b = traceProfile(path.resolve(opt('schedule')!)).prof as any;
const out = path.resolve(opt('out')!);
const shift = +opt('shift', '0')!;
const sha = opt('sha', 'c9b868f6c');
fs.mkdirSync(out, { recursive: true });
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const P0 = [8, 0, 2.2771];
const scDir = path.join(path.resolve(opt('stage')!), 'scenarios');
for (const f of fs.readdirSync(scDir).filter((x) => x.endsWith('.json')).sort()) {
  const sc: Scenario & { settle?: number } = JSON.parse(fs.readFileSync(path.join(scDir, f), 'utf8'));
  const p = { ...withBevySchedule(scenarioProfile(sc, sc.fps, shift), b), settle_dt: b.settle_dt, settle_sdt: b.settle_sdt } as Profile;
  const o = runBevy(code, {}, p);
  const inp = decodeInput(p);
  const replies = new Set(p.ticks!.r);
  const lines: any[] = [{ type: 'header', format: 1, client: 'bevy', client_version: `synthetic harness run (${sha})`, scenario: sc.id,
    seed: 0, fps_target: sc.fps, animations: false, position: 'synthetic',
    extra: { repeat: 1, camera_yaw: sc.camera_yaw ?? 0, settle: sc.settle ?? 1, duration: sc.duration, input_seam: 'synthetic', dt_mode: 'real', start_pos: P0 } }];
  for (let i = 0; i < p.n; i++) {
    const pos = [r6(P0[0] + o.series.x[i]), r6(P0[1] + o.y![i]), r6(P0[2] + o.series.z[i])];
    const v = [r6(o.vreq[2 * i]), r6(o.vy![i]), r6(o.vreq[2 * i + 1])];
    lines.push({ type: 'frame', i, t: r6(o.series.t[i]), dt: r6(o.series.dt[i]), in: inp[i], pos, vel: v, grounded: o.y![i] <= 1e-4,
      yaw_avatar: 0, yaw_camera: 0, extra: { kind: 'synthetic', vel_requested: v, vel_external: [0, 0, 0], scene_tick: replies.has(i) ? 1 : 0 } });
  }
  lines.push({ type: 'footer', frames: p.n, dropped: 0, extra: { input_mismatch_frames: 0, scene_tick_frames: replies.size } });
  fs.writeFileSync(path.join(out, `${sc.id}__fps${sc.fps}__r1.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
console.log(`wrote ${fs.readdirSync(out).length} traces to ${out}`);
