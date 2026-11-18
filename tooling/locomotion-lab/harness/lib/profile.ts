import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Metrics } from './metrics.ts';

export const HARNESS = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const ROOT = path.dirname(HARNESS); // tooling/locomotion-lab
export const PROFILES = path.join(HARNESS, 'profiles');

export interface FrameInput { fwd: number; right: number; walk: boolean; sprint: boolean; jump: boolean }

// Run-length encoded consumed input: [first frame, fwd, right, walk, sprint, jump].
export type InputRun = [number, number, number, 0 | 1, 0 | 1, 0 | 1];

export interface Profile {
  version: 1;
  client: 'bevy' | 'unity';
  scenario: string;
  fps: number;           // target fps (file name)
  repeat: number;
  source: string;        // trace path relative to tooling/locomotion-lab
  camera_yaw: number;
  n: number;             // frames
  dt: number[];          // per-frame delta (s)
  input: InputRun[];
  // Bevy: one entry per scene tick whose reply landed in the run.
  //   d   = frame the tick was dispatched on (-1 = before t=0, without movement input)
  //   r   = frame its reply landed on (scene_tick = 1); the velocity is applied from that frame
  //   sdt = the dt the scene used: AvatarMovementInfo.previousStepTime at dispatch, i.e. the engine
  //         time since the previous dispatch (L4: the time the PREVIOUS reply was applied over).
  ticks?: { d: number[]; r: number[]; sdt: (number | null)[] };
  first_sdt?: { value: number; source: string };
  // Bevy: fixed-step accumulator phase the scene carries into the run (s, 0..FIXED_STEP). The real scene ticks
  // for seconds before t=0 with jittering frame times, so its leftover step time is arbitrary; the replay sets it
  // with one extra no-input settle tick that is this much longer. Unset = 0 (the settle's own phase).
  pre_phase?: number;
  // Unity: fixed 50 Hz steps run in each frame (from extra.physics_tick).
  fixed?: number[];
  meas: {
    metrics: Metrics;
    vel: number[];       // per-frame applied velocity, interleaved x,z (SDK axes, camera-relative for Bevy)
    vreq?: number[];     // Bevy: per-frame velocity the scene requested (interleaved x,z)
    share?: number;      // Bevy: share of frames with a scene reply
    // jump profiles only (profiles/{bevy,unity}-jump)
    y?: number[];        // height above frame 0's ground after each frame (m)
    grounded?: (0 | 1)[];
    jump?: any;          // analyzer jump metrics of the trace (lib/jump.ts traceJumps)
    vreqY?: number[];    // Bevy: per-frame vertical velocity the scene requested
    glide?: number;      // Unity: frames whose extra.glide is not "closed"
    maxJumpCount?: number; // Unity: max extra.jump_count
  };
  flags?: { double_jump?: boolean; gliding?: boolean }; // Unity jump: header extra
}

export function decodeInput(p: Profile): FrameInput[] {
  const out: FrameInput[] = [];
  let k = 0;
  for (let i = 0; i < p.n; i++) {
    while (k + 1 < p.input.length && p.input[k + 1][0] <= i) k++;
    const r = p.input[k];
    out.push({ fwd: r[1], right: r[2], walk: !!r[3], sprint: !!r[4], jump: !!r[5] });
  }
  return out;
}

export function loadProfiles(client: 'bevy' | 'unity' | 'bevy-jump' | 'unity-jump'): Profile[] {
  const dir = path.join(PROFILES, client);
  if (!fs.existsSync(dir)) throw new Error(`no profiles in ${dir}: run extract.ts first`);
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Profile);
}

export const key = (p: { scenario: string; fps: number }) => `${p.scenario}__fps${p.fps}`;
