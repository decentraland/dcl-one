// Movement metrics shared by traces and harness runs.
// Distances from positions, speeds and stop time from the velocity field (`vel`), never from
// position differences (Unity positions are logged to 1 mm, which reads as 0.06 m/s noise).

export const MOVING = 0.05; // m/s: faster than this counts as moving

export interface Series {
  t: number[];      // frame time since t=0 (end of the frame)
  dt: number[];     // frame delta
  x: number[];      // position after the frame, relative to the start point
  z: number[];
  vx: number[];     // velocity applied over the frame
  vz: number[];
  held: boolean[];  // a movement key was consumed this frame
  fwd: number[];    // consumed forward axis (to find a reversal)
}

export interface Metrics {
  held: number;      // distance from start at the release frame's start (m)
  stopD: number;     // distance from the release frame's start to the end (m)
  stopT: number;     // t of the last frame faster than MOVING - t of the release frame (s)
  peak: number;      // max horizontal speed (m/s)
  total: number;     // final distance from start (m)
  over: number;      // reversal only: forward progress after the reverse key, before going back (m)
  final: number;     // reversal only: signed final offset along the first leg (m), ill-conditioned
}

export function metrics(s: Series): Metrics {
  const n = s.t.length;
  let release = n;
  for (let i = n - 1; i >= 0; i--) {
    if (s.held[i]) break;
    release = i;
  }
  const px = (i: number) => (i < 0 ? 0 : s.x[i]);
  const pz = (i: number) => (i < 0 ? 0 : s.z[i]);
  const speed = s.vx.map((vx, i) => Math.hypot(vx, s.vz[i]));
  let lastMoving = -1;
  for (let i = 0; i < n; i++) if (speed[i] > MOVING) lastMoving = i;
  const r1 = release - 1;
  const held = Math.hypot(px(r1), pz(r1));
  const stopD = release < n ? Math.hypot(px(n - 1) - px(r1), pz(n - 1) - pz(r1)) : NaN;
  const stopT = release < n && lastMoving >= release ? s.t[lastMoving] - s.t[release] : 0;
  const peak = Math.max(...speed);
  const total = Math.hypot(px(n - 1), pz(n - 1));

  // reversal: first frame whose forward axis flips sign against the previous frame's
  let rev = -1;
  for (let i = 1; i < n; i++) {
    if (s.fwd[i - 1] > 0 && s.fwd[i] < 0) { rev = i; break; }
  }
  let over = NaN;
  let final = NaN;
  if (rev > 0) {
    const bx = px(rev - 1), bz = pz(rev - 1);
    const d = Math.hypot(bx, bz) || 1;
    const ux = bx / d, uz = bz / d;
    let maxAhead = 0;
    for (let i = rev; i < n; i++) maxAhead = Math.max(maxAhead, (px(i) - bx) * ux + (pz(i) - bz) * uz);
    over = maxAhead;
    final = px(n - 1) * ux + pz(n - 1) * uz;
  }
  return { held, stopD, stopT, peak, total, over, final };
}

export const SHORT: Record<string, string> = {
  'jog-W-hold2.0-release': 'jog',
  'run-W1.5-reverse-S1.5-release': 'rev',
  'walk-D-tap0.1': 'tap',
};

// Metrics compared per scenario. `final` is reported but not scored (a 0.1-0.4 m remainder of two
// 16 m legs; repeats differ by as much as the value).
export const METRICS: Record<string, [keyof Metrics, string][]> = {
  'jog-W-hold2.0-release': [
    ['held', 'dist while held (m)'], ['stopD', 'stop dist (m)'], ['stopT', 'stop time (s)'], ['peak', 'peak speed (m/s)'],
  ],
  'run-W1.5-reverse-S1.5-release': [
    ['held', 'dist at release (m)'], ['over', 'reverse overshoot (m)'], ['stopD', 'stop dist (m)'],
    ['stopT', 'stop time (s)'], ['peak', 'peak speed (m/s)'],
  ],
  'walk-D-tap0.1': [
    ['total', 'tap total dist (m)'], ['held', 'dist while held (m)'], ['stopD', 'stop dist (m)'], ['peak', 'peak speed (m/s)'],
  ],
};

// Normalized error: |ln((|cand| + tol) / (|ref| + tol))|. Close to the relative error for small
// gaps, symmetric (2x too far = 0.5x too far), and the tolerance keeps frame-quantized small
// values (a Unity stop inside one frame = 0 s, a 2 cm tap stop) from dominating.
export const TOL: Record<keyof Metrics, number> = {
  held: 0.05, stopD: 0.05, total: 0.05, over: 0.05, final: 0.05, stopT: 0.02, peak: 0.1,
};

export function normErr(key: keyof Metrics, cand: number, ref: number): number {
  return Math.abs(Math.log((Math.abs(cand) + TOL[key]) / (Math.abs(ref) + TOL[key])));
}

export function relErr(cand: number, ref: number): number | null {
  if (!Number.isFinite(cand) || !Number.isFinite(ref) || Math.abs(ref) < 1e-9) return null;
  return (cand - ref) / Math.abs(ref);
}

export function meanMetrics(ms: Metrics[]): Metrics {
  const out: any = {};
  for (const k of Object.keys(ms[0]) as (keyof Metrics)[]) out[k] = ms.reduce((a, m) => a + m[k], 0) / ms.length;
  return out;
}
