// Jump metrics and scoring for the jump suite (scenarios-jump).
// Metric definitions are the analyzer's own (bevy-drive/analyze.mjs jumpMetrics), applied to the trace frames
// and to harness runs alike: press = in.jump turns true; takeoff = first non-grounded frame from the press;
// landing = next grounded frame; apex from the last grounded height; speeds from position differences.
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, decodeInput, type Profile } from './profile.ts';
import type { RunOut } from './engines.ts';

const analyzer: any = await import(pathToFileURL(path.join(ROOT, 'bevy-drive/analyze.mjs')).href);

export interface JumpRow {
  pressT: number; airbornePress: boolean; takeoffT: number | null; takeoffLatency?: number; landT?: number | null;
  airtime?: number | null; apex?: number; apexT?: number; airDist?: number; takeoffSpeed?: number;
  takeoffFrameSpeed?: number; landSpeed?: number | null; landFrameSpeed?: number | null;
  keysAtLanding?: boolean | null; stopT?: number | null; stopDist?: number | null;
}
export interface JumpSet { airSegments: number; unpressed: number; airbornePresses: number; jumps: JumpRow[] }

const posSpeed = (frames: any[]) =>
  frames.map((f, i) => (i === 0 || f.dt <= 0 ? 0 : Math.hypot(f.pos[0] - frames[i - 1].pos[0], f.pos[2] - frames[i - 1].pos[2]) / f.dt));

/** Analyzer jump metrics of trace frames (JSONL frame objects). */
export function traceJumps(frames: any[]): JumpSet {
  return analyzer.jumpMetrics(frames, posSpeed(frames));
}

// Grounded conventions. Unity's trace flag turns true on the frame the feet reach the ground (y = ground on every
// landing frame), so scoring against Unity uses contact: y <= GROUND_CONTACT. Bevy's engine flag is true within
// BEVY_GROUNDED_HEIGHT of the ground (it lands one frame earlier at 0.00-0.05 m), used only to validate the replay.
export const GROUND_CONTACT = 1e-4;
export const BEVY_GROUNDED_HEIGHT = 0.05;
// Per-scenario grounded height for the S3 stage (stage.mjs reads the same map from expect.groundedEps). The buffered
// press re-launches when the model lands, which can be while the avatar is still up to the grounded height above the
// floor (real run 18-36-59: 3.7 cm): under contact that re-jump merges into the first segment.
export const SCENARIO_GROUND_EPS: Record<string, number> = { 'jump-stand-buffer': BEVY_GROUNDED_HEIGHT };
export const scenarioEps = (scenario: string) => SCENARIO_GROUND_EPS[scenario] ?? GROUND_CONTACT;

/** The same metrics for a harness run on the flat ground plane; grounded = y <= eps. */
export function runJumps(o: RunOut, p: Profile, eps = GROUND_CONTACT): JumpSet {
  const input = decodeInput(p);
  const y = o.y!;
  const frames = o.series.t.map((t, i) => ({
    t, dt: o.series.dt[i], in: input[i], grounded: y[i] <= eps, pos: [o.series.x[i], y[i], o.series.z[i]],
  }));
  return analyzer.jumpMetrics(frames, posSpeed(frames));
}

// Scored per jump (matched by press number). stopDist/stopT only when Unity has them (no key held at landing).
export const JUMP_METRICS: [keyof JumpRow, string, number][] = [
  // key, label, tolerance (s / m / m/s) for nerr = |ln((|c| + tol) / (|u| + tol))|
  ['takeoffLatency', 'takeoff latency (s)', 0.02],
  ['apex', 'apex (m)', 0.05],
  ['apexT', 'apex time (s)', 0.02],
  ['airtime', 'air time (s)', 0.02],
  ['airDist', 'air distance (m)', 0.05],
  ['landSpeed', 'land speed (m/s)', 0.1],
  ['stopDist', 'stop dist after landing (m)', 0.05],
];
export const MISSING_JUMP_NERR = 1; // a Unity jump the candidate never took off for: every metric counts this

export function nerr(c: number, u: number, tol: number) {
  return Math.abs(Math.log((Math.abs(c) + tol) / (Math.abs(u) + tol)));
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Mean of each metric per jump number over sets (repeats); null when no set has a value. */
export function meanJumps(sets: JumpSet[]) {
  const n = Math.max(...sets.map((s) => s.jumps.length));
  const jumps = Array.from({ length: n }, (_, j) => {
    const row: Record<string, number | null> = {};
    const took = sets.map((s) => s.jumps[j]?.takeoffT != null);
    row.tookOff = mean(took.map((x) => +x));
    for (const [k] of JUMP_METRICS) {
      const v = sets.map((s) => s.jumps[j]?.[k]).filter((x): x is number => typeof x === 'number');
      row[k] = v.length ? mean(v) : null;
    }
    row.keysAtLanding = mean(sets.map((s) => +!!s.jumps[j]?.keysAtLanding));
    return row;
  });
  return {
    airSegments: mean(sets.map((s) => s.airSegments)), unpressed: mean(sets.map((s) => s.unpressed)),
    airbornePresses: mean(sets.map((s) => s.airbornePresses)), jumps,
  };
}

export type MeanJumps = ReturnType<typeof meanJumps>;

/** nerr rows of a candidate vs the Unity reference for one scenario. */
export function compareJumps(cand: MeanJumps, ref: MeanJumps) {
  const rows: { jump: number; metric: string; unity: number; cand: number | null; nerr: number }[] = [];
  ref.jumps.forEach((u, j) => {
    const c = cand.jumps[j];
    for (const [k, , tol] of JUMP_METRICS) {
      const uv = u[k];
      if (uv == null) continue;
      if (k === 'stopDist' && !(u.keysAtLanding === 0)) continue;
      const cv = c?.[k];
      if (cv == null || !(c!.tookOff! > 0)) {
        rows.push({ jump: j + 1, metric: k, unity: uv, cand: null, nerr: MISSING_JUMP_NERR });
        continue;
      }
      rows.push({ jump: j + 1, metric: k, unity: uv, cand: cv, nerr: nerr(cv, uv, tol) });
    }
  });
  // extra airborne stretches (a held key re-jumping, an unwanted extra hop)
  rows.push({ jump: 0, metric: 'airSegments', unity: ref.airSegments, cand: cand.airSegments, nerr: Math.abs(Math.log((cand.airSegments + 0.5) / (ref.airSegments + 0.5))) });
  return rows;
}

/**
 * A Unity jump profile replayed with a Bevy answer schedule: Unity's frame times and consumed input, with the scene
 * replying on the frames the matching Bevy trace replied on (by frame index; past the Bevy trace's end the reply
 * delays repeat cyclically). The dispatch rule is the Bevy one (lib/engines.ts): a tick is dispatched on the frame
 * after the previous reply; its previousStepTime is the engine time since the previous dispatch.
 */
export function withBevySchedule(u: Profile, b: Profile): Profile {
  const br = b.ticks!.r, bd = b.ticks!.d;
  // the Bevy schedule as a sequence of reply delays (frames between dispatch and reply)
  const delays = br.map((r, k) => r - Math.max(bd[k], 0));
  const startPre = bd[0] < 0; // first reply was dispatched before t=0 without input
  const d: number[] = [], r: number[] = [], sdt: (number | null)[] = [];
  let k = 0;
  let next = startPre ? -1 : 0;
  while (true) {
    const delay = delays[k % delays.length];
    const di = next;
    const ri = (di < 0 ? br[0] : di + delay);
    if (ri >= u.n) break;
    d.push(di); r.push(ri); sdt.push(null);
    next = ri + 1;
    k++;
  }
  // frame start times relative to t=0 (frame 0 ends at t=0): start[i] = t[i] - dt[i]
  const tEnd: number[] = [];
  let t = 0;
  for (let i = 0; i < u.n; i++) { t += i === 0 ? 0 : u.dt[i]; tEnd.push(t); }
  const st = tEnd.map((x, i) => x - u.dt[i]);
  const first = d.findIndex((x) => x >= 0);
  if (first >= 0) {
    sdt[first] = u.dt[d[first]];
    for (let q = first + 1; q < d.length; q++) sdt[q] = st[d[q]] - st[d[q - 1]];
  }
  return { ...u, client: 'bevy', ticks: { d, r, sdt }, first_sdt: { value: sdt[first] ?? u.dt[0], source: 'unity dt, bevy schedule' } };
}
