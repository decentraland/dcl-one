# /// script
# requires-python = ">=3.10"
# ///
"""Replication metrics: one set of definitions for how an observer draws a remote player, read the same
way from the recordings of every test layer (the replication rig, the self replica, two live clients).

  uv run replication_metrics.py <input>... [--csv <file>]

Each input goes through its adapter to the same samples, so one trajectory gives the same numbers in
either format:
  live trace    a dir (or a dir with `rec/`) holding `a.jsonl`, `b.jsonl` and `meta.json` of a
                measurement build's live trace. Per frame: `t`, the frame's real clock, s; `w`, the wall
                clock at the frame's end, ms; `dt`, the frame time, s. A, the client that moves: `p`, its
                drawn position. B, the observer: `r[wallet] = [x, y, z, gait, band, extrapolating,
                delay ms, correction m]`, A by `meta.json`'s `replies.aWallet` (either `.jsonl` may be gzipped);
                `band` is A's measured delta interval, s (a float, negative before it is measured), or in older
                traces its far tier flag (an integer, 0 or 1, -1 unknown). Each frame is placed at its
                start on the wall clock: `t` plus the lower envelope of `w - t` (a line through the minima
                of each 2 s), so the end-of-frame stamp's processing time adds no noise. `meta.json`'s
                `marks` (`w`, ms) split the run into segments: `k=<label>` to `k=<label>:done` (or `done`).
  recording     a `dcl-self-replica/2` recording (self-replica.mjs, a live pair merged by
                self-replica-table.py): `player` frames are A, `ghost` frames B (`play.interval`, or the older
                `play.farTier`; `play.extrapolating`, `play.d`, `play.correction`), on the recording's clock;
                one segment.
  a dir of recordings (`*.jsonl`).

A window runs from 1 s after both A and B start to 1 s before either ends, cut to its segment; a window of
less than 5 s gives no row. Positions are horizontal (x, z), linear between frames, on a 1/60 s grid; a
velocity is the change over 0.1 s (backward difference on the grid). Teleports are not left out.

  lag_ms         the shift of A's path with the smallest mean distance to B's drawing over the grid points
                 where A, shifted, moves (>= 0.5 m/s); at least 30 such points. The shift is searched in whole
                 grid steps k/60 s (0 <= k < 54), then between k - 1 and k + 1 with A's path linear between
                 grid points, over the same points, to 0.2 ms: a change of the lag under one frame shows
  pos_p50_cm, pos_p95_cm   that distance at the whole-step shift k: it carries the drift of B's delay around it.
                 Below, "at the lag" reads A at that shift k too
  dv_p50_steady, dv_p95_steady, dv_p99_steady   B's velocity change over 0.1 s less A's own at the shift k,
                 over A's steady motion (A moves and its own change stays below 1 m/s for 0.3 s each way),
                 leaving out each grid point whose 0.2 s window holds a hitch of B's own rendering: a frame
                 longer than 25 ms, or than 1.5 times B's median frame time when that is longer (an observer
                 below 40 fps). One run's P99 rests on a few episodes; its P50 and P95 hold steadier
  dv_p50_<part>, dv_p95_<part>, dv_p99_<part>, dv_<part>_s   the same over A's steady motion split by what
                 A did last within 3 s: `after_stop`, A moves again after standing (below 0.5 m/s) for
                 0.2 s or more; `after_turn`, A's direction differs by more than 20 degrees from its
                 direction at a moving point up to 0.4 s earlier (since its last stand), the back steps'
                 turn, so a reversal through zero speed is a turn; `straight`, neither within 3 s. The
                 later of a stop and a turn decides. A point whose 3 s reach back before the window and
                 find neither belongs to no part; `dv_<part>_s` gives each part's seconds kept
  jumps04_pm     runs of that change above 0.4 m/s per minute of steady motion kept
  steady_s       seconds of steady motion kept; hitch_share, the share of steady motion left out
  back_pm, back_max_cm   on B's frames while A, at the lag, moves >= 1 m/s: runs of steps backwards
                 (> 1 mm) along A's direction, per minute, and the longest run's length
  back_straight_pm, back_straight_max_cm   those starting while A keeps >= 0.5 m/s and turns less than
                 20 degrees within 0.4 s each way and that reach 1 cm, per minute of such motion, and the
                 longest of them all; back_stop_n and back_turn_n count those starting near A's start or stop,
                 or in its turn
  stops, stop_over_max_cm   A's stops (from >= 2 m/s within 40 grid points to below 0.2 m/s for 0.4 s):
                 the farthest B draws A past the farthest point A itself reaches along its last direction
                 (up to 0.8 s after the stop, so that A sliding back counts as no overshoot), from 0.3 s
                 before to 0.8 s after the stop at the lag; the largest over the stops
  hole_pm, hole300_pm, hole_max_ms   runs of B's frames drawn past the newest state that start while A,
                 B's median delay earlier (the lag when B records no delay), moves >= 1 m/s 0.05 s and
                 0.15 s in, cut where A slows below 1 m/s: >= 0.1 s and >= 0.3 s per minute of A's motion
                 (>= 1 m/s at the lag), and the longest
  extrap_moving  the share of B's frames drawn past the newest state while A moves (>= 0.5 m/s at the lag)
  corr025_pm, corr_max_m   B's correction offset rising past 0.25 m, per minute; its largest
  far_share      the share of B's frames that put A in the far band (frames that record it): A's measured
                 delta interval above 0.17 s, or an older recording's far tier flag
  tier_pm        B's changes of A's band per minute
  delay_p50_ms   B's delay target for A
  b_fps, b_hitch_frames   B's frames per second and the share of its frames that are hitches
  b_frames20     the share of B's frames longer than 20 ms: frames the hitch rule keeps still let B's
                 drawing pass the newest state more often, so it covaries with the jumps and Δv P99 of
                 lossy links; a run's own value is the covariate to compare layers by

Percentiles: the value at index n * p / 100 of the sorted values, the last for p = 100, as the rig's
`common::perf::percentile`.

  uv run replication_metrics.py <input>... --cell

also prints the inputs' windows as one cell (`cell`): each metric over all runs' values and seconds
together (a percentile over every run's points, a rate over every run's minutes) and, as `<metric>_med`,
the median of the runs' own values; `stop_over_share20`, the share of runs overshooting a stop by more than
20 cm; `b_frames20_runs`, each run's `b_frames20`. A run's percentile can rest on one or two episodes, so
cells pool. `agree(layer cell, headed cell)` tests a layer against the headed reference by the thresholds of
`AGREE`.
"""
import bisect
import csv
import gzip
import json
import math
import os
import pathlib
import sys

STEP = 1 / 60
VEL = 6                # grid points in a velocity's and a velocity change's 0.1 s
MOVING = 0.5           # A moves, m/s
RUNNING = 1.0          # A runs: back steps, holes, m/s
BACK_STRAIGHT = 0.01   # a run of back steps on a straight counts from this length, m: the self replica draws
                       # runs of 0.1-0.5 cm there that no headed observer draws
HITCH = 0.025          # an observer frame this long is a hitch, s (or 1.5 of its median frame time if longer)
SLOW_FRAME = 0.020     # an observer frame longer than this counts in b_frames20, s
LAG_STEPS = 54         # the lag is searched over 0 .. 0.9 s
EDGE = 1.0             # a window starts this long after both start and ends this long before either ends, s
MIN_WINDOW = 5.0       # s
JUMP = 0.4             # m/s per 0.1 s
REACH = 0.2            # the receiver's extrapolation reach, s: a hole drawn without states this long or less moves on
NEAR = 0.4             # a turn: A's direction compared this far back (and, on back steps, each way), s
TURN_COS = 0.94        # a turn: the cosine of 20 degrees between those directions
STAND = 0.2            # a stop: A below MOVING this long, s
AFTER = 3.0            # Δv's parts: motion this long after A's last stop or turn follows it, s
PARTS = ('straight', 'after_stop', 'after_turn')
LAG_TOL = 0.01         # the sub-step lag fit ends within this many grid steps
FAR_INTERVAL = 0.17    # a delta interval above this puts A in the far band, s: the far band sends every 0.2 s,
                       # the nearer ones every 0.1 s


def percentile(values, p):
    """The `p`th percentile (integer p) of `values`: the value at index n * p / 100 when sorted; NaN for none."""
    s = sorted(v for v in values if v == v)
    if not s:
        return math.nan
    return s[min(len(s) * p // 100, len(s) - 1)]


def interp(t, v, q):
    i = bisect.bisect_left(t, q)
    if i <= 0:
        return v[0]
    if i >= len(t):
        return v[-1]
    t0, t1 = t[i - 1], t[i]
    a = 0.0 if t1 == t0 else (q - t0) / (t1 - t0)
    return v[i - 1] + a * (v[i] - v[i - 1])


# ----------------------------------------------------------------------------------------- adapters

def far_band(interval):
    """1 when a measured delta interval (s) puts A in the far band, 0 when not, -1 when it is not measured."""
    if not isinstance(interval, (int, float)) or isinstance(interval, bool) or not interval >= 0:
        return -1
    return int(interval > FAR_INTERVAL)


def band_flag(v):
    """A trace's band column: a float is the measured delta interval (s), an integer or a bool an older
    trace's far tier flag (-1 unknown)."""
    if isinstance(v, float):
        return far_band(v)
    if isinstance(v, (bool, int)):
        return int(v) if v in (0, 1) else -1
    return -1


def new_tracks():
    a = {'t': [], 'x': [], 'z': []}
    b = {'t': [], 'x': [], 'z': [], 'dt': [], 'far': [], 'ex': [], 'delay': [], 'corr': []}
    return a, b


def read_jsonl(path):
    with (gzip.open if str(path).endswith('.gz') else open)(path, 'rt', encoding='utf-8-sig') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if isinstance(d, dict):
                yield d


def frame_clock(rows):
    """Each frame's start on the wall clock, s: `t` plus the lower envelope of `w - t` (see the docstring)."""
    t = [o['t'] for o in rows]
    off = [o['w'] - 1000.0 * o['t'] for o in rows]
    pts, i = [], 0
    while i < len(t):
        j = i
        while j < len(t) and t[j] - t[i] < 2.0:
            j += 1
        k = min(range(i, j), key=lambda m: off[m])
        pts.append((t[k], off[k]))
        i = j
    if len(pts) < 2:
        c = min(off)
        return [(1000.0 * x + c) / 1000.0 for x in t]
    mx = sum(p[0] for p in pts) / len(pts)
    my = sum(p[1] for p in pts) / len(pts)
    sxx = sum((p[0] - mx) ** 2 for p in pts)
    b = sum((p[0] - mx) * (p[1] - my) for p in pts) / sxx if sxx else 0.0
    c = min(off[m] - (my + b * (t[m] - mx)) for m in range(len(t)))  # no frame lands after its own stamp
    return [(1000.0 * t[m] + my + b * (t[m] - mx) + c) / 1000.0 for m in range(len(t))]


def trace_segments(meta, lo, hi):
    marks = meta.get('marks', [])
    out = []
    for i, m in enumerate(marks):
        n = m['name']
        if n.startswith('k=') and ':' not in n:
            label = n[2:]
            end = next((x['w'] for x in marks[i + 1:] if x['name'] == f'k={label}:done'), None)
            if end is None:
                end = next((x['w'] for x in marks[i + 1:] if x['name'] == 'done'), marks[-1]['w'])
            out.append((label, max(m['w'] / 1000.0, lo), min(end / 1000.0, hi)))
    return out or [('all', lo, hi)]


def trace_file(run, name):
    """`name` in a live trace dir, or its gzip, or None."""
    for p in (run / name, run / f'{name}.gz'):
        if p.exists():
            return p
    return None


def from_trace(run):
    """(A, B, segments) of a live trace dir."""
    run = pathlib.Path(run)
    if not trace_file(run, 'b.jsonl') and trace_file(run / 'rec', 'b.jsonl'):
        run = run / 'rec'
    meta = json.loads((run / 'meta.json').read_text(encoding='utf-8'))
    wallet = str((meta.get('replies') or {}).get('aWallet') or '').lower()
    A, B = new_tracks()
    ra = [o for o in read_jsonl(trace_file(run, 'a.jsonl')) if 't' in o and 'w' in o]
    for o, t in zip(ra, frame_clock(ra) if ra else []):
        p = o.get('p')
        if p:
            A['t'].append(t); A['x'].append(p[0]); A['z'].append(p[2])
    rb = [o for o in read_jsonl(trace_file(run, 'b.jsonl')) if 't' in o and 'w' in o]
    for o, t in zip(rb, frame_clock(rb) if rb else []):
        r = o.get('r') or {}
        v = next((val for k, val in r.items() if k.lower() == wallet), None) if wallet else None
        if v is None and r:
            v = next(iter(r.values()))
        if v is None:
            continue
        B['t'].append(t); B['x'].append(v[0]); B['z'].append(v[2]); B['dt'].append(o.get('dt', 0.0))
        B['far'].append(band_flag(v[4]) if len(v) > 4 else -1)
        B['ex'].append(v[5] if len(v) > 5 else -1)
        B['delay'].append(v[6] if len(v) > 6 else -1)
        B['corr'].append(v[7] if len(v) > 7 and v[7] == v[7] else 0.0)
    if not A['t'] or not B['t']:
        return A, B, []
    return A, B, trace_segments(meta, max(A['t'][0], B['t'][0]), min(A['t'][-1], B['t'][-1]))


def from_recording(lines):
    """(A, B, segments) of a `dcl-self-replica/2` recording: its path or its objects."""
    if isinstance(lines, (str, os.PathLike)):
        lines = read_jsonl(lines)
    A, B = new_tracks()

    def flag(v):
        return -1 if v is None else int(bool(v))

    for d in lines:
        t = d.get('t') if isinstance(d, dict) and d.get('type') == 'frame' else None
        if not isinstance(t, (int, float)) or isinstance(t, bool):
            continue
        p = d.get('player') if isinstance(d.get('player'), dict) else {}
        if isinstance(p.get('pos'), list) and len(p['pos']) == 3 and (not A['t'] or t > A['t'][-1]):
            A['t'].append(float(t)); A['x'].append(p['pos'][0]); A['z'].append(p['pos'][2])
        g = d.get('ghost') if isinstance(d.get('ghost'), dict) else {}
        play = g.get('play') if isinstance(g.get('play'), dict) else {}
        if isinstance(g.get('pos'), list) and len(g['pos']) == 3 and (not B['t'] or t > B['t'][-1]):
            B['t'].append(float(t)); B['x'].append(g['pos'][0]); B['z'].append(g['pos'][2])
            B['dt'].append(d.get('dt') or 0.0)
            B['far'].append(far_band(play['interval']) if 'interval' in play else flag(play.get('farTier')))
            B['ex'].append(flag(play.get('extrapolating')))
            B['delay'].append(1000.0 * play['d'] if isinstance(play.get('d'), (int, float)) else -1)
            B['corr'].append(play.get('correction') or 0.0)
    if not A['t'] or not B['t']:
        return A, B, []
    return A, B, [('all', max(A['t'][0], B['t'][0]), min(A['t'][-1], B['t'][-1]))]


def load(path):
    """[(name, (A, B, segments))] of an input: a live trace dir, a recording or a dir of recordings."""
    path = pathlib.Path(path)
    if path.is_file():
        return [(str(path), from_recording(path))]
    if trace_file(path, 'b.jsonl') or trace_file(path / 'rec', 'b.jsonl'):
        return [(str(path), from_trace(path))]
    return [(str(p), from_recording(p)) for p in sorted([*path.glob('*.jsonl'), *path.glob('*.jsonl.gz')])]


# ----------------------------------------------------------------------------------------- metrics

def velocity(xs, zs):
    v = [None] * len(xs)
    for k in range(VEL, len(xs)):
        v[k] = ((xs[k] - xs[k - VEL]) / (VEL * STEP), (zs[k] - zs[k - VEL]) / (VEL * STEP))
    return v


def per_min(n, secs):
    return round(n / (secs / 60), 2) if secs > 0 else math.nan


def fine_lag(ax, az, bx, bz, moving, k):
    """The shift, in grid steps, between k - 1 and k + 1 (within the search) with the smallest mean distance of
    B's drawing to A's path, linear between grid points, over the points where A moves at the shift k: a
    golden-section search, kept only where it beats k itself."""
    n = len(ax)
    lo, hi = max(0, k - 1), min(LAG_STEPS - 1, k + 1)
    pts = [i for i in range(hi, n) if moving[i - k]]

    def mean_d(s):
        f = math.floor(s)
        a = s - f
        d = 0.0
        for i in pts:
            m = i - f
            x = ax[m] - a * (ax[m] - ax[m - 1]) if a else ax[m]
            z = az[m] - a * (az[m] - az[m - 1]) if a else az[m]
            d += math.hypot(bx[i] - x, bz[i] - z)
        return d / len(pts)

    if len(pts) < 30:
        return float(k)
    r = (math.sqrt(5) - 1) / 2
    c, d = hi - r * (hi - lo), lo + r * (hi - lo)
    fc, fd = mean_d(c), mean_d(d)
    while hi - lo > LAG_TOL:
        if fc <= fd:
            hi, d, fd = d, c, fc
            c = hi - r * (hi - lo)
            fc = mean_d(c)
        else:
            lo, c, fc = c, d, fd
            d = lo + r * (hi - lo)
            fd = mean_d(d)
    s = (lo + hi) / 2
    return s if mean_d(s) < mean_d(k) else float(k)


def motion_parts(speed, va, n):
    """Per grid point of A, the part of its motion Δv splits by (see the docstring): 'straight', 'after_stop',
    'after_turn', or None where A stands or the window does not reach back far enough to tell."""
    near, stand, after = round(NEAR / STEP), round(STAND / STEP), round(AFTER / STEP)
    out = [None] * n
    last, last_part, still, since = None, None, 0, VEL
    for j in range(VEL, n):
        if va[j] is None or speed[j] < MOVING:
            still += 1
            continue
        if still >= stand:
            last, last_part, since = j, 'after_stop', j
        still = 0
        ux, uz = va[j][0] / speed[j], va[j][1] / speed[j]
        if any(speed[m] >= MOVING and (va[m][0] * ux + va[m][1] * uz) / speed[m] < TURN_COS
               for m in range(max(since, j - near), j)):
            last, last_part = j, 'after_turn'
        if last is not None and j - last <= after:
            out[j] = last_part
        elif j - after >= VEL:
            out[j] = 'straight'
    return out


def window(A, B, t0, t1):
    """The metrics of one window (see the docstring), None when it is too short or A barely moves."""
    raw = window_raw(A, B, t0, t1)
    return summarize(raw) if raw else None


def window_raw(A, B, t0, t1):
    """What one window's metrics are made of: the distances, velocity changes, holes and overshoots themselves
    and the counts and seconds behind each rate, so that runs pool (`pool`) before they summarize."""
    t0, t1 = t0 + 0.0, t1 + 0.0
    if t1 - t0 < MIN_WINDOW:
        return None
    g = [t0 + k * STEP for k in range(int((t1 - t0) / STEP))]
    n = len(g)
    ax = [interp(A['t'], A['x'], q) for q in g]
    az = [interp(A['t'], A['z'], q) for q in g]
    bx = [interp(B['t'], B['x'], q) for q in g]
    bz = [interp(B['t'], B['z'], q) for q in g]
    va = velocity(ax, az)
    speed = [math.hypot(*v) if v else 0.0 for v in va]
    moving = [s >= MOVING for s in speed]

    best = None
    for k in range(LAG_STEPS):
        d = [math.hypot(bx[i] - ax[i - k], bz[i] - az[i - k]) for i in range(k, n) if moving[i - k]]
        if len(d) >= 30 and (best is None or sum(d) / len(d) < best[1]):
            best = (k, sum(d) / len(d))
    if best is None:
        return None
    k = best[0]
    lag = k * STEP  # every metric but the lag itself reads A at the whole-step shift
    errs = [math.hypot(bx[i] - ax[i - k], bz[i] - az[i - k]) for i in range(k, n) if moving[i - k]]

    # A's steady motion at the lag, B's velocity change less A's, B's hitches
    span = int(round(0.3 / STEP))
    steady = [False] * n
    for i in range(n):
        j = i - k
        if j - span - VEL < 0 or j + span >= n or not all(moving[j - span:j + span + 1]):
            continue
        steady[i] = all(va[m] is not None and va[m - VEL] is not None and
                        math.hypot(va[m][0] - va[m - VEL][0], va[m][1] - va[m - VEL][1]) < 1.0
                        for m in range(j - span, j + span + 1))
    vb = velocity(bx, bz)
    bt = B['t']
    i0, i1 = bisect.bisect_left(bt, t0), bisect.bisect_right(bt, t1)
    dts = [B['dt'][i] for i in range(i0, i1) if B['dt'][i] > 0]
    long_frame = max(HITCH, 1.5 * percentile(dts, 50)) if dts else HITCH
    hitch = [False] * n
    for ti, dti in zip(B['t'], B['dt']):
        if dti > long_frame and t0 <= ti < t1 + 0.2:
            lo = max(0, int((ti - dti - t0) / STEP))
            hi = min(n - 1, int((ti - t0 + 2 * VEL * STEP) / STEP))
            for m in range(lo, hi + 1):
                hitch[m] = True
    part = motion_parts(speed, va, n)
    dvs, jumps, inside, steady_s, hitch_s = [], 0, False, 0.0, 0.0
    dv_parts = {p: [] for p in PARTS}
    for i in range(VEL, n):
        if not steady[i] or vb[i] is None or vb[i - VEL] is None:
            inside = False
            continue
        j = i - k
        dv = math.hypot((vb[i][0] - vb[i - VEL][0]) - (va[j][0] - va[j - VEL][0]),
                        (vb[i][1] - vb[i - VEL][1]) - (va[j][1] - va[j - VEL][1]))
        if hitch[i]:
            hitch_s += STEP
            inside = False
            continue
        steady_s += STEP
        dvs.append(dv)
        if part[j]:
            dv_parts[part[j]].append(dv)
        if dv > JUMP and not inside:
            jumps += 1
        inside = dv > JUMP

    # B's own frames: back steps, extrapolation while A moves, corrections, tier, delay
    near = int(round(NEAR / STEP))

    def kind(j):
        lo, hi = j - near, j + near
        if lo < 6 or hi >= n:
            return 'edge'
        if min(speed[lo:hi + 1]) < MOVING:
            return 'stop'
        ux, uz = va[j][0] / speed[j], va[j][1] / speed[j]
        if any((va[m][0] * ux + va[m][1] * uz) / speed[m] < TURN_COS for m in range(lo, hi + 1, 3)):
            return 'turn'
        return 'straight'

    back = {'straight': [0, 0.0], 'stop': [0, 0.0], 'turn': [0, 0.0], 'edge': [0, 0.0]}
    back_n, back_cur, back_max, back_kind, run_s, straight_s = 0, 0.0, 0.0, None, 0.0, 0.0
    back_straight_n = 0
    ex_n = mov_n = 0
    for i in range(max(i0, 1), i1):
        j = int((bt[i] - lag - t0) / STEP)
        if j < 6 or j >= n or va[j] is None:
            back_cur = 0.0
            continue
        s = speed[j]
        if s >= MOVING:
            mov_n += 1
            ex_n += B['ex'][i] == 1
        if s < RUNNING:
            back_cur = 0.0
            continue
        run_s += bt[i] - bt[i - 1]
        kd = kind(j)
        if kd == 'straight':
            straight_s += bt[i] - bt[i - 1]
        along = (B['x'][i] - B['x'][i - 1]) * va[j][0] / s + (B['z'][i] - B['z'][i - 1]) * va[j][1] / s
        if along < -0.001:
            if back_cur == 0.0:
                back_n += 1
                back_kind = kd
                back[kd][0] += 1
            back_cur -= along
            if back_kind == 'straight' and back_cur >= BACK_STRAIGHT > back_cur + along:
                back_straight_n += 1
            back_max = max(back_max, back_cur)
            back[back_kind][1] = max(back[back_kind][1], back_cur)
        else:
            back_cur = 0.0

    overs, j = [], 30
    while j < n - 60:
        if speed[j - 1] >= 0.2 and speed[j] < 0.2 and all(s < 0.2 for s in speed[j:j + 24]):
            jj = j - 1
            while jj > 0 and speed[jj] < 2.0 and j - jj < 40:
                jj -= 1
            if speed[jj] >= 2.0 and va[jj] is not None:
                ux, uz = va[jj][0] / speed[jj], va[jj][1] / speed[jj]
                # A's farthest point along that direction, from the start of the 0.1 s whose velocity is jj's,
                # so that A's own slide back (down a slope) after the stop counts as no overshoot of B's
                rest = max(ax[m] * ux + az[m] * uz for m in range(max(0, jj - VEL), min(n - 1, j + 48) + 1))
                lo, hi = j + k - 18, min(n - 1, j + k + 48)
                if lo > 0:
                    overs.append(max(0.0, max(bx[m] * ux + bz[m] * uz - rest for m in range(lo, hi + 1))))
            j += 24
        else:
            j += 1

    corr_n, cin, corr_max = 0, False, 0.0
    for i in range(i0, i1):
        c = B['corr'][i]
        corr_max = max(corr_max, c)
        if c > 0.25 and not cin:
            corr_n += 1
        cin = c > 0.25
    far = [B['far'][i] for i in range(i0, i1) if B['far'][i] >= 0]
    delays = [B['delay'][i] for i in range(i0, i1) if B['delay'][i] > 0]

    # holes: B past the newest state while A runs, at B's own delay
    hole_lag = percentile(delays, 50) / 1000 if delays else lag

    def a_speed(q):
        return math.hypot(interp(A['t'], A['x'], q) - interp(A['t'], A['x'], q - 0.1),
                          interp(A['t'], A['z'], q) - interp(A['t'], A['z'], q - 0.1)) / 0.1

    holes, start = [], None
    for i in range(i0, i1):
        on = B['ex'][i] == 1
        if on and start is None:
            start = i
        if start is not None and (not on or i == i1 - 1):
            s, e = bt[start], bt[min(i if not on else i + 1, len(bt) - 1)]
            start = None
            q = s - hole_lag
            if a_speed(q + 0.05) >= RUNNING and a_speed(q + 0.15) >= RUNNING:
                end = s
                while end < e and a_speed(end - hole_lag) >= RUNNING:
                    end += STEP
                holes.append(min(end, e) - s)
    a_run_s = STEP * sum(1 for j in range(n - k) if speed[j] >= RUNNING)
    tiers = [(bt[i], B['far'][i]) for i in range(i0, i1) if B['far'][i] >= 0]
    b_s = bt[i1 - 1] - bt[i0] if i1 - i0 > 60 else 0.0

    return {
        'runs': 1, 'secs': t1 - t0, 'lags': [fine_lag(ax, az, bx, bz, moving, k) * STEP], 'errs': errs,
        'dvs': dvs, 'jumps': jumps,
        **{f'dvs_{p}': dv_parts[p] for p in PARTS},
        'steady_s': steady_s, 'hitch_s': hitch_s, 'back_n': back_n, 'run_s': run_s, 'back_max': back_max,
        'back_straight_n': back_straight_n, 'straight_s': straight_s, 'back_straight_max': back['straight'][1],
        'back_stop_n': back['stop'][0], 'back_turn_n': back['turn'][0], 'overs': overs,
        'holes': holes, 'a_run_s': a_run_s, 'ex_n': ex_n, 'mov_n': mov_n,
        'corr_n': corr_n if b_s else 0, 'b_s': b_s, 'corr_max': corr_max,
        'far_n': len(tiers), 'far_on': sum(1 for _, f in tiers if f == 1),
        'tier_flips': sum(1 for m in range(1, len(tiers)) if tiers[m][1] != tiers[m - 1][1]),
        'tier_s': tiers[-1][0] - tiers[0][0] if len(tiers) > 60 else 0.0,
        'delays': delays, 'frames': len(dts), 'frame_s': sum(dts),
        'hitch_frames': sum(1 for x in dts if x > long_frame),
        'slow20_frames': sum(1 for x in dts if x > SLOW_FRAME),
    }


LISTS = ('lags', 'errs', 'dvs', 'overs', 'holes', 'delays', *(f'dvs_{p}' for p in PARTS))
MAXES = ('back_max', 'back_straight_max', 'corr_max')


def pool(raws):
    """The windows of several runs as one: their values together, their counts and seconds summed."""
    raws = [r for r in raws if r]
    if not raws:
        return None
    out = {}
    for key in raws[0]:
        if key in LISTS:
            out[key] = [v for r in raws for v in r[key]]
        elif key in MAXES:
            out[key] = max(r[key] for r in raws)
        else:
            out[key] = sum(r[key] for r in raws)
    return out


def summarize(raw):
    """The metrics (`FIELDS`, see the docstring) of a window or of runs pooled: percentiles over all their
    values, rates over all their seconds, maxima over all; a pool's lag is the median of its runs' lags."""
    holes, overs, delays = raw['holes'], raw['overs'], raw['delays']
    steady_s, hitch_s = raw['steady_s'], raw['hitch_s']
    return {
        'secs': round(raw['secs'], 1),
        'lag_ms': round(1000 * median(raw['lags'])),
        'pos_p50_cm': round(100 * percentile(raw['errs'], 50), 1),
        'pos_p95_cm': round(100 * percentile(raw['errs'], 95), 1),
        'dv_p50_steady': round(percentile(raw['dvs'], 50), 3),
        'dv_p95_steady': round(percentile(raw['dvs'], 95), 2),
        'dv_p99_steady': round(percentile(raw['dvs'], 99), 2),
        'jumps04_pm': per_min(raw['jumps'], steady_s),
        'steady_s': round(steady_s, 1),
        'hitch_share': round(hitch_s / (hitch_s + steady_s), 3) if hitch_s + steady_s else math.nan,
        'back_pm': per_min(raw['back_n'], raw['run_s']),
        'back_max_cm': round(100 * raw['back_max'], 1),
        'back_straight_pm': per_min(raw['back_straight_n'], raw['straight_s']),
        'back_straight_max_cm': round(100 * raw['back_straight_max'], 1),
        'back_stop_n': raw['back_stop_n'],
        'back_turn_n': raw['back_turn_n'],
        'stops': len(overs),
        'stop_over_max_cm': round(100 * max(overs), 1) if overs else math.nan,
        'hole_pm': per_min(sum(1 for h in holes if h >= 0.1), raw['a_run_s']),
        'hole300_pm': per_min(sum(1 for h in holes if h >= 0.3), raw['a_run_s']),
        'hole_max_ms': round(1000 * max(holes, default=0.0)),
        'extrap_moving': round(raw['ex_n'] / raw['mov_n'], 3) if raw['mov_n'] else math.nan,
        'corr025_pm': per_min(raw['corr_n'], raw['b_s']) if raw['b_s'] else math.nan,
        'corr_max_m': round(raw['corr_max'], 2),
        'far_share': round(raw['far_on'] / raw['far_n'], 3) if raw['far_n'] else math.nan,
        'tier_pm': per_min(raw['tier_flips'], raw['tier_s']) if raw['tier_s'] else math.nan,
        'delay_p50_ms': round(percentile(delays, 50)) if delays else math.nan,
        'b_fps': round(raw['frames'] / raw['frame_s'], 1) if raw['frames'] else math.nan,
        'b_hitch_frames': round(raw['hitch_frames'] / raw['frames'], 3) if raw['frames'] else math.nan,
        'b_frames20': round(raw['slow20_frames'] / raw['frames'], 3) if raw['frames'] else math.nan,
        **{k: v for p in PARTS for k, v in (
            (f'dv_p50_{p}', rounded(percentile(raw[f'dvs_{p}'], 50), 3)),
            (f'dv_p95_{p}', rounded(percentile(raw[f'dvs_{p}'], 95), 2)),
            (f'dv_p99_{p}', rounded(percentile(raw[f'dvs_{p}'], 99), 2)),
            (f'dv_{p}_s', round(STEP * len(raw[f'dvs_{p}']), 1)))},
    }


def rounded(x, digits):
    """`x` rounded, NaN kept as `math.nan` itself, so that two rows without a value compare equal."""
    return x if x != x else round(x, digits)


def median(values):
    s = sorted(v for v in values if v == v)
    if not s:
        return math.nan
    h = len(s) // 2
    return s[h] if len(s) % 2 else (s[h - 1] + s[h]) / 2


FIELDS = ['secs', 'lag_ms', 'pos_p50_cm', 'pos_p95_cm', 'dv_p50_steady', 'dv_p95_steady', 'dv_p99_steady',
          *(f for p in PARTS for f in (f'dv_p50_{p}', f'dv_p95_{p}', f'dv_p99_{p}', f'dv_{p}_s')),
          'jumps04_pm', 'steady_s', 'hitch_share', 'back_pm', 'back_max_cm', 'back_straight_pm',
          'back_straight_max_cm', 'back_stop_n', 'back_turn_n', 'stops', 'stop_over_max_cm', 'hole_pm',
          'hole300_pm', 'hole_max_ms', 'extrap_moving', 'corr025_pm', 'corr_max_m', 'far_share', 'tier_pm',
          'delay_p50_ms', 'b_fps', 'b_hitch_frames', 'b_frames20']
OVERSHOOT = 20.0  # cm: a stop drawn this far past A's rest point is an overshoot episode


def cell(raws, extra=None):
    """One case on one layer over its runs (each a `window_raw`): `n`, the runs; each of `FIELDS` pooled over
    every run's values and seconds, and as `<field>_med`, the median of the runs' own; `stop_over_share20`, the
    share of the runs with stops whose largest overshoot passes 20 cm; `b_frames20_runs`, each run's share of
    observer frames longer than 20 ms, the covariate of its jumps. `extra` ({key: value}) adds what the
    session measures outside the recordings, as the median of Pulse resyncs per run or a binary outcome's share."""
    raws = [r for r in raws if r]
    runs = [summarize(r) for r in raws]
    out = {'n': len(raws)}
    if raws:
        out.update(summarize(pool(raws)))
    for f in FIELDS:
        out[f'{f}_med'] = median([r[f] for r in runs])
    overs = [r['stop_over_max_cm'] for r in runs if r['stop_over_max_cm'] == r['stop_over_max_cm']]
    out['stop_over_share20'] = sum(1 for v in overs if v > OVERSHOOT) / len(overs) if overs else math.nan
    out['b_frames20_runs'] = [r['b_frames20'] for r in runs]
    out.update(extra or {})
    return out


# ----------------------------------------------------------------------------------------- agreement

MIN_RUNS = 5   # runs on each side before a comparison counts
EPS = 1e-9


class Rule:
    """How a layer's value of `metric` (a key of `cell`) must stand to the headed reference's:
    tol    |layer - headed| <= max(floor, frac * |headed|)
    zero   the same, except that a headed 0 asks for exactly 0
    lag    |layer - headed - the layer's constant shift| <= floor
    exact  layer == headed (a binary outcome or a share of them)
    diag   compared for the record only, never fails
    `cases` changes the rule for named cases: {case: {'floor': .., 'frac': .., 'kind': ..}}, or for one layer
    on a case: {(layer, case): ..}, which comes first. `runs` is how
    many runs each side needs before the comparison decides (MIN_RUNS unless a metric's noise needs more)."""

    def __init__(self, metric, kind, floor=0.0, frac=0.0, cases=None, runs=MIN_RUNS):
        self.metric, self.kind, self.floor, self.frac, self.cases = metric, kind, floor, frac, cases or {}
        self.runs = runs

    def at(self, case, layer=None):
        over = self.cases.get((layer, case), self.cases.get(case, {}))
        return over.get('kind', self.kind), over.get('floor', self.floor), over.get('frac', self.frac)


# The thresholds: the run-to-run spread of the headed reference of one build measured per case (each floor
# is the noise of the quietest case or the metric's quantum, each fraction just above the worst noise of the
# median over cases). Percentiles and rates compare pooled over runs, where one or two episodes of a run
# decide its own value; the rest compare the median of the runs'. Where one or two runs of five decide the
# reference's own value (position P95 on lossy links, the longest hole, a bimodal stop overshoot), the
# metric is only reported there.
AGREE = (
    # on wifi-spike and dl-burst a few loss episodes of a run make the pooled P99: the 90 % bootstrap over the
    # production reference's runs spans -29/+23 % and -53/+25 % there, against -9/+8 % on n3 and -25/+13 % on
    # mobile-4g-both
    Rule('dv_p99_steady', 'tol', 1.4, 0.30, cases={c: {'frac': 0.45} for c in ('wifi-spike', 'dl-burst')}),
    # headless observers draw fewer frames over 20 ms than headed ones (see b_frames20), so on the lossy links
    # with little jitter their jumps run lower by about that share
    Rule('jumps04_pm', 'tol', 8.0, 0.20, cases={('headless', c): {'frac': 0.35} for c in ('n3', 'dl-burst')}),
    Rule('pos_p95_cm', 'tol', 4.0, 0.35,  # where corrections, resyncs or losses decide it, p50 compares instead
         cases={c: {'kind': 'diag'} for c in ('mobile-4g-both', 'j30-up-far', 'dl-burst', 'n3')}),
    Rule('pos_p50_cm', 'tol', 0.6, 0.20),
    Rule('lag_ms_med', 'lag', 17.0),
    Rule('hole300_pm', 'zero', 2.5, 0.45, cases={'n3': {'floor': 4.0, 'frac': 0.70}}),
    Rule('hole_max_ms_med', 'tol', 80.0, 0.45, runs=10),  # the median of five runs does not hold on lossy links
    Rule('stop_over_max_cm_med', 'tol', 4.0, 0.50,
         cases={c: {'kind': 'diag'} for c in ('n3', 'mobile-4g-both')}),
    # a share of five runs moves in steps of 0.2, and one run in five past 20 cm is about as likely as none, so a headed 0
    # asks for no exact 0 here
    Rule('stop_over_share20', 'tol', 0.50),
    Rule('back_pm', 'tol', 5.0, 0.50),
    # a cell holds 0-3 such runs in its 2-6 minutes of straight motion, so a headed 0 asks for no exact 0: two
    # headed observers of one case differ by up to 0.92 a minute
    Rule('back_straight_pm', 'tol', 1.0, 0.50),
    Rule('back_max_cm_med', 'diag', 30.0, 0.60),
    Rule('corr025_pm', 'tol', 2.5, 0.30, cases={'n3': {'frac': 0.50}}),
    Rule('tier_pm', 'tol', 4.0, 0.35),
    Rule('resyncs', 'tol', 2.0, 0.30),
    Rule('disconnect_share', 'exact'),
)


def lag_shift(pairs):
    """A layer's constant lag shift: the median over its cases of (layer - headed) lag, from
    [(layer cell, headed cell)]; 0 for none."""
    d = [lc['lag_ms_med'] - hc['lag_ms_med'] for lc, hc in pairs
         if lc.get('lag_ms_med', math.nan) == lc.get('lag_ms_med') and hc.get('lag_ms_med', math.nan) == hc.get('lag_ms_med')]
    return median(d) if d else 0.0


def agree(layer, headed, case=None, shift_ms=0.0, rules=AGREE, layer_name=None):
    """Whether a layer's cell agrees with the headed reference's on `case`, per metric of `rules`, which may
    hold one layer to its own rule (`layer_name`, as 'headless'):
    {metric: {'ok': True | False | None, 'margin', 'tol', 'layer', 'headed', 'why'}}. `margin` is the room
    left (tolerance less the difference; negative when it fails), in the metric's unit. `ok` is None,
    with `why`, when either side lacks the value or has fewer runs than the rule asks (the margin still says how
    it would stand), or when the metric is only diagnostic."""
    out = {}
    for rule in rules:
        kind, floor, frac = rule.at(case, layer_name)
        lv, hv = layer.get(rule.metric, math.nan), headed.get(rule.metric, math.nan)
        r = {'layer': lv, 'headed': hv, 'ok': None, 'margin': math.nan, 'tol': math.nan, 'why': ''}
        out[rule.metric] = r
        if lv is None or hv is None or lv != lv or hv != hv:
            r['why'] = 'missing'
            continue
        diff = lv - hv
        if kind == 'lag':
            diff -= shift_ms
            tol = floor
        elif kind == 'exact':
            tol = 0.0
        elif kind == 'zero' and abs(hv) < EPS:
            tol = 0.0
        else:
            tol = max(floor, frac * abs(hv))
        r['tol'], r['margin'] = tol, tol - abs(diff)
        ok = abs(diff) <= tol + EPS
        if kind == 'diag':
            r['why'] = 'diagnostic'
        elif min(layer.get('n', 0), headed.get('n', 0)) < rule.runs:
            r['why'] = f"n<{rule.runs}: would {'pass' if ok else 'fail'}"
        else:
            r['ok'] = ok
    return out


def measure(samples):
    """[(segment label, metrics)] of one input's samples, a row per window long enough."""
    return [(label, summarize(raw)) for label, raw in measure_raw(samples)]


def measure_raw(samples):
    """[(segment label, window_raw)] of one input's samples, as `measure`."""
    A, B, segments = samples
    if len(A['t']) < 100 or len(B['t']) < 100:
        return []
    lo, hi = max(A['t'][0], B['t'][0]) + EDGE, min(A['t'][-1], B['t'][-1]) - EDGE
    out = []
    for label, t0, t1 in segments:
        raw = window_raw(A, B, max(t0, lo), min(t1, hi))
        if raw:
            out.append((label, raw))
    return out


def main():
    args = sys.argv[1:]
    out = None
    if '--csv' in args:
        i = args.index('--csv')
        out = args[i + 1]
        del args[i:i + 2]
    pooled = '--cell' in args
    if pooled:
        args.remove('--cell')
    if not args or any(a.startswith('-') for a in args):
        print(__doc__)
        return 2
    rows, raws = [], []
    for a in args:
        for name, samples in load(a):
            for label, raw in measure_raw(samples):
                raws.append(raw)
                rows.append({'input': name, 'segment': label, **summarize(raw)})
    for r in rows:
        print(json.dumps(r))
    if pooled:
        print(json.dumps({'cell': cell(raws)}))
    if out:
        with open(out, 'w', newline='', encoding='utf-8') as f:
            w = csv.DictWriter(f, fieldnames=['input', 'segment', *FIELDS])
            w.writeheader()
            w.writerows(rows)
    return 0


if __name__ == '__main__':
    sys.exit(main())
