# /// script
# requires-python = ">=3.10"
# ///
"""Replication metrics: one set of definitions for how an observer draws a remote player, read the same
way from the recordings of every test layer (the replication rig, the self replica, two live clients).

  uv run replication_metrics.py <input>... [--csv <file>] [--cell]
  uv run replication_metrics.py <input>... --write-reference <json> --sha <what>=<sha>...
  uv run replication_metrics.py <input>... --reference <json> [--layer <name>] [--lag-shift <ms>|fit]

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
                of each 2 s, but a last one under 1 s long, where one late frame would tilt the line), so the
                end-of-frame stamp's processing time adds no noise. `meta.json`'s `marks` (`w`, ms) split
                the run into segments: `k=<label>` to `k=<label>:done` (or `done`).
  live pair     a dir (or a dir with `rec/`) holding two `dcl-self-replica/2` recordings, one by each client
                (`a.jsonl`, the client that moves, and `b.jsonl`, the observer; under other names, the client
                that moves is the one whose own player travels farther). In each, `player` is the client's
                own player and `ghost` the other player as this client draws it, with its `wallet`; the
                header names the client's `wallet` (required of the source) and may name the `peer` it draws,
                which must be the source; each frame's `wz` is the wall clock at the recording's t = 0, unix
                seconds (the footer's `wallAtZero`, when present, else the median `wz`, is taken). `merge_live`
                puts both on the source's clock. A `meta.json` beside them splits the run by its `marks`, as
                a live trace's. Both clients run on one machine: the skew of two wall clocks moves the lag.
  recording     a `dcl-self-replica/2` recording (self-replica.mjs, a merged live pair): `player` frames are A,
                `ghost` frames B (`play.interval`, or the older `play.farTier`; `play.extrapolating`, `play.d`,
                `play.correction`), on the recording's clock; one segment.
  a dir of recordings (`*.jsonl`).

A window runs from 1 s after both A and B start to 1 s before either ends, cut to its segment. B starts with its
first drawing of A when that comes within 5 s of both recording, and ends with its last frame, drawing A or not; a window of
less than 5 s gives no row. A window of 50 s or more is measured in two parts, each on its own, with a lag of its
own: its first 25 s, the start, and the rest, the steady part. Every metric below is of the steady part, but for
`window_s`; the `start_` ones are the same metrics of the start. The sender's Pulse session is new as a case starts,
and it registers each scene file, a clip or a step's sound, as it first plays it: one that arrives after the input
that names it makes the server send the player's last position again under a later time, which the observer draws as
a stop and a dash. Over `s62` the files of its jog and its run are registered by 25 s; from there on a case played on
a new session jumps as often as one played later in a session. A shorter window (a pause's repeat), or one with
nothing to measure after its start, is measured whole, with no start; from 30 s on its position leaves out the first
8 s, which the observer still draws at the delay of the case before. The 25 s count from the window's start, so a
recording on its own is cut 26 s after it begins, and a live run's case that follows another 25 s after its mark. Positions are horizontal (x, z), linear between frames, on a 1/60 s grid; a
velocity is the change over 0.1 s (backward difference on the grid). Teleports are not left out. A metric of a
field that no frame of B records (extrapolation, correction, band, delay) is NaN, not 0; output has null for NaN.

  lag_ms         the shift of A's path with the smallest mean distance to B's drawing over the grid points
                 where A, shifted, moves (>= 0.5 m/s); at least 30 such points. The shift is searched in whole
                 grid steps k/60 s (0 <= k < 54), then between k - 1 and k + 1 with A's path linear between
                 grid points, over the same points, to 0.2 ms: a change of the lag under one frame shows. A
                 window with a hold (below) fits it outside the hold. A fit that ends on the first (two
                 clocks that disagree) or the last step is no measurement: the lag and every metric read at it are NaN then
  pos_p50_cm, pos_p95_cm   that distance at the lag, between grid steps too: it carries the drift of B's delay
                 around it, and not the lag's distance to a grid step, which is up to half a step, 6.7 cm at 8 m/s.
                 Below, "at the lag" reads A at the whole-step shift k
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
  back_straight_pm, back_straight_max_cm   the same runs on a straight, where A keeps >= 0.5 m/s and turns
                 less than 20 degrees within 0.4 s each way: those starting there that reach 1 cm, per minute of
                 such motion, and the longest of them all. A need not run: a ride on a platform at about 1 m/s
                 counts whichever side of it the speed falls. back_stop_n and back_turn_n count the runs of
                 `back_pm` starting near A's start or stop, or in its turn
  stops, stop_over_max_cm   A's stops (from >= 2 m/s within 40 grid points to below 0.2 m/s for 0.4 s):
                 the farthest B draws A past the farthest point A itself reaches along its last direction
                 (up to 0.8 s after the stop, so that A sliding back counts as no overshoot), from 0.3 s
                 before to 0.8 s after the stop at the lag; the largest over the stops. A stop the window ends
                 less than 1 s after, or less than 0.8 s after at the lag (a recording with under about 2.2 s
                 of standing after it), counts in `stops_cut` instead, however little of its stand is left.
                 A's moving again within those 0.8 s ends the reading 0.1 s before it does. Where either side
                 has a cut stop, a stop overshoot is undecided unless it fails with each cut run at the value
                 most in its favour (at least what its stops read, 0 without one, at most without limit)
  hole_pm, hole300_pm, hole_max_ms   runs of B's frames drawn past the newest state (two of them at most 25 ms
                 apart, or 1.5 of B's median frame time, are one when either reaches 0.3 s: a fresh frame inside a
                 stall; a joined hole joins no third) that start while A,
                 B's median delay earlier (the lag when B records no delay), moves >= 1 m/s 0.05 s and
                 0.15 s in, counting A's running (>= 1 m/s): >= 0.1 s and >= 0.3 s per minute of A's motion
                 (>= 1 m/s at the lag), and the longest. B may stay past the newest state through A's turn or stand:
                 A's running again within such a run adds to its hole after a turn, and after a stand (below 0.5 m/s
                 for 0.2 s) is a hole of its own, the one before ending where A stood; so a stall as A starts again
                 counts as one that begins mid-run does
  extrap_moving  the share of B's frames drawn past the newest state while A moves (>= 0.5 m/s at the lag)
  corr025_pm, corr_max_m   B's correction offset rising past 0.25 m, per minute; its largest
  far_share      the share of B's frames that put A in the far band (frames that record it): A's measured
                 delta interval above 0.17 s, or an older recording's far tier flag
  tier_pm        B's changes of A's band per minute
  delay_p50_ms   B's delay target for A
  undrawn_share  the share of the window in which B rendered frames without drawing A: its samples lie more than
                 0.1 s apart, and more than 1.5 of its frame times there, or the first comes late or the last
                 early; of the whole window, its start included. Every other metric leaves that time out. A missing for
                 0.1 s or less at a time, however often, counts as drawn
  window_s       the window's length, its start included; of a run's several windows (repeats of its case), the shortest
  b_fps, b_hitch_frames   B's frames per second and the share of its frames that are hitches
  b_frames20     the share of B's frames longer than 20 ms: frames the hitch rule keeps still let B's
                 drawing pass the newest state more often, so it covaries with the jumps and Δv P99 of
                 lossy links; a run's own value is the covariate to compare layers by

  start_<metric>  of the window's start: `lag_ms`, `pos_p95_cm`, `dv_p95_steady`, `dv_p99_steady`, `jumps04_pm`,
                 `steady_s`, `back_pm`, `stop_over_max_cm`, `hole300_pm`, `corr025_pm`, `tier_pm`, `delay_p50_ms`,
                 `undrawn_share`. A cell takes them only from runs known to have played the case on a new Pulse
                 session of the sender: a live run whose `meta.json` says so, a recording of the rig, or any with
                 `--new-session`. In `meta.json` that is a flow of the sender (`flows.a`) in the record of the
                 case in `cases`, which the live runner of services/catalyst/comms-e2e writes, or a reply
                 `<label>.reconnect` with the time it was `authenticated`, which older drivers, kept out of this
                 repository, wrote. All but a recording of the rig, whose every run connects anew, give no start
                 where the window opens with A in another band than the case's own (`opens_in_band`): B may have
                 stayed connected, and then still draws A with the delay of the case before. A delay left over
                 within one band, as 40-70 ms more after a jittery link, still counts as the case's own start

A hold is a hole (as `hole_pm`) of 0.75 s or more, holes up to 0.25 s apart that B did not move between counting as
one (a fresh frame inside a stall): the link delivered nothing while A ran on. Its length is A's running in it, on both
sides of a turn back through standing still; a stand of A ends it, and A's running after the stand is a hole of its
own. When
B records no delay, A is read at a first lag here, fitted as `lag_ms` over B's frames that are not drawn past the newest state (0
when that fit ends on either end of the search). A hold runs from the hole's start until B, moving again, next stands
for 0.2 s (it has caught up) or the next hold starts; the lag is fitted on the rest. What is read at the lag still
covers the whole window, so position P95 there is the distance B fell behind. Its own metrics run from the hole's
start until A and B have both stood for 1 s, the next hold starts or the window ends; a hold with time undrawn in
that span has none of them. A window's largest `rel_back_cm` and `rel_over_cm` count, of the others the median over
its holds:

  holds          the holds in the window
  corr025_per_hold, tier_per_hold   the corrections of `corr025_pm` and the band changes of `tier_pm` in the windows
                 with a hold, per hold: a hold sets them off once, however long the recording runs on after it
  freeze_s       B's longest stand (below 0.5 m/s) that begins in the hole and ends with B moving again; NaN when
                 one never ends
  rel_peak       B's largest speed once that stand ends (the release), m/s
  rel_fast_s     how long after the release B is drawn faster than 1.1 times A's median speed while it moves
  rel_late_s     from A's last motion to B's first point within 0.25 m, along A's direction, of the farthest A gets
  rel_dv_max     B's largest velocity change over 0.1 s after the release, m/s
  rel_back_cm    B's longest run back against A's direction after the release
  rel_over_cm    how far B gets past A's farthest point after the release

Percentiles: the value at index n * p / 100 of the sorted values, the last for p = 100, as
`common::perf::percentile`; the rig's own `quantile` takes the nearest rank.

  uv run replication_metrics.py <input>... --cell

also prints the inputs' windows as one cell (`cell`): each metric over all runs' values and seconds
together (a percentile over every run's points, a rate over every run's minutes) and, as `<metric>_med`,
the median of the runs' own values; `stop_over_share20`, the share of runs overshooting a stop by more than
20 cm; `b_frames20_runs`, each run's `b_frames20`. A run's percentile can rest on one or two episodes, so
cells pool. `agree(layer cell, headed cell)` tests a layer against the headed reference by the thresholds of
`AGREE`.

The reference file (`REFERENCE_FORMAT`) keeps the headed cells, one per case. An input's case is its segment's
label up to `#` (the repeats of one case in one input are one run; where all are shorter than 30 s and others follow
the first, `#0`, only its time undrawn counts: B, connected since the case before, still draws it at that one's delay;
`--cell` pools it whole) or, without marks, the recording's file name up to `__`, whose rest but a trailing
`_s<seed>` must be the same in each recording of the case: a matrix's scenarios (`clean__reverse`, `clean__stops`) are no repeats of one case, and exit 2. `--alias <label>=<case>` names a
label's case. `--min-fps <fps>` leaves out the runs whose observer drew fewer frames a second, over its start or after
it, and, writing a reference, those with A undrawn for more than 0.2 % of the window, and lists them; a check
that leaves out a slow run with A undrawn that long exits 3, or 1 when a metric disagrees. The runs
of a case are measured alike, all in two parts or all whole, as the reference's or,
writing one, as most of the case's; the others are left out and listed. The file has a line per case and one per run:

  {"format": "dcl-replication-reference/6",
   "sha": {"client": "...", "server": "..."},               from --sha, at least one
   "warmup_s": 25.0, "start_window_s": 50.0,                the start's length and the shortest window with one; a
                                                            file with others is refused
   "cases": {"<case>": {
     "n": 5,                                                 runs
     "values": {"lag_ms": 199, "lag_ms_med": 199, ...},      the cell (`cell`), null where it has no value, and
                                                             `share_with`, the share of repeats with one; `split`,
                                                             whether its runs have a start; `fresh`, how many of
                                                             them played it on a new session
     "spread": {"lag_ms": [197, 202], ...},                  smallest and largest of the runs' own values
     "plays": ["reverse"],                                   what runs named `<case>__<what>_s<seed>` play
     "dropped": [{"input": "<name>", "b_fps": 57.1}],        runs left out by --min-fps, or with a `why` in place
                                                             of `b_fps`, inputs that gave no window
     "runs": [{"input": "<name>", "repeats": 3,              each run's own values, those it has; `repeats`, how
               "lag_ms": 199, ...}]}}}                       many repeats `#<n>` of its case the input marks, if any

`--reference` tests the inputs' cells against it with `agree`, a JSON line per case and metric. It exits 1 when a
metric disagrees, or a smaller share of the layer's repeats (on a pause's own metrics, of its holds) than of the reference's
has a value of it (`share_with`; a repeat without one is left out of the pooled value); 3 when a case is
not in the reference or is played otherwise (`<case>__<what>`), no metric of it could be decided (too few runs), a
steady metric would fail but has too few runs to decide (`n<10: would fail`), one
reference run holding most of the spread decides position after the start (`spread` in `Rule`), the reference's runs lack a value that the
layer's have or neither has a lag, `--min-fps` left out a run that also loses A, an input
gave no window or stopped early (its
shortest window under 80 % of the reference runs', 40 % on a pause, or fewer repeats `#<n>` of its case than the
reference's run with the most, `repeats`), the runs' shortest windows fall on both sides of
SETTLE_WINDOW (position, which leaves out SETTLE s only of a window that long, is not compared), or a case
of the reference has no input (`--subset` allows that); 2 when an input cannot be read or a case's recordings play different things; 0 otherwise. The `start_` metrics decide only with enough runs on a new
session on each side, and never make the code 3. Where the reference's cell has a start but fewer than five runs on a
new session, each `start_` line reads `"why": "too little live data"` and `live_runs`, those runs: no pass, no failure
and no margin, the cell and its window kept as they are. A case without any lag makes no reference. A metric decides only with enough runs on each side
that have a value of it; with fewer runs even a missing value decides nothing. `--layer headless` takes that layer's own rules.
`--lag-shift` is the layer's constant lag shift, 0 unless given; `fit` takes the median over the cases compared
with runs enough to decide, which hides any shift on one case alone; the lag's line gives the `shift` taken off.
README.md, "Comparing layers", lists what a 0 does not cover: among others a jump at A's turn, start or
stop, and how large one episode is.
"""
import argparse
import bisect
import csv
import gzip
import json
import math
import os
import pathlib
import re
import sys
import traceback

STEP = 1 / 60
VEL = 6                # grid points in a velocity's and a velocity change's 0.1 s
MOVING = 0.5           # A moves, m/s
RUNNING = 1.0          # A runs: back steps but those on a straight, holes, m/s
BACK_STRAIGHT = 0.01   # a run of back steps on a straight counts from this length, m: the self replica draws
                       # runs of 0.1-0.5 cm there that no headed observer draws
WARMUP = 25.0          # a window's start, measured apart from its steady part, s
START_WINDOW = 50.0    # in windows this long; a shorter one (a pause's repeat) is measured whole, s
SETTLE = 8.0           # position leaves out this much of a whole window: B's delay settles from the case before, s
SETTLE_WINDOW = 30.0   # in windows this long; a shorter one keeps all its motion, s
HITCH = 0.025          # an observer frame this long is a hitch, s (or 1.5 of its median frame time if longer)
SLOW_FRAME = 0.020     # an observer frame longer than this counts in b_frames20, s
LAG_STEPS = 54         # the lag is searched over 0 .. 0.9 s; a fit that ends on the last step is no measurement
JOIN_HOLE = 0.025      # holes of B this close (or 1.5 of its median frame time if longer) are one hole, when one of
                       # them reaches JOIN_LONG: one fresh frame inside a stall, s
JOIN_LONG = 0.3        # s: shorter holes on both sides of a fresh frame are states arriving at their rate, no stall
JOIN_GAP = 0.25        # holes of B this close, B not moving between them, are one hold, s
HOLD = 0.75            # a hole of B this long is a hold: the lag is fitted outside it and its catch-up, s (longer
                       # than the holes of the lossy links, up to 0.7 s, so those keep all their motion)
REST = 1.0             # a hold is over once A and B have both stood this long, s
FAST = 1.1             # B catches up while it is drawn faster than this many times A's median speed
ARRIVED = 0.25         # B has arrived within this of A's farthest point, m
EDGE = 1.0             # a window starts this long after both start and ends this long before either ends, s
MIN_WINDOW = 5.0       # s
JUMP = 0.4             # m/s per 0.1 s
JOIN = 5.0             # A may be drawn first this long after both clients record, s
GAP = 0.1              # B's samples further apart than this, and than 1.5 of its frame times there, leave A undrawn, s
NEAR = 0.4             # a turn: A's direction compared this far back (and, on back steps, each way), s
TURN_COS = 0.94        # a turn: the cosine of 20 degrees between those directions
STAND = 0.2            # a stop: A below MOVING this long, s
AFTER = 3.0            # Δv's parts: motion this long after A's last stop or turn follows it, s
PARTS = ('straight', 'after_stop', 'after_turn')
PAUSE = {'freeze_s': 2, 'rel_peak': 2, 'rel_fast_s': 2, 'rel_late_s': 2, 'rel_dv_max': 2,
         'rel_back_cm': 1, 'rel_over_cm': 1}  # a hold's numbers and their decimals
PAUSE_CASES = ('pause-1.0', 'pause-1.3', 'pause-1.5', 'pause-1.7', 'pause-1.8', 'pause-2.0',
               'pause-3.0')  # the cases of `cases.json` that hold a hop for HOLD or longer, once in a straight run
PAUSE_WORST = ('rel_back_cm', 'rel_over_cm')  # of several holds the largest counts, of the others the median
FULL_RUN = 0.8         # a run whose shortest window is under this share of the reference runs' stopped early
FULL_PAUSE = 0.4       # the same on the pause cases: how long the stand after a pause is recorded may differ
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


def point(v):
    """Whether `v` starts with three numbers, a position."""
    return isinstance(v, list) and len(v) >= 3 and all(number(x) for x in v[:3])


def new_tracks():
    a = {'t': [], 'x': [], 'z': []}
    b = {'t': [], 'x': [], 'z': [], 'dt': [], 'far': [], 'ex': [], 'delay': [], 'corr': [],
         'rendered': (math.inf, -math.inf),  # B's first and last frame, whether they draw A or not
         'fresh': ()}  # the segments known to start on a new Pulse session of the sender, `all` for every one
    return a, b


def bounds(A, B):
    """The time both clients record, from B's first drawing of A when that comes within JOIN of its start."""
    lo, hi = max(A['t'][0], B['rendered'][0]), min(A['t'][-1], B['rendered'][1])
    return max(lo, min(B['t'][0], lo + JOIN)), hi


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
        if not (pts and j == len(t) and t[j - 1] - t[i] < 1.0):  # an almost empty last 2 s: one late frame would tilt it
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
    """[(label, start, end)] of the marks: a case ends at its `:done`, at `done` or where the next case starts."""
    marks = meta.get('marks', [])
    out = []
    for i, m in enumerate(marks):
        n = m['name']
        if n.startswith('k=') and ':' not in n:
            label = n[2:]
            end = next((x['w'] for x in marks[i + 1:] if x['name'] in (f'k={label}:done', 'done')
                        or x['name'].startswith('k=') and ':' not in x['name']), marks[-1]['w'])
            out.append((label, max(m['w'] / 1000.0, lo), min(end / 1000.0, hi)))
    return out or [('all', lo, hi)]


def reconnected(meta):
    """The segments that a live run's `meta.json` says began on a new Pulse session of the sender (see the docstring)."""
    cases = meta.get('cases') if isinstance(meta.get('cases'), list) else []
    flows = [(obj(c).get('label'), obj(obj(c).get('flows')).get('a')) for c in cases]
    return (*(label for label, n in flows if number(n) and n >= 1),
            *(k.removesuffix('.reconnect') for k, v in obj(meta.get('replies')).items()
              if k.endswith('.reconnect') and number(obj(v).get('authenticated'))))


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
    B['fresh'] = reconnected(meta)
    ra = [o for o in read_jsonl(trace_file(run, 'a.jsonl')) if 't' in o and 'w' in o]
    for o, t in zip(ra, frame_clock(ra) if ra else []):
        p = o.get('p')
        if point(p):
            A['t'].append(t); A['x'].append(p[0]); A['z'].append(p[2])
    rb = [o for o in read_jsonl(trace_file(run, 'b.jsonl')) if 't' in o and 'w' in o]
    others = 0  # the frames that draw anyone
    if not wallet and any(len(o.get('r') or {}) > 1 for o in rb):
        raise SystemExit(f'{run}: b.jsonl draws several players and meta.json names no `aWallet`')
    clock = frame_clock(rb) if rb else []
    if rb:
        B['rendered'] = clock[0], clock[-1]
    for o, t in zip(rb, clock):
        r = o.get('r') or {}
        others += bool(r)
        v = next((val for k, val in r.items() if not wallet or k.lower() == wallet), None)
        if not point(v):
            continue
        B['t'].append(t); B['x'].append(v[0]); B['z'].append(v[2]); B['dt'].append(o['dt'] if number(o.get('dt')) else 0.0)
        B['far'].append(band_flag(v[4]) if len(v) > 4 else -1)
        B['ex'].append(int(v[5]) if len(v) > 5 and v[5] in (0, 1) else -1)
        B['delay'].append(v[6] if len(v) > 6 and number(v[6]) else -1)
        B['corr'].append(v[7] if len(v) > 7 and number(v[7]) else math.nan)
    if wallet and others and not B['t']:
        raise SystemExit(f'{run}: no frame of b.jsonl draws the source {wallet} that meta.json names')
    if not A['t'] or not B['t']:
        return A, B, []
    return A, B, trace_segments(meta, *bounds(A, B))


def number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def obj(v):
    """`v` when it is a JSON object, else an empty one."""
    return v if isinstance(v, dict) else {}


def wall_zero(rec):
    """The wall clock at a live recording's t = 0: the footer's `wallAtZero`, else the frames' median `wz`."""
    z = obj(rec['footer']).get('wallAtZero')
    if number(z):
        return float(z)
    wz = [f['wz'] for f in rec['frames'] if number(f.get('wz'))]
    return float(median(wz)) if wz else None


def read_live(path):
    """A live recording's lines by type."""
    r = {'header': {}, 'footer': None, 'frames': [], 'teleports': [], 'playbacks': []}
    for d in read_jsonl(path):
        typ = d.get('type')
        if typ in ('header', 'footer'):
            r[typ] = d
        elif typ == 'teleport':
            r['teleports'].append(d)
        elif typ in ('frame', 'playback') and number(d.get('t')):
            r[f'{typ}s'].append(d)
    return r


def merge_live(src_path, obs_path, label='live', fit_ms=0.0):
    """One `dcl-self-replica/2` recording from a live pair (see the docstring): `player` from the source's (the
    client that moves), `ghost` from the observer's frames of the source's wallet, with the observer's playback, all on
    the clock of the source's t = 0. `tSent` goes: the observer does not know when the source sent. A ghost frame
    whose playhead `tSrc`, at any offset of 0..`fit_ms`, lies outside the source's recording keeps its position
    but loses its playhead, so what is measured at the playhead leaves it out. Returns the lines."""
    s, o = read_live(src_path), read_live(obs_path)
    zs, zo = wall_zero(s), wall_zero(o)
    for z, path in ((zs, src_path), (zo, obs_path)):
        if z is None:
            raise SystemExit(f'{path}: no wall clock (`wz` on the frames or `wallAtZero` in the footer)')
    shift = zo - zs  # observer t + shift = source t
    source = str(s['header'].get('wallet') or '').lower()
    if not source:
        raise SystemExit(f'{src_path}: the header names no `wallet`, so the observer\'s frames of it cannot be told')
    peer = str(o['header'].get('peer') or '').lower()
    if peer and source != peer:
        raise SystemExit(f'{obs_path}: records the peer {peer}, not the source {source}')
    no_io = {'sent': 0, 'sentAnims': 0, 'movements': 0, 'teleports': 0, 'anims': 0}
    frames = [{'t': f['t'], 'dt': f.get('dt'), 'player': f['player'], 'ghost': None, 'io': no_io}
              for f in s['frames'] if isinstance(f.get('player'), dict)]
    if not frames:
        raise SystemExit(f'{src_path}: no frame carries the source\'s player')
    lo, hi = min(f['t'] for f in frames), max(f['t'] for f in frames)
    mode, others, outside, drawn = None, 0, 0, 0
    for f in o['frames']:
        g = f.get('ghost')
        if not isinstance(g, dict):
            continue
        if str(g.get('wallet') or '').lower() != source:
            others += 1
            continue
        play = obj(g.get('play'))
        t, t_src = f['t'] + shift, play.get('tSrc')
        t_src = t_src + shift if number(t_src) else None
        if not (lo <= t <= hi if t_src is None else lo + fit_ms / 1000 <= t_src <= hi):
            outside += 1
            t_src = None
        else:
            drawn += 1
        mode = mode or play.get('mode')
        frames.append({'t': t, 'dt': f.get('dt'), 'player': None,
                       'ghost': dict(g, play=dict(play, tSrc=t_src, tSent=None)), 'io': obj(f.get('io')) or no_io})
    if not drawn:
        raise SystemExit(f'{obs_path}: no frame draws the source playing within the source\'s recording; '
                         f'{others} ghost frames name another `ghost.wallet` or none, {outside} play outside '
                         f'the source\'s recording (the arguments swapped, or the wall clocks disagree)')
    frames.sort(key=lambda f: f['t'])
    header = {'type': 'header', 'format': 'dcl-self-replica/2',
              'clock': "real seconds since the source's recording started", 'offsetEast': 0,
              'delayMode': mode or o['header'].get('delayMode'), 'playback': o['header'].get('playback'),
              'net': {'profile': label, 'pulse': {'oneWayMs': 0, 'jitterMs': fit_ms}, 'live': True},
              'live': {'source': s['header'].get('wallet'), 'observer': o['header'].get('wallet'),
                       'observed': [f(x['t'] for x in o['frames']) + shift for f in (min, max)],
                       'shiftS': round(shift, 6), 'wzSource': zs, 'wzObserver': zo, 'otherPeerFrames': others,
                       'outsideFrames': outside}}
    footer = {'type': 'footer', 'frames': len(frames),
              'dropped': sum(obj(r['footer']).get('dropped') or 0 for r in (s, o))}
    # how the observer plays the source, on the source's clock
    playbacks = [dict(d, t=d['t'] + shift) for d in o['playbacks']]
    return [header, *s['teleports'], *playbacks, *({'type': 'frame', 'i': i, **f} for i, f in enumerate(frames)),
            footer]


def recording_header(path):
    """The header of a `dcl-self-replica/2` recording, else an empty object."""
    first = next(read_jsonl(path), {})
    return first if first.get('type') == 'header' and first.get('format') == 'dcl-self-replica/2' else {}


def travelled(path):
    p = [f['player']['pos'] for f in read_live(path)['frames'] if point(obj(f.get('player')).get('pos'))]
    return sum(math.hypot(b[0] - a[0], b[2] - a[2]) for a, b in zip(p, p[1:]))


def live_pair(run):
    """(source, observer) recordings of a live pair's dir, or None."""
    files = [p for p in recordings(run) if recording_header(p).get('wallet')]
    if len(files) != 2:
        return None
    if [p.name.split('.')[0] for p in files] == ['a', 'b']:
        return tuple(files)
    return tuple(sorted(files, key=travelled, reverse=True))


def from_live_pair(run, pair):
    """(A, B, segments) of a live pair on the wall clock, its segments by the dir's `meta.json` when it has one."""
    lines = merge_live(*pair)
    A, B, segments = from_recording(lines)
    zero = lines[0]['live']['wzSource']
    for track in (A, B):
        track['t'] = [t + zero for t in track['t']]
    B['rendered'] = tuple(t + zero for t in B['rendered'])
    segments = [(label, lo + zero, hi + zero) for label, lo, hi in segments]
    meta = run / 'meta.json'
    if segments and meta.exists():
        marks = json.loads(meta.read_text(encoding='utf-8'))
        B['fresh'] = reconnected(marks)
        segments = trace_segments(marks, *segments[0][1:])
    return A, B, segments


def from_recording(lines):
    """(A, B, segments) of a `dcl-self-replica/2` recording: its path or its objects."""
    name = lines if isinstance(lines, (str, os.PathLike)) else 'a recording'
    lines = [d for d in (read_jsonl(lines) if isinstance(lines, (str, os.PathLike)) else lines) if isinstance(d, dict)]
    if next((d for d in lines if d.get('type') == 'header'), {}).get('wallet'):
        # its own player and the one it watches: no trajectory in common
        raise SystemExit(f'{name}: one client of a live pair; give the dir that holds both recordings')
    A, B = new_tracks()

    def flag(v):
        return -1 if v is None else int(bool(v))

    frames = [d for d in lines if d.get('type') == 'frame' and number(d.get('t'))]
    for d in sorted(frames, key=lambda d: d['t']):  # one frame out of place costs itself, not all after it
        t = d['t']
        p = d.get('player') if isinstance(d.get('player'), dict) else {}
        if point(p.get('pos')) and (not A['t'] or t > A['t'][-1]):
            A['t'].append(float(t)); A['x'].append(p['pos'][0]); A['z'].append(p['pos'][2])
        g = d.get('ghost') if isinstance(d.get('ghost'), dict) else {}
        play = g.get('play') if isinstance(g.get('play'), dict) else {}
        if point(g.get('pos')) and (not B['t'] or t > B['t'][-1]):
            B['t'].append(float(t)); B['x'].append(g['pos'][0]); B['z'].append(g['pos'][2])
            B['dt'].append(d['dt'] if number(d.get('dt')) else 0.0)
            B['far'].append(far_band(play['interval']) if 'interval' in play else flag(play.get('farTier')))
            B['ex'].append(flag(play.get('extrapolating')))
            B['delay'].append(1000.0 * play['d'] if isinstance(play.get('d'), (int, float)) else -1)
            B['corr'].append(play['correction'] if number(play.get('correction')) else math.nan)
    if not A['t'] or not B['t']:
        return A, B, []
    # one client's every frame is B's; a merged pair's header tells when the observer rendered, an older one's does not
    live = next((d['live'] for d in lines if d.get('type') == 'header' and isinstance(d.get('live'), dict)), None)
    times = [d['t'] for d in frames] if live is None else live.get('observed') or B['t']
    B['rendered'] = min(times), max(times)
    if any(d.get('type') == 'header' and d.get('clock') == 'rig' for d in lines):  # each of its runs connects anew
        B['fresh'] = ('all',)
    return A, B, [('all', *bounds(A, B))]


def recordings(path):
    """The recordings of a dir; one also kept gzipped counts once."""
    return sorted([*path.glob('*.jsonl'), *(p for p in path.glob('*.jsonl.gz') if not p.with_suffix('').exists())])


def load(path):
    """[(name, (A, B, segments))] of an input: a live trace or pair dir, a recording or a dir of recordings; an
    input without any is refused."""
    path = pathlib.Path(path)
    if not path.exists():
        raise SystemExit(f'{path}: no such input')
    if path.is_file():
        return [(str(path), from_recording(path))]
    for run in (path, path / 'rec'):
        pair = live_pair(run)
        if pair:
            return [(str(path), from_live_pair(run, pair))]
    if trace_file(path, 'b.jsonl') or trace_file(path / 'rec', 'b.jsonl'):
        return [(str(path), from_trace(path))]
    if not recordings(path):
        raise SystemExit(f'{path}: holds no recording')
    return [(str(p), from_recording(p)) for p in recordings(path)]


# ----------------------------------------------------------------------------------------- metrics

def velocity(xs, zs):
    v = [None] * len(xs)
    for k in range(VEL, len(xs)):
        v[k] = ((xs[k] - xs[k - VEL]) / (VEL * STEP), (zs[k] - zs[k - VEL]) / (VEL * STEP))
    return v


def per_min(n, secs):
    return round(n / (secs / 60), 2) if secs > 0 else math.nan


def undrawn(B):
    """The indices of B's samples that follow a time in which it rendered frames but did not draw A."""
    t, dt = B['t'], B['dt']
    return {i for i in range(1, len(t)) if t[i] - t[i - 1] > max(GAP, 1.5 * dt[i - 1], 1.5 * dt[i])}


def unseen(B, t0, n):
    """Per point of a window's grid of `n` from `t0`, whether B does not draw A there, and whether its velocity change
    there reaches back to such a point."""
    bt = B['t']
    g = [t0 + k * STEP for k in range(n)]
    gone = [q < bt[0] or q > bt[-1] for q in g]
    blurred = [q < bt[0] + 2 * VEL * STEP and gone[0] or q > bt[-1] for q in g]
    for i in undrawn(B):
        for m in range(max(0, int((bt[i - 1] - t0) / STEP)), min(n, math.ceil((bt[i] - t0) / STEP) + 2 * VEL)):
            gone[m] = gone[m] or bt[i - 1] < g[m] < bt[i]
            blurred[m] = blurred[m] or g[m] > bt[i - 1]
    return gone, blurred


def behind(path, i, shift):
    """`path` `shift` grid steps before its point `i`, straight between its points; `shift` need not be whole."""
    m = i - math.floor(shift)
    part = shift - math.floor(shift)
    return path[m] - part * (path[m] - path[m - 1]) if part else path[m]


def fine_lag(ax, az, bx, bz, moving, k, held):
    """The shift, in grid steps, between k - 1 and k + 1 (within the search) with the smallest mean distance of
    B's drawing to A's path, linear between grid points, over the points where A moves at the shift k and
    neither a hold nor a time undrawn is on (`held`): a golden-section search, kept only where it beats k itself."""
    n = len(ax)
    lo, hi = max(0, k - 1), min(LAG_STEPS - 1, k + 1)
    pts = [i for i in range(hi, n) if moving[i - k] and not held[i]]

    def mean_d(s):
        return sum(math.hypot(bx[i] - behind(ax, i, s), bz[i] - behind(az, i, s)) for i in pts) / len(pts)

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


def whole_lag(ax, az, bx, bz, moving, held):
    """(k, mean distance) of the whole grid step k (0 <= k < LAG_STEPS) whose shift of A's path has the smallest mean
    distance to B's drawing over the points where A, shifted, moves and `held` is off; None where no shift has 30."""
    best = None
    for k in range(LAG_STEPS):
        d = [math.hypot(bx[i] - ax[i - k], bz[i] - az[i - k]) for i in range(k, len(ax)) if moving[i - k] and not held[i]]
        if len(d) >= 30 and (best is None or sum(d) / len(d) < best[1]):
            best = (k, sum(d) / len(d))
    return best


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


def hole_runs(A, B, i0, i1, lag, gaps):
    """[(start, end, seconds)] of B's frames i0..i1 drawn past the newest state from while A runs, `lag` s earlier (see
    `hole_pm` in the docstring); `seconds` counts while A runs at 1 m/s or more, `end` does not stop where A slows. A
    time undrawn (`gaps`) ends a run past the newest state. Within one, A's running again after it slowed adds to the
    hole, after a stand (STAND) it starts a hole of its own, the one before ending where A stood."""
    bt = B['t']

    def a_speed(q):
        return math.hypot(interp(A['t'], A['x'], q) - interp(A['t'], A['x'], q - 0.1),
                          interp(A['t'], A['z'], q) - interp(A['t'], A['z'], q - 0.1)) / 0.1

    out, start, pieces = [], None, []

    def close(s, e):
        """One piece of a run past the newest state, from `s` to `e`, added to the run's piece before."""
        q = s - lag
        if a_speed(q + 0.05) >= RUNNING and a_speed(q + 0.15) >= RUNNING:
            run = s if a_speed(q) >= RUNNING else s + 0.05  # A may only start to run as the hole does
            end = run
            while end < e and a_speed(end - lag) >= RUNNING:
                end += STEP
            piece = (s, e, max(0.0, min(end, e) - run))
            if pieces:
                pieces[-1] = (pieces[-1][0], e, pieces[-1][2] + piece[2])
            else:
                pieces.append(piece)

    def finish():
        out.extend(pieces)
        pieces.clear()

    still, stand = None, None  # where A, at the lag, last went below MOVING within the run, and the last stand's start
    for i in range(i0, i1):
        on = B['ex'][i] == 1
        if start is not None and i in gaps:
            close(bt[start], bt[i - 1])
            finish()
            start = None
        if start is not None and on:
            v = a_speed(bt[i] - lag)
            if v < MOVING:
                still = bt[i] if still is None else still
                stand = still if bt[i] - still >= STAND - 1e-9 else stand
            else:
                still = None
            # the flag may stay up through A's turn or stand: where A runs again under it, a piece starts; after a
            # stand, the hole before ends where A stood, so that two short stalls around it do not add up
            if start < i - 1 and a_speed(bt[i - 1] - lag) < RUNNING <= v:
                close(bt[start], bt[i - 1] if stand is None else max(bt[start], stand))
                if stand is not None:
                    finish()
                start, still, stand = i, None, None
        if on and start is None:
            start, still, stand = i, None, None
        if start is not None and (not on or i == i1 - 1):
            close(bt[start], bt[min(i if not on else i + 1, len(bt) - 1)])
            finish()
            start = None
    # one fresh frame inside a stall leaves it one hole; a joined hole joins no third, so that states arriving one a
    # frame apart, each drawn on one frame, make no one long hole of a steady run
    dts = [B['dt'][i] for i in range(i0, i1) if B['dt'][i] > 0]
    join = max(JOIN_HOLE, 1.5 * percentile(dts, 50)) if dts else JOIN_HOLE
    def joins(a, b):  # b follows a across one fresh frame, and one of them is long enough to be a stall
        return b[0] - a[1] <= join + 1e-9 and max(a[1] - a[0], b[1] - b[0]) >= JOIN_LONG - 1e-9

    joined, i = [], 0
    while i < len(out):
        h = out[i]
        # a short hole just before a stall leaves the join to the stall's own two parts
        if i + 1 < len(out) and joins(h, out[i + 1]) and not (
                h[1] - h[0] < JOIN_LONG and i + 2 < len(out) and joins(out[i + 1], out[i + 2])):
            nxt = out[i + 1]  # the fresh frame's own time counts where A still runs after it
            joined.append((h[0], nxt[1], h[2] + (nxt[0] - h[1] if nxt[2] else 0.0) + nxt[2]))
            i += 2
        else:
            joined.append(h)
            i += 1
    return joined


def find_holds(A, B, i0, i1, t0, speed, speed_b, lag, gaps):
    """The holds of a window (see the docstring), in grid points: `start` and `end` of the hole; `caught`, where B
    next stands once it has moved again (the lag is fitted up to `start` and from `caught`); `rest`, where A and B
    have both stood for REST; the window's end for either that does not come. The next hold's start ends both."""
    n = len(speed)
    holes = []  # (start, end, seconds): holes JOIN_GAP apart that B did not move between are one, a fresh frame in a stall
    for s, e, secs in hole_runs(A, B, i0, i1, lag, gaps):
        start, end = max(0, int((s - t0) / STEP)), min(n, math.ceil((e - t0) / STEP))
        if holes and start - holes[-1][1] <= round(JOIN_GAP / STEP) and \
                all(v < MOVING for v in speed_b[holes[-1][1]:start + 1]):
            start, _, before = holes.pop()
            secs += before
        holes.append((start, end, secs))
    out = []
    for start, end, secs in holes:
        if secs < HOLD:
            continue
        if out:  # B, never standing between two holds of one run, catches up from the first until the second
            out[-1]['caught'] = min(out[-1]['caught'], start)
            out[-1]['rest'] = min(out[-1]['rest'], start)
        i = end
        while i < n and speed_b[i] < MOVING:
            i += 1
        caught, still = n, 0
        for m in range(i, n):
            still = still + 1 if speed_b[m] < MOVING else 0
            if still >= round(STAND / STEP):
                caught = m + 1
                break
        rest, still = n, 0
        for m in range(end, n):
            still = still + 1 if speed[m] < MOVING and speed_b[m] < MOVING else 0
            if still >= round(REST / STEP):
                rest = m + 1
                break
        out.append({'start': start, 'end': end, 'caught': caught, 'rest': rest})
    return out


def pause(hold, ax, az, bx, bz, va, speed, speed_b, vb):
    """How B draws one hold and the catch-up after it (`freeze_s` and the `rel_` metrics of the docstring)."""
    start, end, rest = hold['start'], hold['end'], hold['rest']
    out = dict.fromkeys(PAUSE, math.nan)
    # the freeze: B's longest stand that begins in the hole and ends with B moving again
    freeze, release, i, stuck = 0, None, start, False
    while i < rest:
        if speed_b[i] >= MOVING:
            i += 1
            continue
        j = i
        while j < rest and speed_b[j] < MOVING:
            j += 1
        if i <= end and j < rest and j - i > freeze:
            freeze, release = j - i, j
        stuck = stuck or (i <= end and j >= rest)
        i = j
    if not stuck:  # a stand that never ends has no length
        out['freeze_s'] = freeze * STEP
    release = end if release is None else release
    run = [m for m in range(start, rest) if speed[m] >= MOVING]
    if release >= rest or not run:
        return out
    pace = percentile([speed[m] for m in run], 50)
    m = next(m for m in run if speed[m] >= 0.9 * pace)
    ux, uz = va[m][0] / speed[m], va[m][1] / speed[m]
    along = [bx[m] * ux + bz[m] * uz for m in range(rest)]
    far = max(ax[m] * ux + az[m] * uz for m in range(start, rest))
    out['rel_peak'] = max(speed_b[release:rest])
    out['rel_fast_s'] = STEP * sum(1 for v in speed_b[release:rest] if v > FAST * pace)
    back = cur = 0.0
    for m in range(release + 1, rest):
        cur = max(0.0, cur + along[m - 1] - along[m]) if along[m] < along[m - 1] else 0.0
        back = max(back, cur)
    out['rel_back_cm'] = 100 * back
    out['rel_over_cm'] = 100 * max(0.0, max(along[release:]) - far)
    out['rel_dv_max'] = max((math.hypot(vb[m][0] - vb[m - VEL][0], vb[m][1] - vb[m - VEL][1])
                             for m in range(max(release, 2 * VEL), rest)), default=math.nan)
    arrived = next((m for m in range(release, rest) if abs(far - along[m]) < ARRIVED), None)
    if arrived is not None:
        out['rel_late_s'] = (arrived - run[-1]) * STEP
    return out


def window(A, B, t0, t1):
    """The metrics of one window (see the docstring), None when it is too short or A barely moves."""
    raw = split_raw(A, B, t0, t1)
    return summarize(raw) if raw else None


def split_raw(A, B, t0, t1):
    """`window_raw` of a window's steady part with that of its start, WARMUP long, under `start`; of all of a window
    shorter than START_WINDOW, or with nothing to measure after its start, with no start."""
    if t1 - t0 >= START_WINDOW:
        raw = window_raw(A, B, t0 + WARMUP, t1, is_part=True)
        if raw:
            return {**raw, 'window_s': t1 - t0, 'whole_s': t1 - t0, 'split': True,
                    'undrawn_s': STEP * sum(unseen(B, t0, int((t1 - t0) / STEP))[0]),
                    'start': window_raw(A, B, t0, t0 + WARMUP, is_part=True)}
    return window_raw(A, B, t0, t1, SETTLE if t1 - t0 >= SETTLE_WINDOW else 0.0)


def window_raw(A, B, t0, t1, settle=0.0, is_part=False):
    """What one window's metrics are made of: the distances, velocity changes, holes and overshoots themselves
    and the counts and seconds behind each rate, so that runs pool (`pool`) before they summarize. The distances
    leave out the first `settle` seconds. A window's part (`is_part`) in which B does not draw A as it moves is no part with
    nothing to measure: it has values of what needs no lag."""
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

    vb = velocity(bx, bz)
    speed_b = [math.hypot(*v) if v else 0.0 for v in vb]
    bt = B['t']
    i0, i1 = bisect.bisect_left(bt, t0), bisect.bisect_right(bt, t1)
    delays = [B['delay'][i] for i in range(i0, i1) if B['delay'][i] > 0]
    # the grid points at which B does not draw A, and those whose velocity change reaches back to one
    gaps = undrawn(B)
    gone, blurred = unseen(B, t0, n)
    if delays:
        hold_lag = percentile(delays, 50) / 1000
    elif any(B['ex'][i] == 1 for i in range(i0, i1)):  # no delay recorded: a first lag over B's drawing of new states
        past = [B['ex'][max(0, bisect.bisect_right(bt, q) - 1)] == 1 for q in g]
        first = whole_lag(ax, az, bx, bz, moving, [a or b for a, b in zip(gone, past)])
        hold_lag = first[0] * STEP if first and 0 < first[0] < LAG_STEPS - 1 else 0.0
    else:
        hold_lag = 0.0  # B records no drawing past the newest state: no hole, no hold
    holds = find_holds(A, B, i0, i1, t0, speed, speed_b, hold_lag, gaps)
    held = list(gone)
    for h in holds:
        for i in range(h['start'], h['caught']):
            held[i] = True

    best = whole_lag(ax, az, bx, bz, moving, held)
    if best is None and not holds and not (is_part and any(m and u for m, u in zip(moving, gone))):
        return None
    k = best[0] if best else LAG_STEPS - 1
    fine = fine_lag(ax, az, bx, bz, moving, k, held)
    # at either end the best shift may lie past the search: no lag, and nothing that reads A at it
    measured = best is not None and LAG_TOL < fine < LAG_STEPS - 1 - LAG_TOL
    lag = k * STEP  # every metric but the lag itself and the position reads A at the whole-step shift
    run_k = k if measured else min(n, round(percentile(delays, 50) / 1000 / STEP)) if delays else n
    if not measured:
        moving = [False] * n
    errs = [math.hypot(bx[i] - behind(ax, i, fine), bz[i] - behind(az, i, fine))
            for i in range(max(k, math.ceil(fine), round(settle / STEP)), n) if moving[i - k] and not gone[i]]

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
        if not steady[i] or blurred[i] or vb[i] is None or vb[i - VEL] is None:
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

    back_n, back_stop_n, back_turn_n, back_cur, back_max, run_s = 0, 0, 0, 0.0, 0.0, 0.0
    # on a straight A only has to move, as in Δv's: at RUNNING a steady ride at about that speed is all or nothing
    back_straight_n, straight_cur, straight_from, back_straight_max, straight_s = 0, 0.0, None, 0.0, 0.0
    ex_n = mov_n = 0
    for i in range(max(i0, 1), i1 if measured else 0):
        j = int((bt[i] - lag - t0) / STEP)
        if j < 6 or j >= n or va[j] is None:
            back_cur = straight_cur = 0.0
            continue
        s = speed[j]
        if s >= MOVING and B['ex'][i] >= 0:
            mov_n += 1
            ex_n += B['ex'][i] == 1
        if s < MOVING or i in gaps:
            back_cur = straight_cur = 0.0
            continue
        kd = kind(j)
        along = (B['x'][i] - B['x'][i - 1]) * va[j][0] / s + (B['z'][i] - B['z'][i - 1]) * va[j][1] / s
        if kd == 'straight':
            straight_s += bt[i] - bt[i - 1]
        if along < -0.001:
            if straight_cur == 0.0:
                straight_from = kd
            straight_cur -= along
            if straight_from == 'straight':
                back_straight_n += straight_cur >= BACK_STRAIGHT > straight_cur + along
                back_straight_max = max(back_straight_max, straight_cur)
        else:
            straight_cur = 0.0
        if s < RUNNING:
            back_cur = 0.0
            continue
        run_s += bt[i] - bt[i - 1]
        if along < -0.001:
            if back_cur == 0.0:
                back_n += 1
                back_stop_n += kd == 'stop'
                back_turn_n += kd == 'turn'
            back_cur -= along
            back_max = max(back_max, back_cur)
        else:
            back_cur = 0.0

    overs, cut, j = [], 0, 30
    while measured and j < n:  # to the window's end: a stop with less than its 0.4 s of standing left counts as cut
        if speed[j - 1] >= 0.2 and speed[j] < 0.2 and all(s < 0.2 for s in speed[j:j + 24]):
            jj = j - 1
            while jj > 0 and speed[jj] < 2.0 and j - jj < 40:
                jj -= 1
            # A moving again within the 0.8 s ends the reading 0.1 s before it does, at the lag: a B whose delay
            # fell a little since the lag fit draws A's restart early, which is no overshoot
            again = next((m for m in range(j + 24, min(n, j + 49)) if speed[m] >= 0.2), None)
            end = j + 48 if again is None else again - 1 - VEL
            if speed[jj] >= 2.0 and va[jj] is not None and (j >= n - 60 or end + k > n - 1):
                cut += 1  # a stop the window ends too soon after to read its overshoot, at the lag too
            elif speed[jj] >= 2.0 and va[jj] is not None:
                ux, uz = va[jj][0] / speed[jj], va[jj][1] / speed[jj]
                # A's farthest point along that direction, from the start of the 0.1 s whose velocity is jj's,
                # so that A's own slide back (down a slope) after the stop counts as no overshoot of B's
                rest = max(ax[m] * ux + az[m] * uz for m in range(max(0, jj - VEL), min(n - 1, end) + 1))
                lo, hi = j + k - 18, min(n - 1, end + k)
                if lo > 0 and not any(gone[lo:hi + 1]):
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
    # holes: B past the newest state while A runs, at B's own delay
    holes = [cut for _, _, cut in hole_runs(A, B, i0, i1, percentile(delays, 50) / 1000 if delays else lag,
                                           gaps)] if delays or measured else []
    # a field that no frame records leaves its rates no seconds, so they have no value rather than a 0
    a_run_s = STEP * sum(1 for i in range(run_k, n) if speed[i - run_k] >= RUNNING and not gone[i]) \
        if any(B['ex'][i] >= 0 for i in range(i0, i1)) else 0.0
    undrawn_s = STEP * sum(gone)
    tiers = [(bt[i], B['far'][i]) for i in range(i0, i1) if B['far'][i] >= 0]
    def drawn_s(lo, hi):  # the time from lo to hi in which B draws A
        return hi - lo - STEP * sum(1 for m in range(n) if gone[m] and lo < g[m] < hi)

    b_s = drawn_s(bt[i0], bt[i1 - 1]) if i1 - i0 > 60 and any(number(B['corr'][i]) for i in range(i0, i1)) else 0.0

    return {
        'runs': 1, 'secs': t1 - t0, 'window_s': t1 - t0, 'whole_s': t1 - t0, 'undrawn_s': undrawn_s, 'lags': [fine * STEP] if measured else [], 'errs': errs,
        'holds': [pause(h, ax, az, bx, bz, va, speed, speed_b, vb) if not any(gone[h['start']:h['rest']])
                  else dict.fromkeys(PAUSE, math.nan) for h in holds],  # a line drawn across a gap is no motion
        'dvs': dvs, 'jumps': jumps,
        **{f'dvs_{p}': dv_parts[p] for p in PARTS},
        'steady_s': steady_s, 'hitch_s': hitch_s, 'back_n': back_n, 'run_s': run_s, 'back_max': back_max,
        'back_straight_n': back_straight_n, 'straight_s': straight_s, 'back_straight_max': back_straight_max,
        'back_stop_n': back_stop_n, 'back_turn_n': back_turn_n, 'overs': overs, 'stops_cut': cut,
        'holes': holes, 'a_run_s': a_run_s, 'ex_n': ex_n, 'mov_n': mov_n,
        'corr_n': corr_n if b_s else 0, 'b_s': b_s, 'corr_max': corr_max,
        'hold_corr_n': corr_n if b_s and holds else 0,  # what a window without a hold corrects counts in no hold
        'hold_tier_flips': sum(1 for m in range(1, len(tiers)) if tiers[m][1] != tiers[m - 1][1]) if holds else 0,
        'far_n': len(tiers), 'far_on': sum(1 for _, f in tiers if f == 1),
        'tier_flips': sum(1 for m in range(1, len(tiers)) if tiers[m][1] != tiers[m - 1][1]),
        'tier_s': drawn_s(tiers[0][0], tiers[-1][0]) if len(tiers) > 60 else 0.0,
        'delays': delays, 'frames': len(dts), 'frame_s': sum(dts),
        'hitch_frames': sum(1 for x in dts if x > long_frame),
        'slow20_frames': sum(1 for x in dts if x > SLOW_FRAME),
        'split': False, 'start': None,
    }


LISTS = ('lags', 'holds', 'errs', 'dvs', 'overs', 'holes', 'delays', *(f'dvs_{p}' for p in PARTS))
MINS = ('window_s', 'split', 'fresh')
MAXES = ('back_max', 'back_straight_max', 'corr_max')


def pool(raws):
    """The windows of several runs as one: their values together, their counts and seconds summed."""
    raws = [r for r in raws if r]
    if not raws:
        return None
    out = {}
    for key in raws[0]:
        if key in ('shares', 'play', 'repeats'):  # one run's own, see `case_runs`
            continue
        if key == 'start':
            out[key] = pool([r[key] for r in raws])
        elif key in LISTS:
            out[key] = [v for r in raws for v in r[key]]
        elif key in MAXES:
            out[key] = max(r[key] for r in raws)
        elif key in MINS:
            out[key] = min(r[key] for r in raws)
        else:
            out[key] = sum(r[key] for r in raws)
    return out


def summarize(raw):
    """The metrics (`FIELDS`, see the docstring) of a window or of runs pooled: percentiles over all their
    values, rates over all their seconds, maxima over all; a pool's lag is the median of its runs' lags."""
    holes, overs, delays = raw['holes'], raw['overs'], raw['delays']
    steady_s, hitch_s = raw['steady_s'], raw['hitch_s']
    lagged = bool(raw['lags'])  # without a lag nothing that reads A at it has a value

    def at_lag(v):
        return v if lagged else math.nan

    return {
        'secs': round(raw['secs'], 1),
        'window_s': round(raw['window_s'], 1),
        'undrawn_share': round(raw['undrawn_s'] / raw['whole_s'], 4),
        'lag_ms': rounded(1000 * median(raw['lags']), None),
        'pos_p50_cm': rounded(100 * percentile(raw['errs'], 50), 1),
        'pos_p95_cm': rounded(100 * percentile(raw['errs'], 95), 1),
        'dv_p50_steady': rounded(percentile(raw['dvs'], 50), 3),
        'dv_p95_steady': rounded(percentile(raw['dvs'], 95), 2),
        'dv_p99_steady': rounded(percentile(raw['dvs'], 99), 2),
        'jumps04_pm': per_min(raw['jumps'], steady_s),
        'steady_s': at_lag(round(steady_s, 1)),
        'hitch_share': round(hitch_s / (hitch_s + steady_s), 3) if hitch_s + steady_s else math.nan,
        'back_pm': per_min(raw['back_n'], raw['run_s']),
        'back_max_cm': at_lag(round(100 * raw['back_max'], 1)),
        'back_straight_pm': per_min(raw['back_straight_n'], raw['straight_s']),
        'back_straight_max_cm': at_lag(round(100 * raw['back_straight_max'], 1)),
        'back_stop_n': at_lag(raw['back_stop_n']),
        'back_turn_n': at_lag(raw['back_turn_n']),
        'stops': at_lag(len(overs)),
        'stop_over_max_cm': round(100 * max(overs), 1) if overs else math.nan,
        'hole_pm': per_min(sum(1 for h in holes if h >= 0.1), raw['a_run_s']),
        'hole300_pm': per_min(sum(1 for h in holes if h >= 0.3), raw['a_run_s']),
        'hole_max_ms': round(1000 * max(holes, default=0.0)) if raw['a_run_s'] else math.nan,
        'extrap_moving': round(raw['ex_n'] / raw['mov_n'], 3) if raw['mov_n'] else math.nan,
        'corr025_pm': per_min(raw['corr_n'], raw['b_s']) if raw['b_s'] else math.nan,
        'corr_max_m': round(raw['corr_max'], 2) if raw['b_s'] else math.nan,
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
            (f'dv_{p}_s', at_lag(round(STEP * len(raw[f'dvs_{p}']), 1))))},
        'holds': len(raw['holds']),
        'corr025_per_hold': rounded(raw['hold_corr_n'] / len(raw['holds']), 2) if raw['holds'] and raw['b_s'] else math.nan,
        'tier_per_hold': rounded(raw['hold_tier_flips'] / len(raw['holds']), 2) if raw['holds'] and raw['tier_s'] else math.nan,
        'stops_cut': raw['stops_cut'],
        **{f: rounded((worst if f in PAUSE_WORST else median)([h[f] for h in raw['holds']]), digits)
           for f, digits in PAUSE.items()},
        **start_metrics(raw['start']),
    }


def start_metrics(raw):
    """The `start_` metrics of a window's start, NaN for a window without one."""
    own = summarize(raw) if raw else dict.fromkeys(START, math.nan)
    return {f'start_{f}': own[f] for f in START}


def rounded(x, digits):
    """`x` rounded, NaN kept as `math.nan` itself, so that two rows without a value compare equal."""
    return math.nan if x != x else round(x, digits)


def worst(values):
    return max((v for v in values if v == v), default=math.nan)


def sd(values):
    """The sample standard deviation of the values that are numbers; NaN for fewer than two."""
    v = [x for x in values if x is not None and x == x]
    if len(v) < 2:
        return math.nan
    mean = sum(v) / len(v)
    return math.sqrt(sum((x - mean) ** 2 for x in v) / (len(v) - 1))


def lone_run(values):
    """(i, s) of the values (None or NaN where a run has none): i the index of the one whose leaving out shrinks their
    sample standard deviation most, s the deviation without it; (None, NaN) for fewer than three values."""
    have = [(i, x) for i, x in enumerate(values) if x is not None and x == x]
    if len(have) < 3:
        return None, math.nan
    return min(((i, sd([x for j, x in have if j != i])) for i, _ in have), key=lambda t: t[1])


def median(values):
    s = sorted(v for v in values if v == v)
    if not s:
        return math.nan
    h = len(s) // 2
    return s[h] if len(s) % 2 else (s[h - 1] + s[h]) / 2


def shares(raws):
    """{field: the share of a run's windows, or for a pause's own fields of their holds, that have a value of it}:
    pooled, the ones without a value would not show. A window without a hold counts as a hold without values."""
    own = [summarize(r) for r in raws]
    out = {f: sum(1 for m in own if m[f] == m[f]) / len(own) for f in FIELDS}
    holds = [h for r in raws for h in r['holds'] or [dict.fromkeys(PAUSE, math.nan)]]
    out.update({f: sum(1 for h in holds if h[f] == h[f]) / len(holds) for f in PAUSE})
    return out


START = ('lag_ms', 'pos_p95_cm', 'dv_p95_steady', 'dv_p99_steady', 'jumps04_pm', 'steady_s', 'back_pm',
         'stop_over_max_cm', 'stops_cut', 'hole300_pm', 'corr025_pm', 'tier_pm', 'delay_p50_ms', 'undrawn_share')
FIELDS = ['secs', 'lag_ms', 'pos_p50_cm', 'pos_p95_cm', 'dv_p50_steady', 'dv_p95_steady', 'dv_p99_steady',
          *(f for p in PARTS for f in (f'dv_p50_{p}', f'dv_p95_{p}', f'dv_p99_{p}', f'dv_{p}_s')),
          'jumps04_pm', 'steady_s', 'hitch_share', 'back_pm', 'back_max_cm', 'back_straight_pm',
          'back_straight_max_cm', 'back_stop_n', 'back_turn_n', 'stops', 'stops_cut', 'stop_over_max_cm', 'hole_pm',
          'hole300_pm', 'hole_max_ms', 'extrap_moving', 'corr025_pm', 'corr_max_m', 'far_share', 'tier_pm',
          'delay_p50_ms', 'b_fps', 'b_hitch_frames', 'b_frames20', 'undrawn_share', 'window_s', 'holds', 'corr025_per_hold', 'tier_per_hold', *PAUSE,
          *(f'start_{f}' for f in START)]
OVERSHOOT = 20.0  # cm: a stop drawn this far past A's rest point is an overshoot episode
STOP_STAND = 2.2  # s of standing a recording needs after a stop to read its overshoot: 1 s in the window, the window's
                  # 1 s edge, and the 0.1 s of a velocity and the stop's 0.1 s settling


def known_start(raw):
    """A run's `raw` with its start only where it is known to have played the case on a new session."""
    return raw if raw.get('fresh') else {**raw, 'fresh': False, 'start': None}


def cell(raws, extra=None, names=None):
    """One case on one layer over its runs (each a `window_raw`): `n`, the runs; each of `FIELDS` pooled over
    every run's values and seconds, and as `<field>_med`, the median of the runs' own; `stop_over_share20`, the
    share of the runs with stops whose largest overshoot passes 20 cm; `b_frames20_runs`, each run's share of
    observer frames longer than 20 ms, the covariate of its jumps; `stop_runs`, each run's (`stop_over_max_cm`,
    `stops_cut`); `runs_with`, per field, how many runs have a
    value of it; `share_with`, per field, the mean of the runs' `shares`; `sd`, per field, the standard deviation of
    the runs' own values; `lone`, per field of a `spread` rule, the run (of `names`) without which that is least, that
    deviation and the pooled value without it; `split`, whether the runs have a start; `fresh`, how many of them
    played it on a new session, the runs that the `start_` fields' shares are of. `extra` ({key: value}) adds what the
    session measures outside the recordings, as the median of Pulse resyncs per run or a binary outcome's share."""
    raws = [known_start(r) for r in raws if r]
    runs = [summarize(r) for r in raws]
    out = {'n': len(raws)}
    if raws:
        out.update(summarize(pool(raws)))
    for f in FIELDS:
        out[f'{f}_med'] = median([r[f] for r in runs])
    overs = [r['stop_over_max_cm'] for r in runs if r['stop_over_max_cm'] == r['stop_over_max_cm']]
    out['stop_over_share20'] = sum(1 for v in overs if v > OVERSHOOT) / len(overs) if overs else math.nan
    out['b_frames20_runs'] = [r['b_frames20'] for r in runs]
    out['stop_runs'] = [(r['stop_over_max_cm'], r['stops_cut']) for r in runs]
    out['start_stop_runs'] = [(r['start_stop_over_max_cm'], r['start_stops_cut']) for r in runs]
    out['runs_with'] = {f: sum(1 for r in runs if r[f] == r[f]) for f in FIELDS}
    out['sd'] = {f: sd([r[f] for r in runs]) for f in FIELDS}
    out['lone'] = {}
    for f in sorted({field_of(r.metric) for r in AGREE if r.kind == 'spread'}):
        i, alone = lone_run([r[f] for r in runs])
        if i is not None:
            out['lone'][f] = {'run': names[i] if names else f'run {i + 1}', 'sd': alone,
                              'value': summarize(pool([r for j, r in enumerate(raws) if j != i]))[f]}
    if raws:
        own = [r.get('shares') or shares([r]) for r in raws]
        out['share_with'] = {f: sum(s[f] for s in own) / len(own) for f in FIELDS}
        began = [r['fresh'] for r in raws]
        out['split'], out['fresh'] = any(r.get('split') for r in raws), sum(began)
        for f in START:
            out['share_with'][f'start_{f}'] = sum(s[f'start_{f}'] for s, new in zip(own, began) if new) / max(1, sum(began))
    out.update(extra or {})
    return out


# ----------------------------------------------------------------------------------------- agreement

MIN_RUNS = 5   # runs on each side before a comparison counts
LONE = 0.5     # a reference run without which its spread is under this share of itself holds most of it
EPS = 1e-9
UNDRAWN = 0.002  # the share of a window A may be undrawn: no headed run leaves the player undrawn
TOO_LITTLE_LIVE = 'too little live data'  # a start the reference has too few runs on a new session of to judge


def field_of(metric):
    return 'stop_over_max_cm' if metric == 'stop_over_share20' else metric.removesuffix('_med')


def runs_of(c, metric):
    """How many of a cell's runs should have a value of `metric`: all, or for the start's those on a new session."""
    n = c.get('n', 0)
    return c.get('fresh', n) if metric.startswith('start_') else n


def runs_with(c, metric):
    """How many of a cell's runs have a value of `metric`; all of them for what the cell does not count."""
    return (c.get('runs_with') or {}).get(field_of(metric), c.get('n', 0))


def share_with(c, metric):
    """The share of a cell's repeats or holds with a value of `metric`, each run weighing the same; of its runs, for a
    cell or a reference that does not record it."""
    share = (c.get('share_with') or {}).get(field_of(metric))
    return runs_with(c, metric) / c['n'] if share is None and c.get('n') else share or 0.0


def lacking(layer, headed, metric):
    """Whether a smaller share of the layer's repeats or holds than of the headed ones has a value of `metric`."""
    return share_with(layer, metric) < share_with(headed, metric) - EPS


class Rule:
    """How a layer's value of `metric` (a key of `cell`) must stand to the headed reference's:
    tol    |layer - headed| <= max(floor, frac * |headed|)
    zero   the same, except that a headed 0 asks for exactly 0
    spread |layer - headed| <= max(floor, frac * s * sqrt(1/m + 1/n)): s is the standard deviation of the reference
           runs' own values (`sd`), n how many of its runs have one and m how many of the layer's. Where leaving one
           reference run out halves s (`lone`, LONE) and the verdict on its spread and pooled value without it
           differs, it is left undecided
    lag    |layer - headed - the layer's constant shift| <= floor
    exact  layer == headed (a binary outcome or a share of them)
    diag   compared for the record only, never fails
    `cases` changes the rule for named cases: {case: {'floor': .., 'frac': .., 'kind': ..}}, or for one layer
    on a case: {(layer, case): ..}, which comes first. `runs` is how
    many runs each side needs before the comparison decides (MIN_RUNS unless a metric's noise needs more), and
    `more` the cases that need another number of them: {case: runs}.
    `only` names the cases the rule is for; the others leave it out."""

    def __init__(self, metric, kind, floor=0.0, frac=0.0, cases=None, runs=MIN_RUNS, only=None, more=None):
        self.metric, self.kind, self.floor, self.frac, self.cases = metric, kind, floor, frac, cases or {}
        self.runs, self.only, self.more = runs, only, more or {}

    def needs(self, case):
        return self.more.get(case, self.runs)

    def at(self, case, layer=None):
        over = self.cases.get((layer, case), self.cases.get(case, {}))
        return over.get('kind', self.kind), over.get('floor', self.floor), over.get('frac', self.frac)


# The thresholds: the run-to-run spread of the headed reference of one build measured per case (each floor
# is the noise of the quietest case or the metric's quantum, each fraction just above the worst noise of the
# median over cases). Percentiles and rates compare pooled over runs, where one or two episodes of a run
# decide its own value; the rest compare the median of the runs'. Where one or two runs of five decide the
# reference's own value (the longest hole, a bimodal stop overshoot), the metric is only reported there;
# position is held to the reference runs' own spread instead (below). The spreads were measured with position alone
# leaving out a start, over windows of 56 s; the steady part of `s62` is 31 s, so on the cases whose loss episodes
# decide the jumps and the P99 a comparison takes ten runs, as much motion as five had.
LOSS_EPISODES = {'n3': 10, 'dl-burst': 10, 'mobile-4g-both': 10}
AGREE = (
    # on wifi-spike and dl-burst a few loss episodes of a run make the pooled P99: the 90 % bootstrap over the
    # production reference's runs spans -29/+23 % and -53/+25 % there, against -9/+8 % on n3 and -25/+13 % on
    # mobile-4g-both
    Rule('dv_p99_steady', 'tol', 1.4, 0.30, cases={c: {'frac': 0.45} for c in ('wifi-spike', 'dl-burst')},
         more=LOSS_EPISODES),
    # headless observers draw fewer frames over 20 ms than headed ones (see b_frames20), so on the lossy links
    # with little jitter their jumps run lower by about that share
    Rule('jumps04_pm', 'tol', 8.0, 0.20, cases={('headless', c): {'frac': 0.35} for c in ('n3', 'dl-burst')},
         more=LOSS_EPISODES),
    # position, pooled, by how far a cell of m runs falls from one of the reference's n by chance: the 95th percentile of
    # that distance, bootstrapped for m = 5 and 20 on the 42 cases of three live references, lies within 2.5 s *
    # sqrt(1/m + 1/n) for P50 on all of them and within 3 of it for P95 on all but platform-lift (3.7). One rule for every
    # case, as wide as its own runs spread, where a fraction of the value was tighter than a lossy link's spread and
    # looser than a clean one's. Each floor is that percentile on the best measured quiet case (clean, 26 runs; stairs, 10)
    Rule('pos_p95_cm', 'spread', 1.4, 3.0),
    Rule('pos_p50_cm', 'spread', 0.3, 2.5),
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
    # on a pause the minute is mostly the stand after it, as long as each layer records it: per hold instead
    Rule('corr025_pm', 'tol', 2.5, 0.30, cases={'n3': {'frac': 0.50}, **{c: {'kind': 'diag'} for c in PAUSE_CASES}}),
    Rule('tier_pm', 'tol', 4.0, 0.35, cases={c: {'kind': 'diag'} for c in PAUSE_CASES}),
    # a pause's own: each tolerance covers the 95th percentile of the difference between two medians of five of
    # the headed runs. A script that turns or stops inside a hold has no one arrival to measure, so no other case
    Rule('corr025_per_hold', 'tol', 0.5, 0.30, only=PAUSE_CASES),
    Rule('tier_per_hold', 'tol', 0.5, 0.30, only=PAUSE_CASES),
    Rule('freeze_s_med', 'tol', 0.10, 0.05, only=PAUSE_CASES),
    # held to the script's end the catch-up starts as A stops, and one or two runs of five decide its peak
    Rule('rel_peak_med', 'tol', 1.0, 0.10, cases={'pause-3.0': {'kind': 'diag'}}, only=PAUSE_CASES),
    Rule('rel_dv_max_med', 'tol', 1.5, 0.15, cases={'pause-3.0': {'kind': 'diag'}}, only=PAUSE_CASES),
    Rule('rel_fast_s_med', 'tol', 0.10, 0.10, only=PAUSE_CASES),
    Rule('rel_late_s_med', 'tol', 0.10, 0.10, only=PAUSE_CASES),
    Rule('rel_back_cm_med', 'tol', 5.0, 0.50, cases={'pause-3.0': {'frac': 0.80}}, only=PAUSE_CASES),
    Rule('rel_over_cm_med', 'tol', 4.0, 0.50, only=PAUSE_CASES),
    Rule('undrawn_share', 'tol', UNDRAWN),
    # the start, on a new Pulse session of the sender. Each tolerance covers the 95th percentile of the difference
    # between two pools of five drawn from four to seven headed runs of a case; where one run decides the value,
    # it is only reported. Position P95 follows the spread of the case's own runs, as after the start: bootstrapped as
    # there on the 22 cases with starts of the three live references, that percentile lies within 2.8 s sqrt(1/m + 1/n)
    # on every one; the floor is the one of clean (16 runs on a new session)
    Rule('start_jumps04_pm', 'tol', 16.0, 0.55),
    Rule('start_dv_p99_steady', 'tol', 1.5, 0.45, cases={'home-wifi-both': {'kind': 'diag'}}),
    Rule('start_pos_p95_cm', 'spread', 2.3, 3.0),
    Rule('start_lag_ms_med', 'lag', 17.0, cases={'bloat-up': {'kind': 'diag'}}),
    Rule('start_back_pm', 'tol', 7.0, 0.50),
    Rule('start_stop_over_max_cm_med', 'tol', 4.0, 0.50,
         cases={c: {'kind': 'diag'} for c in ('bloat-up', 'mobile-4g-both')}),
    Rule('start_hole300_pm', 'tol', 3.5, 0.80, cases={'bloat-up': {'kind': 'diag'}}),
    Rule('start_corr025_pm', 'tol', 4.0, 0.70),
    Rule('start_tier_pm', 'tol', 5.0, 0.35),
    Rule('start_undrawn_share', 'tol', UNDRAWN),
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
    with `why`, when either side lacks the value or has it in fewer runs than the rule asks (the margin still says
    how it would stand), when more of the layer's repeats or holds lack it than of the headed ones, or when the metric is only
    diagnostic. A `start_` metric whose headed cell has a start but fewer runs on a new session than the rule asks
    for reads `why` TOO_LITTLE_LIVE, with those runs in `live_runs`, whatever the layer's: neither a pass nor a
    failure, nor how it would stand."""
    out = {}
    for rule in rules:
        if rule.only is not None and case not in rule.only:
            continue
        kind, floor, frac = rule.at(case, layer_name)
        undecided = None
        lv, hv = layer.get(rule.metric, math.nan), headed.get(rule.metric, math.nan)
        r = {'layer': lv, 'headed': hv, 'ok': None, 'margin': math.nan, 'tol': math.nan, 'why': ''}
        out[rule.metric] = r
        new = min(runs_of(layer, rule.metric), runs_of(headed, rule.metric))
        live = runs_of(headed, rule.metric)
        if rule.metric.startswith('start_') and headed.get('split', True) and live < rule.needs(case):
            r['why'], r['live_runs'] = TOO_LITTLE_LIVE, live
            continue
        if rule.metric.startswith('start_') and new < rule.needs(case) <= min(layer.get('n', 0), headed.get('n', 0)):
            r['why'] = f'only {new} runs on a new session'
            continue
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
        elif kind == 'spread':
            s = (headed.get('sd') or {}).get(field_of(rule.metric))
            if s is None or s != s:
                r['why'] = 'no spread in the reference'
                continue
            m, n = runs_with(layer, rule.metric), runs_with(headed, rule.metric)
            scale = frac * math.sqrt(1 / max(m, 1) + 1 / max(n, 1))
            tol = max(floor, scale * s)
            lone = (headed.get('lone') or {}).get(field_of(rule.metric)) or {}
            alone, value = lone.get('sd'), lone.get('value')
            if alone is not None and alone == alone and alone < LONE * s and value is not None and value == value:
                # one run holds most of the reference's spread: a broken run, or a link whose tail one run of
                # a few catches. Where the verdict without it, on its spread and its value, differs, more runs decide
                without = max(floor, scale * alone)
                if (abs(diff) <= tol + EPS) != (abs(lv - value) <= without + EPS):
                    undecided = (f"one reference run, {lone.get('run')}, holds most of its spread: "
                                 f"{lv:.3g} against {hv:.3g} within {tol:.3g} with it, against {value:.3g} within "
                                 f"{without:.3g} without it, and the two verdicts differ")
        else:
            tol = max(floor, frac * abs(hv))
        r['tol'], r['margin'] = tol, tol - abs(diff)
        ok = abs(diff) <= tol + EPS
        if kind == 'diag':
            r['why'] = 'diagnostic'
        elif new >= rule.needs(case) and lacking(layer, headed, rule.metric):
            r['why'] = (f"missing in {1 - share_with(layer, rule.metric):.0%} of the layer's repeats or holds, "
                        f"{1 - share_with(headed, rule.metric):.0%} of the reference's")
        elif min(runs_with(layer, rule.metric), runs_with(headed, rule.metric)) < rule.needs(case):
            r['why'] = f"n<{rule.needs(case)}: would {'pass' if ok else 'fail'}"
        elif undecided:
            r['why'] = undecided
        else:
            r['ok'] = ok
    return out


def measure(samples):
    """[(segment label, metrics)] of one input's samples, a row per window long enough."""
    return [(label, summarize(raw)) for label, raw in measure_raw(samples)]


def measure_raw(samples, lost=None, new_session=False):
    """[(segment label, window_raw)] of one input's samples, as `measure`; the labels of the segments that give no
    window go to the list `lost`. `new_session`: the sender played every segment on a new session, whether the input
    says so or not; that tells nothing of the observer, so a segment still has to open in its own band."""
    A, B, segments = samples
    lost = [] if lost is None else lost
    if len(A['t']) < 100 or len(B['t']) < 100:
        lost += [label for label, _, _ in segments] or ['all']
        return []
    lo, hi = bounds(A, B)
    lo, hi = lo + EDGE, hi - EDGE
    out = []
    for label, t0, t1 in segments:
        raw = split_raw(A, B, max(t0, lo), min(t1, hi))
        if raw:
            told = new_session or label in B['fresh']
            fresh = 'all' in B['fresh'] or told and opens_in_band(B, max(t0, lo), min(t1, hi))
            out.append((label, {**raw, 'fresh': fresh}))
        else:
            lost.append(label)
    return out


def opens_in_band(B, t0, t1):
    """Whether B holds A, as the window opens, in no band yet or in the one it keeps A in for most of the steady part.
    B's delay follows the band and glides from one to the other for seconds, so an observer that stayed connected and
    opens in the other band draws the case before. Not for one that connected anew: losses alone can put A in the
    other band by then, and that is the case's own start."""
    far = [f for t, f in zip(B['t'], B['far']) if t0 <= t <= t1]
    steady = [f for t, f in zip(B['t'], B['far']) if t0 + WARMUP <= t <= t1 and f >= 0]
    return not far or not steady or not far[0] >= 0 or far[0] == (sum(steady) > len(steady) / 2)


# ----------------------------------------------------------------------------------------- the reference file

# its number goes up when a metric's meaning changes: a file with the old values is refused, not compared
REFERENCE_FORMAT = 'dcl-replication-reference/6'
NO_WINDOW = 'no window to measure'
LOST = 'loses the player'  # no run to hold a layer to
SESSION = ('resyncs', 'disconnect_share')  # what no recording carries


def finite(v):
    """`v` with every NaN as None, for strict JSON."""
    if isinstance(v, dict):
        return {k: finite(x) for k, x in v.items()}
    if isinstance(v, list):
        return [finite(x) for x in v]
    return None if isinstance(v, float) and not math.isfinite(v) else v


def input_name(path):
    """An input's name without its dir, so a reference names no machine's paths."""
    return pathlib.Path(path).name.removesuffix('.gz').removesuffix('.jsonl')


def case_runs(windows, aliases=None, min_fps=0.0, lost=(), split=None):
    """({case: [(run name, raw)]}, {case: [dropped]}) of [(input, segment, raw)]: one run per input and case, its
    repeats pooled (see the docstring), of the first of short ones only its time undrawn, its start kept only on a new
    session. `lost` is [(input, segment)] of those without a window, dropped too, as is a run not measured in parts, or
    whole, as its case is: `split` ({case: bool}), or as most of the case's runs are, in parts for a tie. Without a
    `split`, for a new reference, `min_fps` also leaves out a fast run that loses the player."""
    def case_of(name, segment):
        label = input_name(name).split('__')[0] if segment == 'all' else segment.split('#')[0]
        return (aliases or {}).get(label, label)

    by, plays, segments = {}, {}, {}
    # the inputs' cases played again after their first repeat, with a window or not, and none of whose repeats is long
    # enough to leave out its own settling: how that first one moves is the case before's, not that B draws no player
    again = {(n, case_of(n, s)) for n, s in [*((n, s) for n, s, _ in windows), *lost] if re.search(r'#[1-9]\d*$', s)}
    again -= {(n, case_of(n, s)) for n, s, raw in windows if raw['window_s'] >= SETTLE_WINDOW}
    marked = {}  # the repeats `#<n>` of each input's case, with a window or not: one that ended between them has fewer
    for n, s in [*((n, s) for n, s, _ in windows), *lost]:
        if '#' in s:
            marked.setdefault((n, case_of(n, s)), set()).add(s)
    firsts = {}
    for name, segment, raw in windows:
        if segment.endswith('#0') and (name, case_of(name, segment)) in again:
            firsts[name, case_of(name, segment)] = raw
            continue
        by.setdefault(case_of(name, segment), {}).setdefault(name, []).append(raw)
        segments.setdefault(name, set()).add(segment)
        if segment == 'all':  # a matrix's scenarios of one condition are no repeats of one case: only the seed may differ
            plays.setdefault(case_of(name, segment), set()).add(play_of(name))
    for case, played in sorted(plays.items()):
        if len(played) > 1:
            raise SystemExit(f"{case}: its recordings play {len(played)} different things ({', '.join(sorted(played))}); "
                             f'the runs of a case differ only in their seed (`<case>__<what>_s<seed>`)')
    runs, dropped = {}, {}
    for name, segment in lost:
        case = case_of(name, segment)
        runs.setdefault(case, [])
        dropped.setdefault(case, []).append({'input': input_name(name), 'why': NO_WINDOW})
    for case, inputs in by.items():
        runs.setdefault(case, [])
        dropped.setdefault(case, [])
        in_parts = [all(raw['split'] for raw in raws) for raws in inputs.values()]
        parts = (split or {}).get(case, 2 * sum(in_parts) >= len(in_parts))
        for name, raws in inputs.items():
            rates = [summarize(r)['b_fps'] for r in (pool(raws), pool([r['start'] for r in raws])) if r]
            fps = min((r for r in rates if r == r), default=math.nan)
            raw = known_start({**pool(raws), 'shares': shares(raws),
                               'play': play_of(name) if 'all' in segments[name] else None,
                               'repeats': len(marked.get((name, case), ())) or None})
            if (name, case) in firsts:
                raw.update({k: raw[k] + firsts[name, case][k] for k in ('undrawn_s', 'whole_s')})
            if any(r['split'] != parts for r in raws):
                why = (f"measured in two parts, {raw['window_s']:.1f} s, but its case whole" if not parts else
                       f"stopped early: {raw['window_s']:.1f} s, too short to measure its start apart"
                       if raw['window_s'] < START_WINDOW else 'nothing to measure after its start')
                dropped[case].append({'input': input_name(name), 'why': why})
            elif min_fps and (fps < min_fps or split is None) and raw['undrawn_s'] > UNDRAWN * raw['whole_s']:
                # B's rate counts only the frames that draw A, so whether B was slow or lost A is unknown: `compare`
                # exits 3 for it. A run that never draws A has no rate and stays in a layer, to fail its time undrawn
                dropped[case].append({'input': input_name(name), 'why': LOST})
            elif fps < min_fps:
                dropped[case].append({'input': input_name(name), 'b_fps': fps})
            else:
                runs[case].append((input_name(name), raw))
    return runs, dropped


def play_of(name):
    """What an input named `<case>__<what>_s<seed>` plays: `<what>`, without its seed; '' without `__`."""
    return re.sub(r'(^|_)s\d+$', '', input_name(name).partition('__')[2])


def make_reference(runs, dropped, sha):
    """The reference file's object of `case_runs`' runs (see the docstring); a case without a run is left out."""
    cases = {}
    for case, named in sorted(runs.items()):
        if not named:
            print(f'{case}: no run left to write ({len(dropped.get(case) or [])} dropped)', file=sys.stderr)
            continue
        own = [summarize(raw) for _, raw in named]
        if all(m['lag_ms'] != m['lag_ms'] for m in own):
            raise SystemExit(f'{case}: no run has a lag, so nothing could be compared with it')
        values = cell([raw for _, raw in named], names=[name for name, _ in named])
        if values.get('stops_cut'):
            print(f"{case}: {values['stops_cut']} stops too near the recording's end to read their overshoot; a recording "
                  f'needs {STOP_STAND} s of standing after its last stop, more at a lag past 0.2 s', file=sys.stderr)
        for k in ('runs_with', 'sd', 'stop_runs', 'start_stop_runs'):  # `runs` tells them
            del values[k]
        spread = {}
        for f in FIELDS:
            v = [m[f] for m in own if m[f] == m[f]]
            spread[f] = [min(v), max(v)] if v else None
        cases[case] = {'n': values.pop('n'), 'values': values, 'spread': spread,
                       'plays': sorted({raw['play'] for _, raw in named if raw.get('play') is not None}),
                       'runs': [{'input': name, 'repeats': raw.get('repeats'), **m} for (name, raw), m in zip(named, own)],
                       'dropped': dropped[case]}
    return finite({'format': REFERENCE_FORMAT, 'sha': sha, 'warmup_s': WARMUP, 'start_window_s': START_WINDOW,
                   'cases': cases})


def reference_text(ref):
    """The reference file of `make_reference`'s object: a line per case and one per run. A run leaves out what it has
    no value of; a case's `values` and `spread` keep their nulls."""
    cases = []
    for case, c in ref['cases'].items():
        runs = [json.dumps({k: v for k, v in run.items() if v is not None}) for run in c['runs']]
        head = json.dumps({k: v for k, v in c.items() if k != 'runs'})
        cases.append(f'{json.dumps(case)}: {head[:-1]}, "runs": [\n' + ',\n'.join(runs) + ']}')
    head = json.dumps({k: v for k, v in ref.items() if k != 'cases'})
    return f'{head[:-1]}, "cases": {{\n' + ',\n'.join(cases) + '}}\n'


def read_reference(path):
    """{case: cell} of a reference file."""
    ref = json.loads(pathlib.Path(path).read_text(encoding='utf-8'))
    if obj(ref).get('format') != REFERENCE_FORMAT:
        raise SystemExit(f'{path}: not a {REFERENCE_FORMAT} file; write it again from its recordings')
    if (ref.get('warmup_s'), ref.get('start_window_s')) != (WARMUP, START_WINDOW):
        raise SystemExit(f"{path}: its start is {ref.get('warmup_s')} s of a window of {ref.get('start_window_s')} s "
                         f"or more, not {WARMUP} s of {START_WINDOW} s: write it anew")
    return {case: {'n': c['n'], **c['values'],
                   'runs_with': {f: sum(1 for r in c['runs'] if r.get(f) is not None) for f in FIELDS},
                   'sd': {f: sd([r.get(f) for r in c['runs']]) for f in FIELDS},
                   'stop_runs': [(r.get('stop_over_max_cm'), r.get('stops_cut')) for r in c['runs']],
                   'start_stop_runs': [(r.get('start_stop_over_max_cm'), r.get('start_stops_cut')) for r in c['runs']],
                   'settles': {r['window_s'] >= SETTLE_WINDOW for r in c['runs'] if r.get('window_s') is not None},
                   'plays': set(c.get('plays') or ()),
                   'repeats': max((r['repeats'] for r in c['runs'] if r.get('repeats')), default=None)}
            for case, c in ref['cases'].items()}



def stop_bounds(c, metric):
    """(least, most) a cell's `metric` of the stop overshoot could be had its cut stops been read: a run with a cut
    stop overshoots at least as far as its stops read say (0 without one) and at most without limit."""
    lo, hi = [], []
    for v, cut in c.get('start_stop_runs' if metric.startswith('start_') else 'stop_runs') or ():
        v = math.nan if v is None else v
        if cut and cut == cut:  # a run without a start has neither
            lo.append(v if v == v else 0.0)
            hi.append(math.inf)
        elif v == v:
            lo.append(v)
            hi.append(v)
    if metric == 'stop_over_share20':
        return tuple(sum(1 for x in xs if x > OVERSHOOT) / len(xs) if xs else math.nan for xs in (lo, hi))
    return median(lo), median(hi)


def could_pass(layer, headed, rule, case, layer_name=None):
    """Whether the stop overshoot `rule` reads could agree once the stops cut on either side were read."""
    kind, floor, frac = rule.at(case, layer_name)
    (llo, lhi), (hlo, hhi) = stop_bounds(layer, rule.metric), stop_bounds(headed, rule.metric)
    if kind != 'tol' or any(x != x for x in (llo, lhi, hlo, hhi)):
        return True

    def tol(h):
        return max(floor, frac * abs(h))

    # the tolerance grows with the headed value: the layer passes somewhere unless it lies past both ends
    return hhi + tol(hhi) >= llo - EPS and hlo - tol(hlo) <= lhi + EPS


def compare(cells, reference, layer=None, shift_ms=0.0, dropped=None, subset=False, runs=None):
    """(rows, exit code) of a layer's {case: cell} against `read_reference`'s: the code is 1 when a metric
    disagrees or more of the layer's repeats or holds lack it, 3 when a case could not be judged, a metric that both sides have
    runs enough for has too few values of the reference's (or neither side has a lag), an input gave no window, a slow run
    left out also loses the player or, unless `subset`, a case of the reference has no input, else 0. `dropped`
    and `runs` are `case_runs`'; a run that
    stopped early beside the reference's (FULL_RUN, or fewer repeats) is named and makes the code 3 too."""
    rows, failed, unjudged = [], False, not cells
    for case, left_out in sorted((dropped or {}).items()):
        for d in left_out:
            why = d.get('why') or f"dropped: {d['b_fps']} fps"
            rows.append({'case': case, 'metric': None, 'ok': None, 'input': d['input'], 'why': why})
            unjudged |= 'why' in d
    for case, named in sorted((runs or {}).items()):
        full = (reference.get(case) or {}).get('window_s_med')
        for name, raw in named if full else ():
            if raw['window_s'] < (FULL_PAUSE if case in PAUSE_CASES else FULL_RUN) * full:
                why = f"stopped early: {raw['window_s']:.1f} s of {full} s"
                rows.append({'case': case, 'metric': None, 'ok': None, 'input': name, 'why': why})
                unjudged = True
        most = (reference.get(case) or {}).get('repeats')
        for name, raw in named if most else ():
            if raw.get('repeats') and raw['repeats'] < most:
                why = f"stopped early: {raw['repeats']} of {most} repeats"
                rows.append({'case': case, 'metric': None, 'ok': None, 'input': name, 'why': why})
                unjudged = True
    # position leaves out a window's first SETTLE s only in windows of SETTLE_WINDOW s or more: runs on both sides
    # of it read position over different spans, so a case's position is not compared
    settled_otherwise = set()
    for case, named in sorted((runs or {}).items()):
        theirs = (reference.get(case) or {}).get('settles') or set()
        mine = {round(raw['window_s'], 1) >= SETTLE_WINDOW for _, raw in named}
        if theirs and len(mine | theirs) > 1:
            why = (f"position leaves out the first {SETTLE:g} s of a window of {SETTLE_WINDOW:g} s or more, and the "
                   f"runs' shortest windows fall on both sides of it: the layer's "
                   f"{'/'.join(sorted('over' if x else 'under' for x in mine))}, the reference's "
                   f"{'/'.join(sorted('over' if x else 'under' for x in theirs))}")
            rows.append({'case': case, 'metric': None, 'ok': None, 'why': why})
            unjudged = True
            settled_otherwise.add(case)
    played_otherwise = set()  # another scenario than the reference's: its metrics are not compared
    for case, named in sorted((runs or {}).items()):
        mine = {raw['play'] for _, raw in named if raw.get('play') is not None}
        theirs = (reference.get(case) or {}).get('plays') or set()
        if mine and theirs and '' not in mine | theirs and mine != theirs:
            why = f"the layer plays {', '.join(sorted(mine))}, the reference {', '.join(sorted(theirs))}"
            rows.append({'case': case, 'metric': None, 'ok': None, 'why': why})
            unjudged = True
            played_otherwise.add(case)
    if shift_ms == 'fit':  # over the cases that are compared and have runs enough to decide
        shift_ms = lag_shift([(c, {k: math.nan if v is None else v for k, v in reference[case].items()})
                              for case, c in cells.items() if case in reference and case not in played_otherwise
                              and min(c['n'], reference[case]['n']) >= MIN_RUNS])
    for case in sorted(set(reference) - set(cells)):
        rows.append({'case': case, 'metric': None, 'ok': None, 'why': 'no input of this case'})
        unjudged |= not subset
    for case, c in sorted(cells.items()):
        if case not in reference:
            rows.append({'case': case, 'metric': None, 'ok': None, 'why': 'not in the reference'})
            unjudged = True
            continue
        if case in played_otherwise:
            continue
        verdicts = agree(c, reference[case], case, shift_ms, layer_name=layer)
        # stops the recordings, or their starts, end too soon after to read: what they would have drawn is unknown
        def cuts(field):
            return tuple(x if x and x == x else 0 for x in (c.get(field), reference[case].get(field)))

        cut, start_cut = cuts('stops_cut'), cuts('start_stops_cut')
        cut_why = (f"{cut[0]} of the layer's and {cut[1]} of the reference's stops too near the recording's end to "
                   f"read; a recording needs {STOP_STAND} s of standing after its last stop, more at a lag past 0.2 s")
        start_why = (f"{start_cut[0]} of the layer's and {start_cut[1]} of the reference's stops too near the start's "
                     f"end, {WARMUP:g} s in, to read there")
        for rule in (r for r in AGREE if r.metric in verdicts):
            v = verdicts[rule.metric]
            start = rule.metric.startswith('start_')
            if start and (v['why'].startswith('only ') or v['why'] == TOO_LITTLE_LIVE):  # no start to judge it by
                rows.append({'case': case, 'metric': rule.metric, **v})
                continue
            has = [x is not None and x == x for x in (v['layer'], v['headed'])]
            stop = (field_of(rule.metric).removeprefix('start_') == 'stop_over_max_cm' and
                    any(start_cut if start else cut) and rule.at(case, layer)[0] != 'diag')
            why_cut = start_why if start else cut_why
            enough = min(runs_of(c, rule.metric), runs_of(reference[case], rule.metric)) >= rule.needs(case)
            if has[1] and rule.at(case, layer)[0] != 'diag' and (not has[0] or lacking(c, reference[case], rule.metric)):
                few = not enough
                v.update(ok=None if few else False, why=f'n<{rule.needs(case)}: would fail' if few else
                         v['why'] if has[0] else 'missing in the layer')
                # a cut stop leaves a failure undecided unless it fails whatever the cut stops would have read
                if not few and stop and could_pass(c, reference[case], rule, case, layer):
                    v.update(ok=None, why=why_cut)
                    unjudged |= not start  # a start never makes the code 3
            elif stop and enough and (v['ok'] is True or not any(has) or
                                      v['ok'] is False and could_pass(c, reference[case], rule, case, layer)):
                v.update(ok=None, why=why_cut)  # a pass, no value on either side, or a failure the cut stops could undo
                unjudged |= not start
            elif (v['ok'] is None and v['why'] != 'diagnostic' and rule.metric not in SESSION and not start
                  and enough and (any(has) or rule.metric == 'lag_ms_med')):
                unjudged = True
                if has == [True, False]:
                    v['why'] = 'missing in the reference'
            if v['ok'] is None and not start and v['why'].endswith(': would fail'):
                unjudged = True  # a failure short only of runs is no agreement
            if case in settled_otherwise and rule.metric in ('pos_p50_cm', 'pos_p95_cm'):
                v.update(ok=None, why='windows on both sides of the settling cut')
            if rule.at(case, layer)[0] == 'lag':
                v['shift'] = shift_ms
            rows.append({'case': case, 'metric': rule.metric, **v})
        oks = [v['ok'] for v in verdicts.values()]
        failed |= False in oks
        unjudged |= all(ok is None for ok in oks)
    return rows, 1 if failed else 3 if unjudged else 0


def pairs(items, option, parser):
    out = {}
    for item in items:
        key, eq, value = item.partition('=')
        if not (key and eq and value):
            parser.error(f'{option} takes <name>=<value>, not {item}')
        out[key] = value
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('inputs', nargs='+', help='a live trace or pair dir, a recording or a dir of recordings')
    ap.add_argument('--csv', help='also write the rows here')
    ap.add_argument('--cell', action='store_true', help='also print all windows as one cell')
    ap.add_argument('--write-reference', metavar='JSON', help='write the inputs as the reference')
    ap.add_argument('--sha', action='append', default=[], metavar='WHAT=SHA',
                    help='a build the reference was recorded on')
    ap.add_argument('--reference', metavar='JSON', help='test the inputs against this reference')
    ap.add_argument('--subset', action='store_true', help='the inputs leave out cases of the reference on purpose')
    ap.add_argument('--layer', choices=('headless',), help="the layer's name, for its own rules (headless)")
    ap.add_argument('--lag-shift', default='0', metavar='MS', help="the layer's constant lag shift, ms, or `fit`")
    ap.add_argument('--alias', action='append', default=[], metavar='LABEL=CASE', help="a label's case")
    ap.add_argument('--new-session', action='store_true',
                    help='every input played its case on a new Pulse session of the sender, whether it says so or not')
    ap.add_argument('--min-fps', type=float, default=0.0, help='leave out runs whose observer drew fewer')
    a = ap.parse_args()
    aliases, sha = pairs(a.alias, '--alias', ap), pairs(a.sha, '--sha', ap)
    if a.write_reference and a.reference:
        ap.error('--write-reference or --reference, not both')
    if a.write_reference and not sha:
        ap.error('--write-reference needs --sha <what>=<sha>, the builds it was recorded on')
    try:
        shift = a.lag_shift if a.lag_shift == 'fit' else float(a.lag_shift)
    except ValueError:
        ap.error(f'--lag-shift takes milliseconds or `fit`, not {a.lag_shift}')
    windows, lost = [], []
    inputs = [i for i in a.inputs if not (i.endswith('.gz') and i[:-3] in a.inputs)]  # one recording kept both ways
    for name, samples in (x for i in inputs for x in load(i)):
        none = []
        windows += [(name, label, raw) for label, raw in measure_raw(samples, none, a.new_session)]
        lost += [(name, label) for label in none]
    for name, label in lost:
        print(f'{name} ({label}): {NO_WINDOW}', file=sys.stderr)
    rows = [{'input': name, 'segment': label, **summarize(raw)} for name, label, raw in windows]
    if a.csv:
        with open(a.csv, 'w', newline='', encoding='utf-8') as f:
            w = csv.DictWriter(f, fieldnames=['input', 'segment', *FIELDS])
            w.writeheader()
            w.writerows(rows)
    if a.cell:
        rows.append({'cell': cell([raw for _, _, raw in windows])})
        if len({raw['split'] for _, _, raw in windows}) > 1:
            print('the cell pools windows measured whole with ones whose start is measured apart', file=sys.stderr)
    code = 0
    if a.write_reference or a.reference:
        reference = read_reference(a.reference) if a.reference else {}
        split = {case: bool(c.get('split')) for case, c in reference.items()} if a.reference else None
        runs, dropped = case_runs(windows, aliases, a.min_fps, lost, split)
        if a.write_reference:
            for case, left_out in sorted(dropped.items()):
                for d in left_out:
                    print(f"{case}: left out {d['input']}: {d.get('why') or str(d['b_fps']) + ' fps'}", file=sys.stderr)
            ref = make_reference(runs, dropped, sha)
            if not ref['cases']:
                raise SystemExit('no run long enough to write a reference from')
            pathlib.Path(a.write_reference).write_text(reference_text(ref), encoding='utf-8', newline='\n')
        else:
            cells = {case: cell([raw for _, raw in named]) for case, named in runs.items()}
            rows, code = compare(cells, reference, a.layer, shift, dropped, a.subset, runs)
    for row in finite(rows):
        print(json.dumps(row))
    return code


def cli():
    """`main`, with exit code 2 for an input it refuses or fails on: 1 means that a metric disagrees."""
    try:
        return main()
    except SystemExit as e:
        if not isinstance(e.code, str):
            raise
        print(e.code, file=sys.stderr)
    except Exception:  # a broken file fails in many ways, none of which is a disagreement
        traceback.print_exc()
    return 2


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')  # the docstring's Δ on a Windows console
    sys.exit(cli())
