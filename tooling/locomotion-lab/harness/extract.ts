// Extract frame profiles from the clean real-dt traces.
//   pnpm dlx tsx harness/extract.ts            (or, in harness/: pnpm extract)
// Writes harness/profiles/{bevy,unity}/<scenario>__fps<N>__r<R>.json.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { metrics, type Series } from './lib/metrics.ts';
import { PROFILES, ROOT, type InputRun, type Profile } from './lib/profile.ts';
import { traceJumps } from './lib/jump.ts';
import { bundleScene } from './lib/scene.ts';
import { fitTrace, traceProfile } from './candidates/scratch-tools/tracefit.ts';

const ONE_SX4 = /^jump-(jog-W-hop3-tap|(walk|jog|run)-W-land-release-on|jog-W-holdland-release-on)__/;

// Each output dir is cleared and rewritten. rep: added to the file's repeat number, so several recordings of one
// scenario pool their repeats in one profile dir (r1-r2 from the first source, r3-r4 from the next); only / skip:
// file name filters.
// fit: a Bevy trace of the fixed-step engine (986cc9e77 on) whose answer schedule bevyTicks cannot rebuild; the
// schedule, first interval, phase and settle clock come from tracefit.ts against this scene (the recording's src).
const SOURCES: { client: 'bevy' | 'unity'; dir: string; out?: string; jump?: boolean; rep?: number; only?: RegExp; skip?: RegExp; fit?: string }[] = [
  { client: 'bevy', dir: 'traces/bevy-realdt-vsync-empty-2' },
  // horizontal Unity reference since 2026-11-17: the 20,40 track (build bb3d949, ThirdPerson); the earlier
  // traces/unity-standalone-realdt-empty/unity was build de39f95 in DroneView (turns 163 deg on frame 0)
  { client: 'unity', dir: 'traces/unity-2040/h/unity' },
  // jump suite (scenarios-jump): profiles/{bevy,unity}-jump, plus the per-frame height, grounded flag and the
  // analyzer's jump metrics (bevy-drive/analyze.mjs jumpMetrics) under meas.jump
  // The five 1sx4 scenarios come from the 20,40 recording below instead (scene b5d912a12, engine 986cc9e77): the
  // 0.9 s jump-jog-W-hop3-tap (bevy-jump-smoke has the 0.8 s one) and the four release-on-landing '-on' runs.
  { client: 'bevy', dir: 'traces/bevy-jump-smoke', out: 'bevy-jump', jump: true, skip: ONE_SX4 },
  { client: 'bevy', dir: 'traces/bevy-2040-1sx4', out: 'bevy-jump', jump: true, only: ONE_SX4, fit: 'flat-2040/1sx4/scene-b5d912a12/src' },
  // Unity jump reference: the 87,-1 and the 20,40 recordings (same build bb3d949) pooled, 4 repeats. The 0.8 s
  // jump-jog-W-hop3-tap of the first set is replaced by the 0.9 s one recorded with the dj suite (1sx4).
  { client: 'unity', dir: 'traces/unity-jump/unity', out: 'unity-jump', jump: true, skip: /^jump-jog-W-hop3-tap__/ },
  { client: 'unity', dir: 'traces/unity-2040/jump/unity', out: 'unity-jump', jump: true, rep: 2 },
  // recorded with the dj suite (1sx4): the four '-on-unity' release-on-landing variants (Unity's landing timing;
  // harness/jump.ts scores them against the Bevy '-on' traces) and the 0.9 s jump-jog-W-hop3-tap
  ...[['traces/unity-dj/unity', 0], ['traces/unity-2040/dj/unity', 2]].map(([dir, rep]) => ({
    client: 'unity' as const, dir: dir as string, out: 'unity-jump', jump: true, rep: rep as number,
    only: /^jump-.*(-on-unity|-hop3-tap)__/ })),
];

// Baseline movement-scene ground acceleration (constants.ts as of the in-tree import): only used to
// recover the one engine time a trace does not record, the interval before the first dispatch.
const BASE = { walk: 2.5, jog: 8.18, run: 11, accelTime: 0.25, stopDecel: 30 };

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

function readTrace(file: string) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = lines[0];
  const frames = lines.filter((l) => l.type === 'frame');
  return { header, frames };
}

function inputRuns(frames: any[]): InputRun[] {
  const runs: InputRun[] = [];
  frames.forEach((f, i) => {
    const r: InputRun = [i, f.in.fwd, f.in.right, f.in.walk ? 1 : 0, f.in.sprint ? 1 : 0, f.in.jump ? 1 : 0];
    const last = runs[runs.length - 1];
    if (!last || last.slice(1).some((v, j) => v !== r[j + 1])) runs.push(r);
  });
  return runs;
}

function bevyTicks(frames: any[], dt: number[]) {
  const start = frames.map((f) => f.t - f.dt); // frame start = previous frame's t
  const reply = frames.map((_, i) => i).filter((i) => frames[i].extra.scene_tick === 1);
  const vreq = (i: number) => Math.hypot(frames[i].extra.vel_requested[0], frames[i].extra.vel_requested[2]);
  const d: number[] = [], r: number[] = [], sdt: (number | null)[] = [];
  // Dispatch rule (checked against vel_requested, see REPORT): the scene is sent once per frame
  // and never while in flight, so the tick replying on frame r was dispatched on the frame after
  // the previous reply. The first reply: zero velocity = dispatched before t=0 without input;
  // otherwise dispatched on frame 0 with frame 0's input.
  let prevReply = -2;
  for (const ri of reply) {
    let di = prevReply + 1;
    if (prevReply === -2) di = vreq(ri) < 1e-6 ? -1 : 0;
    d.push(di); r.push(ri); sdt.push(null);
    prevReply = ri;
  }
  // previousStepTime at each in-run dispatch = engine time since the previous dispatch
  let first = d.findIndex((x) => x >= 0);
  let firstSource = 'none';
  let firstValue = NaN;
  if (first >= 0) {
    const d0 = d[first];
    const f0 = frames[d0];
    const v = vreq(r[first]);
    const target = f0.in.walk ? BASE.walk : f0.in.sprint ? BASE.run : BASE.jog;
    const accel = target / BASE.accelTime + BASE.stopDecel;
    if (v > 1e-6 && v < target - 1e-4 && (f0.in.fwd || f0.in.right)) {
      firstValue = v / accel; // first tick from rest: v = accel * dt (damping acts on zero)
      firstSource = `inferred from vel_requested at frame ${r[first]} (|v| ${v.toFixed(4)} / accel ${accel.toFixed(2)})`;
    } else {
      firstValue = dt[Math.max(d0, 0)];
      firstSource = `fallback: dt of frame ${d0} (velocity not invertible)`;
    }
    sdt[first] = r6(firstValue);
    for (let k = first + 1; k < d.length; k++) sdt[k] = r6(start[d[k]] - start[d[k - 1]]);
  }
  return { ticks: { d, r, sdt }, first_sdt: { value: r6(firstValue), source: firstSource } };
}

function series(frames: any[], p0: number[]): Series {
  return {
    t: frames.map((f) => f.t), dt: frames.map((f) => f.dt),
    x: frames.map((f) => f.pos[0] - p0[0]), z: frames.map((f) => f.pos[2] - p0[2]),
    vx: frames.map((f) => (f.vel ? f.vel[0] : 0)), vz: frames.map((f) => (f.vel ? f.vel[2] : 0)),
    held: frames.map((f) => !!(f.in.fwd || f.in.right)), fwd: frames.map((f) => f.in.fwd),
  };
}

let count = 0;
const cleared = new Set<string>();
for (const src of SOURCES) {
  const dir = path.join(ROOT, src.dir);
  const out = path.join(PROFILES, src.out ?? src.client);
  if (!cleared.has(out)) { fs.rmSync(out, { recursive: true, force: true }); cleared.add(out); }
  fs.mkdirSync(out, { recursive: true });
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    const m = /^(.*)__fps(\d+)__r(\d+)\.jsonl$/.exec(file);
    if (!m || (src.only && !src.only.test(file)) || src.skip?.test(file)) continue;
    const rep = +m[3] + (src.rep ?? 0);
    const outFile = `${m[1]}__fps${m[2]}__r${rep}.json`;
    const { header, frames } = readTrace(path.join(dir, file));
    const dt = frames.map((f: any) => r6(f.dt));
    const p0 = header.extra?.start_pos ?? frames[0].pos;
    const prof: Profile = {
      version: 1, client: src.client, scenario: m[1], fps: +m[2], repeat: rep,
      source: `${src.dir}/${file}`, camera_yaw: header.extra?.camera_yaw ?? 0,
      n: frames.length, dt, input: inputRuns(frames),
      meas: {
        metrics: metrics(series(frames, p0)),
        vel: frames.flatMap((f: any) => [r4(f.vel?.[0] ?? 0), r4(f.vel?.[2] ?? 0)]),
      },
    };
    if (src.jump) {
      const groundY = frames[0].pos[1];
      prof.meas.y = frames.map((f: any) => r6(f.pos[1] - groundY));
      prof.meas.grounded = frames.map((f: any) => (f.grounded ? 1 : 0));
      prof.meas.jump = traceJumps(frames);
      if (src.client === 'unity') prof.meas.glide = frames.filter((f: any) => f.extra.glide && f.extra.glide !== 'closed').length;
      if (src.client === 'unity') prof.meas.maxJumpCount = Math.max(...frames.map((f: any) => f.extra.jump_count ?? 0));
      if (src.client === 'unity') prof.flags = { double_jump: header.extra?.double_jump, gliding: header.extra?.gliding };
    }
    if (src.client === 'bevy') {
      Object.assign(prof, bevyTicks(frames, dt));
      if (src.jump) prof.meas.vreqY = frames.map((f: any) => r4(f.extra.vel_requested[1]));
      prof.meas.vreq = frames.flatMap((f: any) => [r4(f.extra.vel_requested[0]), r4(f.extra.vel_requested[2])]);
      prof.meas.share = frames.filter((f: any) => f.extra.scene_tick === 1).length / frames.length;
      if (src.fit) {
        const t = traceProfile(path.join(dir, file));
        const fit = fitTrace(await bundleScene(path.join(ROOT, src.fit)), t);
        const tp = t.prof as any;
        Object.assign(prof, { ticks: tp.ticks, pre_phase: tp.pre_phase, settle_dt: tp.settle_dt, settle_sdt: tp.settle_sdt });
        prof.first_sdt = { value: fit.first, source: `tracefit vs ${src.fit}: d0 ${fit.d0} phase ${fit.phase} ratio ${fit.ratio} ds ${fit.ds}, off ${fit.off} frames, maxDv ${fit.maxDv.toExponential(1)}` };
        console.log(`fit ${file}: off ${fit.off}, maxDv ${fit.maxDv.toExponential(1)}`);
      }
    } else {
      const pt = frames.map((f: any) => f.extra.physics_tick as number);
      // frame 0: steps since the previous (unrecorded) frame, assume the dt-based count
      prof.fixed = pt.map((v: number, i: number) => (i === 0 ? Math.round(dt[0] / 0.02) : v - pt[i - 1]));
    }
    fs.writeFileSync(path.join(out, outFile), JSON.stringify(prof));
    count++;
  }
}
console.log(`wrote ${count} profiles to ${path.relative(ROOT, PROFILES)}`);
