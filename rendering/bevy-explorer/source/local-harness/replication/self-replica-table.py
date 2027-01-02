# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy"]
# ///
"""The self-replica table: what other players see of the player, from `/self_replica` recordings and from
live recordings of two clients.

  uv run self-replica-table.py <matrix dir> [--before <matrix dir>] [--cells] [--events] [--perception]
                               [--json <file>]
  uv run self-replica-table.py <recording.jsonl> [--before <recording.jsonl>] [--events] [--perception]
                               [--json <file>]
  uv run self-replica-table.py --live <source.jsonl> <observer.jsonl> [--merged-out <file>]
                               [--before <recording.jsonl>] [--events] [--perception] [--json <file>]
  uv run self-replica-table.py --selftest

A matrix dir holds `<profile>__<scenario>.jsonl` recordings (format `dcl-self-replica/2`,
crates/avatar/src/self_replica/record.rs), as self-replica.mjs writes them. Each recording gets four
numbers; the table gives, per profile, the median of each over the scenarios.
`--before` prints `before → after` for the same rows. `--cells` adds one row per recording.

One recording (a self replica's, or a live pair already merged) gets the same four numbers and the
receiver's delay in one row. `--live` merges a live pair first: two recordings in the same format, one
by each client, where `player` is the client's own player, `ghost` the other player as this client
draws it (with its `wallet`), the header names the client's `wallet` (required of the source; the
observer's header may name the `peer` it draws, which must be the source), and each frame's `wz` is
the wall clock at the recording's t = 0, unix seconds (the footer's `wallAtZero`, when present, else
the median `wz`, is taken). The merge keeps the source's `player` frames, the observer's `ghost`
frames of the source's wallet (a ghost frame without that wallet is dropped) and the observer's playback (its header's
`playback` and its `playback` lines), moves the observer's
frames and their `tSrc` onto the source's clock by the difference of the two wall clocks, keeps
those whose playhead lies within the source's recording at any offset of the search below, and drops
`tSent` (the observer does not know when the source sent). The live playhead `tSrc` counts from the
server's clock plus the observer's clock floor, so the offset the E P95 fit takes off it (the uplink,
the server and the fastest downlink) is searched within 0..400 ms; the row prints it (`Live offset`,
`--json` `live.fitMs`), and stderr warns when it lies within 2 ms of a bound or, with fewer than 10
moving frames, is taken as the middle, 200 ms. The two wall clocks are one only when both clients run
on one machine; between machines any skew of their clocks moves L by as much, and E P95 by as much
as the offset's search cannot take it up. `--merged-out` keeps the merge, which a later run reads as
one recording (`--before`). Swapping the two files measures the other client.

  Delay P50  the receiver's delay, ms: the median of `ghost.play.d` (the delay the receiver holds
           for this player) over the frames kept; one recording and live pairs only.

  L        how far the ghost runs behind the player, ms: the one time shift with the smallest median
           3D distance between the ghost and the player while the player moves (>= 0.5 m/s), searched
           over 0..1.5 s (as the replication rig's best shift, replication_sim/metrics.rs).
  E P95    position error at the ghost's playhead, cm: the horizontal distance between the ghost and
           the player at the time the ghost plays. That time is the playhead the recording carries
           (`ghost.play.tSrc`, when the state reached the server model) less the uplink, fitted per
           network segment inside [one-way delay, one-way delay + jitter] by the smallest median
           distance while the player moves, and one recorded frame earlier when the player's send
           carries the pose of the frame before (`tSent` decides; a live pair has none, and its fitted
           offset holds that frame too). 95th percentile over the frames
           kept (below).
  Extrap   extrapolating, % of moving frames: the share of frames whose playback is past the newest
           state (`ghost.play.extrapolating`), over the frames where the player moves at the
           playhead or the ghost moves (>= 0.5 m/s). A standing player sends nothing, so on a stand
           the flag is up while nothing moves; those frames are left out.
  Δv P99   change of horizontal velocity over 0.1 s, off the player's own, m/s, as the rig's
           `velocity_jump` (metrics.rs): per ghost frame, the velocities over 0.05 s of the path
           drawn straight between the ghost's frames, their change over 0.1 s, less the same of the
           player at this frame's playhead shift; 99th percentile.

Frames kept: from 0.25 s after the ghost's first frame, less the windows around a teleport (0.1 s
before to 0.3 s after: a `teleport` line, a player step over 2 m in one frame, a ghost frame that
received a teleport, a ghost step over 2 m).

`--events` adds the events: a summary row per recording (counts, the largest of each number, the
median yaw lag; the apex error and apex time are the jump's whose apex error is of the largest size,
with their signs) and one row per event.
Every event is found on the player's path sampled every 1/120 s (velocity as in L) away from the
teleport windows, and measured on the ghost frames kept whose playhead (as in E P95) falls in its
window. Times are the player's clock, s.

  Stop     the player at >= 1 m/s within the 1 s before, then below 0.05 m/s for >= 0.3 s; the stop
           is the first moment below, the stop point where the player is then, the direction its mean
           horizontal velocity over the 0.1 s before. Window: playheads from 0.2 s before the stop to
           1 s after, or to the player's next start if sooner.
             overrun, cm     how far the ghost gets past the stop point along that direction (0 if never)
             overrun, ms     how long it is more than 5 cm past, the sum of its frame durations
             return, cm      how far it comes back from its farthest point by the window's end
             settle, ms      from the frame whose playhead reaches the stop to the first frame from which
                             the ghost stays within 5 cm (horizontal) of the stop point to the window's
                             end (0 if it already does); `unsettled` when the last frame is farther
             v_back, m/s     the ghost's fastest speed back against that direction, frame to frame
             ghost_move      from the settle to the player's next start: the runs of frames in which the
                             ghost moves faster than 0.1 m/s between two frames
             rest drift, cm  the ghost's horizontal path over those frames, less the player's own at the
                             same playheads (0 when the player's is longer)
  Turn     the player's facing (`yaw`) turning faster than 90°/s for >= 50 ms (runs of one sense less
           than 50 ms apart joined), extended both ways while faster than 10°/s.
             angle, deg      the facing's change from the turn's start to its end
             yaw overshoot   how far the ghost's facing goes past the final facing, deg, over the playheads
                             from the turn's end to 0.5 s after (or the next turn), less how far the
                             player's own facing goes on past it at the same playheads
             yaw lag, ms     the playhead at which the ghost's facing crosses the turn's middle facing, less
                             the time the player's does (both interpolated linearly; the ghost's crossing
                             in the turn's sense nearest the player's): > 0 the ghost turns
                             later than the state it plays. The ghost frames read start 0.3 s before the
                             turn's start, or at the end of the turn before if later, so its facing before
                             the turn is seen. `not made` when the ghost's facing, seen before the player's
                             crossing and after the turn's end, never crosses the middle in the turn's sense: it does
                             not turn, turns more than 0.5 s late, or turns 180° the other way round
             E max, cm       the largest E (as E P95) over the playheads from the turn's start to 0.3 s past
                             its end
  Jump     a take-off of the player, a jump or an air jump: its climb from one frame to the next grows
           upward by more than 2 m/s over the climb before (metrics.rs TAKE_OFF, as the rig's `peak_cm`),
           and the climb leaves the ground (`grounded` false, the feet more than 0.2 m up) before it
           ends, so a step up a stair is none. The jump runs to the next take-off, or to 0.2 s after its
           landing (the first frame back on the ground once it has left it) if sooner.
             airtime, s      from the take-off to the landing; none when the next take-off comes first
             height, m       the player's apex over its height at the take-off
             apex error, cm  the ghost's highest point over the playheads in the jump, less the player's
                             apex (< 0: lower). The rig's `peak_cm` is the largest size of this over a run;
                             its jump runs to the next take-off however long after the landing
             apex time, ms   that frame's playhead less the time of the player's apex
             lag, ms         when the ghost's climb, between two frames (at the middle of their playheads),
                             first passes half the player's first climb, less the take-off; from 0.15 s
                             before it
             dip, cm         how far the ghost's lowest point is below the player's lowest at the same
                             playheads, those within 0.15 s of the take-off (a take-off from the ground; the
                             recording has no floor height, so it holds on a level floor only)
             g ratio         the ghost's g over the player's: each side's height over the arc (take-off to
                             landing or the next take-off, 50 ms in from each end) fitted by a parabola,
                             g = -2 c, over the ghost's frames whose playhead lies in the arc: the
                             player's at those playheads, over them, the ghost's on the observer's clock,
                             so a ghost that plays the arc at a rate r draws r² g

`--perception` adds the perception metrics M1-M13 and their bars, a column per edges mode: the
header's `playback.edges`, then each `playback` line's (`-`, `edges not recorded`, without one).
`--json` also gives M1's Δv P99 per kind of event (`m1_by_event_p99`), the seconds of smooth motion
(`m2_smooth_s`) and M3's count of windows (`m3_windows`).
With `--before` the two runs' columns stand side by side. A matrix gives a table per profile, each
row joining its scenarios as the row says (median, smallest, largest or sum). A value past its bar
is marked ✗ where the bar holds (some hold at N0-N1 or N0-N2 only; `clean` is N0, `n<k>-...` N<k>,
any other profile every level); a median within its bar shows how many scenarios are past it (`1/3 ✗`).
Ghost frames split into the start (its first second, and the second after a gap of more than 0.3 s
in its frames or a hard reset) and the steady frames (the frames kept, above, past the start).
Steady frames split again into the events' windows (0.15 s each way of a take-off, a landing, a
start or stop of the player through 0.5 m/s, a turn of its path, its heading 50 ms after more than
9° from its heading 50 ms before for >= 50 ms, and an impulse, its horizontal velocity changing by >= 1 m/s over 0.1 s), smooth motion (no
event, the player moving, |a| < 1 m/s² within 0.2 s each way of the playhead, no gap or hard reset
by the first frame 0.075 s or more after, as far as Δv reads) and other moving frames (the player
moving, in no event and not smooth: a curve, whose v²/r alone can pass 1 m/s², a change of speed
too slow for an impulse, or a jump's flight; as far as Δv reads, no gap or hard reset either). v_o is the
ghost's velocity from the frame before; v_S the player's at the playhead; v_p the player's over the
same time as v_o, up to the playhead.

  M1   Δv (as Δv P99, every frame) over smooth motion, other moving frames, event windows and the
       start: P95, P99, max and the share above 0.13 m/s. Bar: P99 <= 0.4 m/s.
  M2   episodes (runs of frames) of smooth motion with Δv above 0.13 and above 0.4 m/s, per second of
       smooth motion. Bars: < 0.5/s and 0/s.
  M3   over 1 s windows of smooth motion: (P95 - P5) of the ghost's speed over the player's mean, as
       drawn (the speed over the frame each 1/120 s falls in), median and largest; and the share of its
       power at 10 Hz and its harmonics. Bar: <= 12 %, strictly <= 5 %.
  M4   both horizontal velocities as drawn (v_o and v_p), every 1/120 s of steady frames, through two first-order
       low-passes of 40 ms each; RMS and largest distance. Bar: largest <= 0.4 m/s.
  M5   the receiver's pairs: not in the recording (n/a).
  M6   the stops above, the largest of each: overshoot (overrun, cm) <= 5 cm, return <= 5 cm (target
       2), v_back <= 0.4 m/s, settle; and the unsettled stops, which have no settle, ghost_move or rest
       drift, bar 0 at N0-N2.
  M7   the jumps above: lag, the largest size <= 1 ghost frame (the median frame time); dip <= 1 cm;
       g ratio within 0.92..1.30; and the rig's `peak_cm`.
  M8   over steady frames: backward, runs of >= 2 frames with v_o along v_p below -0.2 m/s while
       |v_p| >= 0.5 m/s; freeze, runs of >= 0.1 s with |v_o| < 0.1 m/s while |v_S| >= 1 m/s;
       ghost_move and rest drift of the stops; the ghost's steps over 2 m that neither a received teleport
       nor the player's explains (over 1 m once the player's own motion over the frame is taken off), which
       the other metrics leave out. Bar: 0 at N0-N2 (rest drift <= 0.5 cm, 1 px at 5 m).
  M9   heading: the share of steady frames with |v_o| and |v_p| above 1 m/s whose directions are more
       than 45° apart, bar 0 at N0-N1; the facing's turns not made, bar 0; turn_over (yaw
       overshoot) <= 5° and turn lag (yaw lag) <= 30 ms of the facing's turns; E⊥, the ghost's
       distance across the player's direction at the playhead, over the path's turns to 0.3 s
       past their end, P95 and largest (no bar: not tightened).
  M10  the rate's largest change from one frame to the next (`play.rate`; a hard reset or a frame
       without a rate starts over), C3 r(t) = (playhead(t + 0.5 s) - playhead(t - 0.5 s)) / 1 s over
       steady frames whose whole second, up to the frame its end is read toward, has the player moving
       and no hard reset, P1 >= 0.90 and P99 <= 1.06, and the hard resets.
  M11  the sideways speed |v| |sin(yaw - course)| of the ghost (v_o) and of the player (frame to frame, at
       the same steady frames' playheads), moving at >= 0.5 m/s: P95 and the share above
       0.2 m/s. The foot slip against the clip's tempo needs each clip's stride (n/a).
  M12  over runs of >= 1 s of smooth motion: LDLJ (log dimensionless jerk of the horizontal velocity)
       and SPARC (spectral arc length of the speed, 10 Hz, 5 %), each side's velocity read as L reads
       it; median over the runs. Comparative only.
  M13  E_play (as E P95) horizontal and vertical apart: P50 and P95 of the steady frames, P95 of the
       start. Bar: P95 <= 10 cm at N0-N1.
"""
import argparse
import json
import math
import os
import re
import statistics
import subprocess
import sys

try:
    import numpy as np
except ImportError:  # `python self-replica-table.py` without uv reading the script's dependencies
    if os.environ.get("SELF_REPLICA_ANALYZE_REEXEC"):
        raise
    env = dict(os.environ, SELF_REPLICA_ANALYZE_REEXEC="1")
    sys.exit(subprocess.call(
        ["uv", "run", "--no-project", "--with", "numpy", "python", os.path.abspath(__file__), *sys.argv[1:]],
        env=env))

NAN = float("nan")
SETTLE = 0.25            # ghost frames this soon after its first are left out, s (as the rig)
MOVING = 0.5             # the player moves, m/s (MOVING in metrics.rs)
TP_BEFORE, TP_AFTER = 0.1, 0.3   # window left out around a teleport, s
TP_STEP = 2.0            # a step longer than this in one frame is a teleport, m
STAGE_FRAMES = 1         # the sender's stage the fit may choose instead of none, recorded frames
VJ_WINDOW, VJ_SPAN = 0.1, 0.05   # metrics.rs VELOCITY_WINDOW, VELOCITY_SPAN
METRICS = (("L", "L, ms", 0), ("e_p95", "E P95, cm", 1), ("extrap_pct", "Extrapolating, % of moving frames", 1),
           ("dv_p99", "Δv P99, m/s", 2))
CELL = re.compile(r"^(?P<profile>.+?)__(?P<scenario>.+)\.jsonl$")
DELAY = ("d_p50", "Receiver delay P50, ms", 0)
LIVE_FIT_MS = 400.0      # live: the playhead's offset from the source's clock is fitted within 0..this, ms
FIT_EDGE_MS = 2.0        # live: an offset this close to a bound of its search is warned about, ms
LIVE_FIT = ("fitMs", "Live offset, ms", 0)
GRID = 1 / 120           # the source's path is sampled this often for the events, s
FAST, STAND, STAND_HOLD = 1.0, 0.05, 0.3   # a stop: from >= FAST m/s to < STAND m/s held STAND_HOLD s
STOP_BEFORE, STOP_AFTER = 0.2, 1.0         # a stop's window around the stop on the playhead, s
NEAR = 0.05              # a ghost this close to the stop point has stopped there, m
TURN_RATE, TURN_HOLD, TURN_TAIL = 90.0, 0.05, 10.0   # a turn: > TURN_RATE deg/s for TURN_HOLD s, ends < TURN_TAIL
TURN_BEFORE = 0.3        # a turn's ghost frames start this long before it, so the ghost's facing before it is seen, s
TURN_AFTER, TURN_E_AFTER = 0.5, 0.3        # yaw overshoot and E max windows past a turn's end, s
TAKE_OFF = 2.0           # a take-off: the climb grows upward by more than this from one frame to the next, m/s
LANDED = 0.2             # the recorder's `grounded`: the feet within this of the ground (PLAYER_LANDED_THRESHOLD), m
APEX_AFTER = 0.2         # a jump's ghost apex window ends this long after the landing, s
JUMP_NEAR = 0.15         # a take-off's lag and dip are read this close to it, s
ARC_TRIM = 0.05          # g_eff: the parabola leaves out this much at each end of the arc, s
GHOST_MOVE = 0.1         # a standing ghost moves faster than this, m/s (M8 ghost_move)
# perception (--perception, M1-M13)
START, GAP = 1.0, 0.3    # the start: the ghost's first second, and the second after a gap of > GAP s or a hard reset
SMOOTH_ACC, SMOOTH_AROUND = 1.0, 0.2       # smooth motion: |a_S| < 1 m/s^2 within 0.2 s each way
SMOOTH_SPAN = 0.025      # a_S from the velocities this far each way (one 240 fps frame would read the rounding), s
EVENT_AROUND = 0.15      # an event's window each way, s
IMPULSE = 1.0            # an impulse: the player's horizontal velocity changes by this over 0.1 s, m/s
DV_STRICT, DV_SEEN = 0.13, 0.4             # Δv: strict (d' 0.25) and seen (d' about 1), m/s
PULSE_HZ = 10            # the state rate whose harmonics M3 sums, Hz
STILL_SPEED = 1e-3       # M3: a window whose speed varies less than this (SD, m/s) has no share of power at 10 Hz
PERCEIVED_TAU = 0.04     # M4's low-pass time constant, s
BACKWARD = 0.2           # M8 backward: v_o along the player's direction below minus this, m/s, >= 2 frames
FREEZE_OBS, FREEZE_SRC, FREEZE_MIN = 0.1, 1.0, 0.1   # M8 freeze: |v_o| < 0.1 m/s, |v_S| >= 1 m/s, >= 0.1 s
HEADING_SPEED, HEADING_OFF = 1.0, 45.0     # M9 heading: both faster than 1 m/s and apart by more than 45°
C3_SPAN = 1.0            # M10 C3: r(t) over this, s
SLIP = 0.2               # M11: a sideways speed above this, m/s
EVENT_METRICS = (("stops", "Stops", 0), ("over_cm", "Overrun max, cm", 1), ("over_ms", "Overrun max, ms", 0),
                 ("return_cm", "Return max, cm", 1), ("settle_ms", "Settle max, ms", 0), ("unsettled", "Unsettled", 0),
                 ("turns", "Turns", 0), ("unmade", "Turns not made", 0), ("yaw_over", "Yaw overshoot max, deg", 1),
                 ("yaw_lag_p50", "Yaw lag P50, ms", 0), ("turn_e_max", "Turn E max, cm", 1),
                 ("jumps", "Jumps", 0), ("apex_cm", "Apex error, cm", 1), ("apex_ms", "Apex time error, ms", 0))


def hnorm(v):
    return np.hypot(v[..., 0], v[..., 2])


def q(a, p):
    """Nearest-rank quantile (as metrics.rs), NaN for none."""
    a = np.asarray(a, dtype=float)
    a = a[np.isfinite(a)]
    if a.size == 0:
        return NAN
    return float(np.percentile(a, p, method="inverted_cdf"))


class Path:
    """Positions over time, linear between samples (`source_pos` in metrics.rs)."""

    def __init__(self, t, pos):
        self.t, self.pos = t, pos
        dts = np.diff(t)
        # half-width of the velocity difference: one frame each side is exact on a parabola
        self.hv = float(np.median(dts)) if dts.size else 1 / 60

    def at(self, tau):
        tau = np.asarray(tau, dtype=float)
        return np.stack([np.interp(tau, self.t, self.pos[:, k]) for k in range(3)], axis=-1)

    def vel(self, tau, h=None):
        h = self.hv if h is None else h
        return (self.at(np.asarray(tau) + h) - self.at(np.asarray(tau) - h)) / (2 * h)


def _vec_ok(v):
    return isinstance(v, list) and len(v) == 3 and all(isinstance(x, (int, float)) for x in v)


def read_lines(path):
    """The JSON objects of a JSONL file, skipping blank and unparsable lines and lines that are not objects."""
    with open(path, encoding="utf-8-sig") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(d, dict):
                yield d


def _num(v):
    return NAN if not isinstance(v, (int, float)) or isinstance(v, bool) else float(v)


def _obj(v):
    """`v` when it is a JSON object, else an empty one."""
    return v if isinstance(v, dict) else {}


class Recording:
    def __init__(self, path, lines=None):
        """`lines`, when given, are the recording's objects (a merged live recording); `path` names it."""
        self.path, self.name = path, os.path.basename(path)
        self.header, self.nets, self.teleports, self.arrivals = {}, [], [], []
        self.playbacks = []  # (t, edges) of each `playback` line
        self.live = None  # a live recording's merge and playhead offset, set by measure()
        self.perception = None  # its perception metrics by edges mode, set by measure() when asked
        P = {"t": [], "pos": [], "yaw": [], "grounded": []}
        G = {"t": [], "pos": [], "tsrc": [], "tsent": [], "extrap": [], "yaw": [], "d": [], "rate": [], "hard": []}
        for d in read_lines(path) if lines is None else lines:
            if not isinstance(d, dict):
                continue
            typ = d.get("type")
            if typ == "header":
                self.header = d
            elif typ == "net":
                self.nets.append(d)
            elif typ == "teleport":
                self.teleports.append(d)
            elif typ == "playback" and _wall(d.get("t")):
                self.playbacks.append((float(d["t"]), _obj(d.get("playback")).get("edges")))
            elif typ == "frame":
                t = d.get("t")
                if not isinstance(t, (int, float)) or isinstance(t, bool):
                    continue
                if _obj(d.get("io")).get("teleports"):
                    self.arrivals.append(t)
                p = _obj(d.get("player"))
                if _vec_ok(p.get("pos")):
                    P["t"].append(t)
                    P["pos"].append(p["pos"])
                    P["yaw"].append(_num(p.get("yaw")))
                    P["grounded"].append(p.get("grounded") is not False)
                g = _obj(d.get("ghost"))
                play = _obj(g.get("play"))
                if _vec_ok(g.get("pos")):
                    G["t"].append(t)
                    G["pos"].append(g["pos"])
                    G["tsrc"].append(NAN if play.get("tSrc") is None else play["tSrc"])
                    G["tsent"].append(NAN if play.get("tSent") is None else play["tSent"])
                    G["extrap"].append(bool(play.get("extrapolating")))
                    G["yaw"].append(_num(g.get("yaw")))
                    G["d"].append(_num(play.get("d")))
                    G["rate"].append(_num(play.get("rate")))
                    G["hard"].append(play.get("hardReset") is True)
        # only the ghost frames that carry a playhead
        sel = np.isfinite(np.array(G["tsrc"], dtype=float))
        if int(sel.sum()) < 10:
            raise SystemExit(f"{self.name}: fewer than 10 ghost frames with a playhead")
        for k in G:
            G[k] = [v for v, ok in zip(G[k], sel) if ok]
        self.p_t = np.array(P["t"], dtype=float)
        keep = np.concatenate([[True], np.diff(self.p_t) > 0]) if self.p_t.size else np.array([], bool)
        self.p_t = self.p_t[keep]
        self.p_pos = np.array(P["pos"], dtype=float).reshape(-1, 3)[keep]
        self.p_yaw = np.array(P["yaw"], dtype=float)[keep]
        self.p_grounded = np.array(P["grounded"], dtype=bool)[keep]
        self.g_t = np.array(G["t"], dtype=float)
        gkeep = np.concatenate([[True], np.diff(self.g_t) > 0]) if self.g_t.size else np.array([], bool)
        self.g_t = self.g_t[gkeep]
        self.g_pos = np.array(G["pos"], dtype=float).reshape(-1, 3)[gkeep]
        self.g_tsrc = np.array(G["tsrc"], dtype=float)[gkeep]
        self.g_tsent = np.array(G["tsent"], dtype=float)[gkeep]
        self.g_extrap = np.array(G["extrap"], dtype=bool)[gkeep]
        self.g_yaw = np.array(G["yaw"], dtype=float)[gkeep]
        self.g_d = np.array(G["d"], dtype=float)[gkeep]
        self.g_rate = np.array(G["rate"], dtype=float)[gkeep]
        self.g_hard = np.array(G["hard"], dtype=bool)[gkeep]
        # the edges mode each ghost frame plays in: the header's `playback`, then each `playback` line's
        first = _obj(self.header.get("playback")).get("edges")
        marks = sorted(self.playbacks, key=lambda m: m[0])
        times = np.array([m[0] for m in marks], dtype=float)
        names = [str(first or "-")]
        for _, edges in marks:  # a line without `edges` keeps the mode before it
            names.append(str(edges) if edges else names[-1])
        self.g_mode = np.array(names, dtype=object)[np.searchsorted(times, self.g_t, side="right")]

    def pulse(self, net=None):
        pulse = ((net or self.header.get("net") or {}).get("pulse") or {})
        return float(pulse.get("oneWayMs") or 0.0), float(pulse.get("jitterMs") or 0.0)


def fit_shift(gt, go, src, sel):
    """L: the one shift (s) with the smallest median 3D distance to the player while it moves, over the
    ghost frames `sel` (0..1.5 s by 5 ms, then 1 ms around the best; as metrics.rs best_shift)."""
    def cost(shift):
        taus = gt[sel] - shift
        mv = hnorm(src.vel(taus)) >= MOVING
        if mv.sum() < 10:
            return None
        return float(np.median(np.linalg.norm(go[sel][mv] - src.at(taus[mv]), axis=1)))

    best = None
    for s in np.arange(0.0, 1.5 + 1e-9, 0.005):
        c = cost(s)
        if c is not None and (best is None or c < best[1]):
            best = (s, c)
    if best:
        for s in np.arange(best[0] - 0.005, best[0] + 0.0051, 0.001):
            c = cost(s)
            if c is not None and c < best[1]:
                best = (s, c)
    return best


def frame_back(tau, p_t, n):
    """The player's time n recorded frames before `tau` (by frame index, linear between frames)."""
    if n == 0:
        return tau
    k = np.arange(p_t.size, dtype=float)
    return np.interp(np.interp(tau, p_t, k) - n, k, p_t)


def playhead_tau(rec, src, gt, go, settled, src_masked, obs_masked, fit=None):
    """The player's time the ghost plays at each ghost frame: `tSrc` less the uplink, fitted per network
    segment inside [oneWayMs, oneWayMs + jitterMs], and STAGE_FRAMES recorded frames back when the
    player's send carries the pose of the frame before (`tSent`, which holds no uplink, decides; without
    it, the fit of the segment with the most moving frames). A live recording takes no frame back: without
    `tSent` a frame back at one offset is the same playhead as none at a larger one. `fit`, a dict,
    receives per segment `segments`: (start s, low ms, high ms, the uplink taken ms, whether it is the middle for want of
    moving frames)."""
    taken = []
    segs = [(0.0, *rec.pulse())]
    for n in rec.nets:
        segs.append((float(n["t"]), *rec.pulse(n.get("net"))))
    seg_of = np.searchsorted([s[0] for s in segs], gt, side="right") - 1
    u_hat = np.array([(segs[i][1] + segs[i][2] / 2) / 1000 for i in seg_of])
    votes = []
    live = bool(_obj(rec.header.get("net")).get("live"))

    def moving_frames(idx, ow):
        base = rec.g_tsrc[idx] - ow / 1000
        return (hnorm(src.vel(base)) >= MOVING) & ~src_masked(base) & ~obs_masked(gt[idx])

    def best(o, tsrc, cands, stage):
        costs = [float(np.median(np.linalg.norm(o - src.at(frame_back(tsrc - c / 1000, rec.p_t, stage)), axis=1)))
                 for c in cands]
        i = int(np.argmin(costs))
        return float(cands[i]), costs[i]

    for si, (_, ow, jit) in enumerate(segs):
        idx = np.flatnonzero((seg_of == si) & settled)
        if idx.size == 0:
            taken.append(None)
            continue
        ok = moving_frames(idx, ow)
        o, tsrc = go[idx][ok], rec.g_tsrc[idx][ok]
        if ok.sum() >= 10:
            cands = np.arange(ow, ow + jit + 0.5, 1.0)
            u, cost0 = best(o, tsrc, cands, 0)
            if not live:
                u1, cost1 = best(o, tsrc, cands, STAGE_FRAMES)
                if cost1 < cost0:
                    u = u1
                votes.append((int(ok.sum()), STAGE_FRAMES if cost1 < cost0 else 0))
            taken.append([u, False])
        else:
            u = ow + jit / 2
            taken.append([u, True])
        u_hat[idx] = u / 1000
        u_hat[(seg_of == si) & ~settled] = u / 1000
    sel = settled & np.isfinite(rec.g_tsent)
    sel[sel] &= (hnorm(src.vel(rec.g_tsent[sel])) >= MOVING) & ~src_masked(rec.g_tsent[sel]) & ~obs_masked(gt[sel])
    if sel.sum() >= 10:
        c0 = float(np.median(np.linalg.norm(go[sel] - src.at(rec.g_tsent[sel]), axis=1)))
        c1 = float(np.median(np.linalg.norm(go[sel] - src.at(frame_back(rec.g_tsent[sel], rec.p_t, STAGE_FRAMES)),
                                            axis=1)))
        stage = STAGE_FRAMES if c1 < c0 else 0
        for si, (_, ow, jit) in enumerate(segs):  # the uplink again, with the stage fixed
            idx = np.flatnonzero((seg_of == si) & settled)
            ok = moving_frames(idx, ow)
            if ok.sum() < 10:
                continue
            u, _ = best(go[idx][ok], rec.g_tsrc[idx][ok], np.arange(ow, ow + jit + 0.5, 1.0), stage)
            u_hat[idx] = u / 1000
            u_hat[(seg_of == si) & ~settled] = u / 1000
            taken[si][0] = u
    else:
        stage = max(votes)[1] if votes else 0
    if fit is not None:
        fit["segments"] = [(float(t0), float(ow), float(ow + jit), *(taken[si] or (NAN, True)))
                           for si, (t0, ow, jit) in enumerate(segs)]
    return frame_back(rec.g_tsrc - u_hat, rec.p_t, stage)


def velocity_jumps(src, gt, go, tau, settled, masked):
    """|dv_ghost - dv_player| per ghost frame, horizontal, as metrics.rs `velocity_jump_*`:
      dv(t) = (P(t+.075) - P(t+.025) - P(t-.025) + P(t-.075)) / 0.05
    on the path drawn straight between the ghost's frames, the player's at this frame's playhead shift
    (t - tau) held over the window. A window that touches a teleport window is left out.
    Returns (values, valid mask)."""
    idx = np.flatnonzero(settled)
    out = np.full(gt.shape, NAN)
    valid = np.zeros(gt.shape, bool)
    if idx.size < 4:
        return out, valid
    times = gt[idx]
    pos = go[idx]
    reach = (VJ_WINDOW + VJ_SPAN) / 2
    sel = (times - reach >= times[0]) & (times + reach <= times[-1])
    offs = np.array([reach, VJ_WINDOW / 2 - VJ_SPAN / 2, -(VJ_WINDOW / 2 - VJ_SPAN / 2), -reach])
    sign = np.array([1.0, -1.0, -1.0, 1.0])
    n = times.size

    def lerp_index(x):
        j = np.clip(np.searchsorted(times, x, side="right") - 1, 0, n - 2)
        f = np.clip((x - times[j]) / (times[j + 1] - times[j]), 0.0, 1.0)
        return j, f

    t_i = times[sel]
    shift = (gt - tau)[idx][sel]
    dvo = np.zeros((t_i.size, 3))
    dvs = np.zeros((t_i.size, 3))
    for o_, sg in zip(offs, sign):
        j, f = lerp_index(t_i + o_)
        dvo += sg * (pos[j] * (1 - f)[:, None] + pos[j + 1] * f[:, None])
        a = src.at(times[j] - shift)
        b = src.at(times[j + 1] - shift)
        dvs += sg * (a * (1 - f)[:, None] + b * f[:, None])
    d = (dvo - dvs) / VJ_SPAN
    vals = np.hypot(d[:, 0], d[:, 2])
    mk_t = gt[masked & settled]
    ok = np.ones(t_i.size, bool)
    if mk_t.size:
        lo = np.searchsorted(mk_t, t_i - reach - 1e-9)
        hi = np.searchsorted(mk_t, t_i + reach + 1e-9, side="right")
        ok = hi == lo
    gi = idx[sel]
    out[gi] = vals
    valid[gi] = ok
    return out, valid


def analyze(rec, ctx=None):
    """The four numbers of one recording (see the module's docstring). `ctx`, a dict, receives what the
    event metrics and the receiver's delay read: the paths, the playhead and the frames kept."""
    if rec.p_t.size < 10 or rec.g_t.size < 10:
        raise SystemExit(f"{rec.name}: too few frames (player {rec.p_t.size}, ghost {rec.g_t.size})")
    src = Path(rec.p_t, rec.p_pos)
    obs = Path(rec.g_t, rec.g_pos)
    gt, go = rec.g_t, rec.g_pos

    tps = [float(tp["t"]) for tp in rec.teleports]
    steps = np.linalg.norm(np.diff(rec.p_pos, axis=0), axis=1)
    unmarked = [float(rec.p_t[i + 1]) for i in np.flatnonzero(steps > TP_STEP)
                if all(abs(rec.p_t[i + 1] - x) > TP_AFTER for x in tps)]
    all_tps = sorted(tps + unmarked)
    gsteps = np.linalg.norm(np.diff(go, axis=0), axis=1)
    ghost_jumps = [(float(gt[i]), float(gt[i + 1])) for i in np.flatnonzero(gsteps > TP_STEP)
                   if all(abs(gt[i + 1] - x) > TP_AFTER + 0.1 for x in rec.arrivals)]
    obs_windows = [(x - TP_BEFORE, x + TP_AFTER) for x in rec.arrivals] + \
                  [(a - TP_BEFORE, b + TP_AFTER) for a, b in ghost_jumps]

    def src_masked(tau):
        tau = np.asarray(tau)
        mk = np.zeros(tau.shape, bool)
        for x in all_tps:
            mk |= (tau >= x - TP_BEFORE) & (tau <= x + TP_AFTER)
        return mk

    def obs_masked(t):
        t = np.asarray(t)
        mk = np.zeros(t.shape, bool)
        for lo, hi in obs_windows:
            mk |= (t >= lo) & (t <= hi)
        return mk

    settled = gt >= gt[0] + SETTLE
    fit = {}
    tau = playhead_tau(rec, src, gt, go, settled, src_masked, obs_masked, fit)
    masked = src_masked(tau) | obs_masked(gt)
    use = settled & ~masked
    m = {}
    drive = use & ((hnorm(src.vel(tau)) >= MOVING) | (hnorm(obs.vel(gt)) >= MOVING))
    m["extrap_pct"] = 100.0 * float(rec.g_extrap[drive].mean()) if drive.any() else NAN
    best = fit_shift(gt, go, src, use)
    m["L"] = best[0] * 1000 if best else NAN
    m["e_p95"] = q(hnorm(go - src.at(tau))[use] * 100, 95)
    dv, valid = velocity_jumps(src, gt, go, tau, settled, masked)
    m["dv_p99"] = q(dv[valid], 99)
    if ctx is not None:
        # the ghost's steps over 2 m that neither a received teleport nor the player's own explains: what is left
        # once the player's own movement over the frame's duration (which a long frame makes large) is taken off
        # is over 1 m, so a playhead skip that draws a step just over 2 m still counts
        own = src.at(tau[1:]) - src.at(tau[1:] - np.diff(gt))
        off = np.linalg.norm(np.diff(go, axis=0) - own, axis=1)
        unexplained = [(a, b) for a, b in ghost_jumps if off[np.searchsorted(gt, a)] > TP_STEP / 2
                       and not src_masked(np.interp([a, b], gt, tau)).any()]
        ctx.update(src=src, obs=obs, tau=tau, use=use, masked=masked, src_masked=src_masked, fit=fit,
                   ghost_jumps=unexplained)
    return m


# ----------------------------------------------------------------------------------------- receiver delay, events

def runs(mask):
    """(start, end) index pairs of the True runs of a boolean array, end exclusive."""
    d = np.diff(np.concatenate([[0], np.asarray(mask, dtype=np.int8), [0]]))
    return list(zip(np.flatnonzero(d == 1), np.flatnonzero(d == -1)))


def receiver_delay(rec, ctx):
    """Receiver delay P50, ms: the median of `ghost.play.d` over the frames kept; NaN without one."""
    d = rec.g_d[ctx["use"]]
    d = d[np.isfinite(d)]
    return float(np.median(d)) * 1000 if d.size else NAN


def unwrap_deg(a):
    return np.degrees(np.unwrap(np.radians(a)))


def crossing(x0, x1, y0, y1):
    """Where the line through (x0, y0) and (x1, y1) crosses zero."""
    return x0 + (-y0 / (y1 - y0) if y1 != y0 else 0.0) * (x1 - x0)


def find_stops(rec, ctx, ts, sps, smask):
    src, tau, use, gt, go = ctx["src"], ctx["tau"], ctx["use"], rec.g_t, rec.g_pos
    out = []
    back = int(round(1.0 / GRID))
    for a, b in runs((sps < STAND) & ~smask):
        if a == 0 or (b - a) * GRID < STAND_HOLD:
            continue
        lo = max(0, a - back)
        if sps[lo:a].max() < FAST or smask[lo:a].any():
            continue
        tau_s, tau_end = float(ts[a]), float(ts[b - 1])
        v = src.vel(np.arange(tau_s - 0.1, tau_s + 1e-9, GRID)).mean(axis=0)
        if math.hypot(v[0], v[2]) < 1e-6:
            v = src.vel(np.arange(tau_s - 0.3, tau_s + 1e-9, GRID)).mean(axis=0)
        n = math.hypot(v[0], v[2])
        if n < 1e-6:
            continue
        idx = np.flatnonzero(use & (tau >= tau_s - STOP_BEFORE) & (tau <= min(tau_s + STOP_AFTER, tau_end)))
        if idx.size < 5:
            continue
        reached = np.flatnonzero(tau[idx] >= tau_s)
        if reached.size == 0:
            continue
        rel = go[idx] - src.at(tau_s)
        along = (rel[:, 0] * v[0] + rel[:, 2] * v[2]) / n
        dur = np.append(np.diff(gt), 0.0)[idx]  # to the next ghost frame, kept or not
        far = np.flatnonzero(hnorm(rel) > NEAR)
        unsettled = bool(far.size) and bool(far[-1] == idx.size - 1)
        if far.size == 0 or far[-1] < reached[0]:
            settle, t_settled = 0.0, gt[idx[reached[0]]]
        elif unsettled:
            settle, t_settled = NAN, NAN
        else:
            settle = float(gt[idx[far[-1] + 1]] - gt[idx[reached[0]]]) * 1000
            t_settled = gt[idx[far[-1] + 1]]
        retreat = -np.diff(along) / np.diff(gt[idx])  # the speed back against the direction
        moves, drift = NAN, NAN
        if math.isfinite(t_settled):  # the ghost standing: from its settle to the player's next start
            ri = np.flatnonzero(use & (gt >= t_settled) & (tau >= tau_s) & (tau <= tau_end))
            if ri.size >= 2:
                steps = hnorm(go[ri[1:]] - go[ri[:-1]])
                moves = len(runs((steps / np.diff(gt[ri]) > GHOST_MOVE) & (np.diff(ri) == 1)))
                own = hnorm(np.diff(src.at(tau[ri]), axis=0))
                drift = max(0.0, float((steps - own)[np.diff(ri) == 1].sum())) * 100
        out.append({"t": tau_s, "stand_s": tau_end - tau_s, "over_cm": max(0.0, float(along.max())) * 100,
                    "over_ms": float(dur[along > NEAR].sum()) * 1000,
                    "return_cm": max(0.0, float(along.max() - along[-1])) * 100,
                    "v_back": max(0.0, float(retreat.max())) if retreat.size else NAN,
                    "settle_ms": settle, "unsettled": unsettled, "ghost_move": moves, "rest_drift_cm": drift})
    return out


def find_turns(rec, ctx, ts, smask):
    src, tau, use, go = ctx["src"], ctx["tau"], ctx["use"], rec.g_pos
    ok_p, ok_g = np.isfinite(rec.p_yaw), np.isfinite(rec.g_yaw)
    if ok_p.sum() < 10 or ok_g.sum() < 10:
        return []
    p_t, p_yaw = rec.p_t[ok_p], unwrap_deg(rec.p_yaw[ok_p])
    gy = np.full(rec.g_yaw.shape, NAN)
    gy[ok_g] = unwrap_deg(rec.g_yaw[ok_g])

    def yaw_src(x):
        return np.interp(x, p_t, p_yaw)

    h = ctx["src"].hv
    rate = (yaw_src(ts + h) - yaw_src(ts - h)) / (2 * h)
    merged = []
    for a, b in runs((np.abs(rate) > TURN_RATE) & ~smask):
        if merged and (a - merged[-1][1]) * GRID < TURN_HOLD and np.sign(rate[a]) == np.sign(rate[merged[-1][0]]):
            merged[-1][1] = b
        else:
            merged.append([a, b])
    spans = []
    for a, b in merged:
        if (b - a) * GRID < TURN_HOLD:
            continue
        sgn = np.sign(rate[a])
        while a > 0 and sgn * rate[a - 1] > TURN_TAIL:
            a -= 1
        while b < ts.size and sgn * rate[b] > TURN_TAIL:
            b += 1
        if spans and ts[a] <= spans[-1][1]:
            continue
        spans.append((float(ts[a]), float(ts[b - 1])))
    out = []
    for k, (ta, tb) in enumerate(spans):
        nxt = spans[k + 1][0] if k + 1 < len(spans) else math.inf
        prev = spans[k - 1][1] if k else -math.inf
        ys, ye = float(yaw_src(ta)), float(yaw_src(tb))
        if abs(ye - ys) < 1e-6:
            continue
        sgn = 1.0 if ye > ys else -1.0
        idx = np.flatnonzero(use & np.isfinite(gy) & (tau >= max(ta - TURN_BEFORE, prev))
                             & (tau <= min(tb + TURN_AFTER, nxt)))
        if idx.size < 5:
            continue
        k0 = idx[np.argmin(np.abs(tau[idx] - ta))]
        po = gy[idx] + 360.0 * round((float(yaw_src(tau[k0])) - gy[k0]) / 360.0)
        after = tau[idx] >= tb
        # past the final facing, less the player's own turning on past it at the same playheads
        own = np.maximum(0.0, sgn * (yaw_src(tau[idx]) - ye))
        over = max(0.0, float((sgn * (po[after] - ye) - own[after]).max())) if after.any() else NAN
        mid = (ys + ye) / 2
        sg = ts[(ts >= ta) & (ts <= tb)]
        cs = sgn * (yaw_src(sg) - mid)
        co = sgn * (po - mid)
        # the ghost's crossings in the turn's sense: a drift before the turn may be past its middle already
        ic, js = np.flatnonzero(cs >= 0), np.flatnonzero((co[:-1] < 0) & (co[1:] >= 0)) + 1
        lag, unmade = NAN, False
        if ic.size and ic[0] > 0:
            i = ic[0]
            tau_c = crossing(sg[i - 1], sg[i], cs[i - 1], cs[i])
            if js.size:
                tos = [crossing(tau[idx[j - 1]], tau[idx[j]], co[j - 1], co[j]) for j in js]
                lag = float(min(tos, key=lambda x: abs(x - tau_c)) - tau_c) * 1000
            else:  # seen on both sides of the player's crossing, the ghost never crosses
                unmade = bool(tau[idx].min() <= tau_c and after.any())
        e = use & (tau >= ta) & (tau <= tb + TURN_E_AFTER)
        e_max = float(hnorm(go[e] - src.at(tau[e])).max()) * 100 if e.any() else NAN
        out.append({"t": ta, "dur_ms": (tb - ta) * 1000, "angle": ye - ys, "yaw_over": over, "lag_ms": lag,
                    "unmade": unmade, "e_max_cm": e_max})
    return out


def take_offs(rec):
    """The player's take-offs, jumps and air jumps, as indices of its frames: its climb between two frames
    grows upward by more than TAKE_OFF m/s over the one before (metrics.rs TAKE_OFF), and a frame of the climb
    that follows is off the ground. `grounded` holds while the feet are within LANDED of the ground, so a jump
    leaves it some frames into its climb, a step up a stair never, and walking off a ledge has no climb."""
    t, y = rec.p_t, rec.p_pos[:, 1]
    if t.size < 3:
        return np.array([], int)
    c = np.diff(y) / np.diff(t)
    k = np.flatnonzero((c[1:] > 0) & (c[1:] - c[:-1] > TAKE_OFF)) + 1

    def leaves(a):
        j = a + 1
        while j < t.size and y[j] > y[j - 1]:
            if not rec.p_grounded[j]:
                return True
            j += 1
        return False
    return np.array([a for a in k if leaves(a)], int)


def find_jumps(rec, ctx):
    tau, use, go, gt = ctx["tau"], ctx["use"], rec.g_pos, rec.g_t
    out = []
    ks = take_offs(rec)
    for n, a in enumerate(ks):
        nxt = int(ks[n + 1]) if n + 1 < ks.size else rec.p_t.size
        # the landing: the first frame back on the ground once the jump has left it
        air = next((j for j in range(a + 1, nxt) if not rec.p_grounded[j]), None)
        land = None if air is None else next((j for j in range(air + 1, nxt) if rec.p_grounded[j]), None)
        b = nxt if land is None else land + 1
        t_to = float(rec.p_t[a])
        t_end = float(rec.p_t[nxt]) if nxt < rec.p_t.size else math.inf
        if land is not None:
            t_end = min(t_end, float(rec.p_t[land]) + APEX_AFTER)
        if ctx["src_masked"](np.arange(t_to, min(t_end, float(rec.p_t[-1])) + 1e-9, GRID)).any():
            continue
        idx = np.flatnonzero(use & (tau >= t_to) & (tau < t_end))
        if idx.size < 5:
            continue
        k = a + int(np.argmax(rec.p_pos[a:b, 1]))
        kg = idx[int(np.argmax(go[idx, 1]))]
        pt, py = rec.p_t, rec.p_pos[:, 1]
        # the take-off's lag: when the ghost's climb, between two of its frames at their playheads' middle,
        # passes half the player's first climb
        v_to, lag = float((py[a + 1] - py[a]) / (pt[a + 1] - pt[a])), NAN
        near = np.flatnonzero(use & (tau >= t_to - JUMP_NEAR) & (tau < t_end))
        pair = near[:-1][np.diff(near) == 1]
        if pair.size >= 2:
            climb = (go[pair + 1, 1] - go[pair, 1]) / (gt[pair + 1] - gt[pair]) - v_to / 2
            mid = (tau[pair] + tau[pair + 1]) / 2
            up = np.flatnonzero(climb > 0)
            if up.size and up[0] > 0:
                i = up[0]
                lag = (crossing(mid[i - 1], mid[i], climb[i - 1], climb[i]) - t_to) * 1000
        # the dip under the take-off: the ghost's lowest point below the player's lowest at the same playheads
        # (a take-off from the ground only; the floor is not recorded, so a level one is assumed)
        dip = NAN
        around = use & (np.abs(tau - t_to) <= JUMP_NEAR)
        if rec.p_grounded[a] and around.any():
            dip = max(0.0, float(ctx["src"].at(tau[around])[:, 1].min() - go[around, 1].min())) * 100
        # g_eff: a parabola through each side's height over the airborne arc, 50 ms in from each end, both read at
        # the ghost's playheads there (the arc is no parabola, so the same samples on each side); the player's over
        # those playheads, the ghost's on the observer's clock, so a ghost that plays the arc slower draws a lower g
        g_ratio = NAN
        arc_end = float(pt[land]) if land is not None else (float(pt[nxt]) if nxt < pt.size else NAN)
        lo, hi = t_to + ARC_TRIM, arc_end - ARC_TRIM
        if hi - lo >= 0.1:
            ps = (pt >= lo) & (pt <= hi)
            gs = use & (tau >= lo) & (tau <= hi)
            if ps.sum() >= 6 and gs.sum() >= 6:
                g_src = -2 * np.polyfit(tau[gs], ctx["src"].at(tau[gs])[:, 1], 2)[0]
                g_obs = -2 * np.polyfit(gt[gs], go[gs, 1], 2)[0]
                g_ratio = float(g_obs / g_src) if g_src > 0 else NAN
        out.append({"t": t_to, "air_s": float(rec.p_t[land]) - t_to if land is not None else NAN,
                    "height_m": float(rec.p_pos[k, 1] - rec.p_pos[a, 1]),
                    "apex_cm": float(go[kg, 1] - rec.p_pos[k, 1]) * 100,
                    "apex_ms": float(tau[kg] - rec.p_t[k]) * 1000,
                    "lag_ms": lag, "dip_cm": dip, "g_ratio": g_ratio})
    return out


def event_summary(ev):
    st, tu, ju = ev["stops"], ev["turns"], ev["jumps"]

    def finite(rows, k):
        return [r[k] for r in rows if math.isfinite(r[k])]

    apex = max((r for r in ju if math.isfinite(r["apex_cm"])), key=lambda r: abs(r["apex_cm"]), default=None)
    return {"stops": len(st), "over_cm": _most(st, "over_cm"), "over_ms": _most(st, "over_ms"),
            "return_cm": _most(st, "return_cm"), "settle_ms": _most(st, "settle_ms"),
            "unsettled": sum(1 for r in st if r["unsettled"]),
            "turns": len(tu), "unmade": sum(1 for r in tu if r["unmade"]),
            "yaw_over": _most(tu, "yaw_over"), "yaw_lag_p50": median(finite(tu, "lag_ms")),
            "turn_e_max": _most(tu, "e_max_cm"),
            "jumps": len(ju), "apex_cm": apex["apex_cm"] if apex else NAN, "apex_ms": apex["apex_ms"] if apex else NAN}


def recording_events(rec, ctx):
    """The stops, turns and jumps of one recording (see the module's docstring) and their summary."""
    ts = np.arange(rec.p_t[0], rec.p_t[-1], GRID)
    sps = hnorm(ctx["src"].vel(ts))
    smask = ctx["src_masked"](ts)
    ev = {"stops": find_stops(rec, ctx, ts, sps, smask), "turns": find_turns(rec, ctx, ts, smask),
          "jumps": find_jumps(rec, ctx)}
    ev["summary"] = event_summary(ev)
    return ev


# ----------------------------------------------------------------------------------------- perception (M1-M13)

def level(name):
    """The network level of a profile's name, N0 for `clean`, N<k> for `n<k>-...`; None when unknown."""
    name = str(name or "")
    if name == "clean":
        return 0
    m = re.match(r"^n(\d+)\b", name)
    return int(m.group(1)) if m else None


def recording_level(rec):
    return level(_obj(rec.header.get("net")).get("profile"))


def window_max(x, half):
    """The largest of x within `half` samples each way."""
    if x.size == 0:
        return x
    pad = np.concatenate([np.full(half, -np.inf), x, np.full(half, -np.inf)])
    return np.lib.stride_tricks.sliding_window_view(pad, 2 * half + 1).max(axis=1)


def frame_of(times, t):
    """The frame each of `t` falls in: the index of the frame it starts at."""
    return np.clip(np.searchsorted(times, t, side="right") - 1, 0, times.size - 2)


def frame_vel(times, pos, t):
    """The velocity of the path drawn straight between frames, over the frame each of `t` falls in."""
    j = frame_of(times, t)
    return (pos[j + 1] - pos[j]) / (times[j + 1] - times[j])[:, None]


def on_grid(mask, gt, grid):
    """A ghost-frame mask on a time grid: true where both ghost frames around the time are."""
    return np.interp(grid, gt, mask.astype(float)) >= 1 - 1e-9


def low_pass(x, dt):
    """Two first-order low-passes of time constant PERCEIVED_TAU in a row along axis 0 (M4: the eye
    smooths speed over about 40 ms, Werkhoven et al. 1992), each starting at the first value."""
    a = 1 - math.exp(-dt / PERCEIVED_TAU)
    for _ in range(2):
        y = np.empty_like(x)
        y[0] = x[0]
        for i in range(1, len(x)):
            y[i] = y[i - 1] + a * (x[i] - y[i - 1])
        x = y
    return x


def ldlj(vel, dt):
    """Log dimensionless jerk of a velocity profile (LDLJ-V, Balasubramanian et al. 2015):
    -ln(T^3 / v_peak^2 * integral |d2v/dt2|^2 dt); higher is smoother."""
    speed = np.linalg.norm(vel, axis=1)
    peak = float(speed.max())
    jerk = np.gradient(np.gradient(vel, dt, axis=0), dt, axis=0)
    total = float((np.linalg.norm(jerk, axis=1) ** 2).sum() * dt)
    dur = dt * (len(vel) - 1)
    if peak <= 0 or total <= 0:
        return NAN
    return -math.log(dur ** 3 / peak ** 2 * total)


def sparc(speed, fs):
    """Spectral arc length of a speed profile (SPARC, Balasubramanian et al. 2015); closer to 0 is smoother.
    It reads the spectrum up to 10 Hz, above 5 % of its peak, zero-padded 16 times."""
    nfft = int(2 ** (math.ceil(math.log2(len(speed))) + 4))
    f = np.arange(nfft) * fs / nfft
    mag = np.abs(np.fft.fft(speed, nfft))
    if mag.max() <= 0:
        return NAN
    mag = mag / mag.max()
    sel = f <= 10.0
    f, mag = f[sel], mag[sel]
    above = np.flatnonzero(mag >= 0.05)
    f, mag = f[above[0]:above[-1] + 1], mag[above[0]:above[-1] + 1]
    if f.size < 2:
        return 0.0
    return -float(np.sum(np.sqrt((np.diff(f) / (f[-1] - f[0])) ** 2 + np.diff(mag) ** 2)))


def course_deg(v):
    """The heading of a horizontal velocity, degrees as `yaw` counts it (0 facing -z, counter-clockwise)."""
    return np.degrees(np.arctan2(-v[..., 0], -v[..., 2]))


def lateral(speed, yaw, course):
    """The sideways part of a speed, |v| |sin(yaw - course)|, m/s."""
    return speed * np.abs(np.sin(np.radians(yaw - course)))


def path_turns(ts, vel_at, smask):
    """The player's path turning: its horizontal heading TURN_HOLD after a moment more than TURN_RATE * 2 TURN_HOLD
    from its heading TURN_HOLD before, moving at both, for >= TURN_HOLD, as (start, end) times (the corners of M9's
    E⊥; the facing's turns are `find_turns`'). Key input turns at once, within the frames of one velocity, so a turn
    is no rate held for a time."""
    if ts.size < 2:
        return []
    a, b = vel_at(ts - TURN_HOLD), vel_at(ts + TURN_HOLD)
    turned = np.abs((course_deg(b) - course_deg(a) + 180) % 360 - 180)
    on = (turned > TURN_RATE * 2 * TURN_HOLD) & (hnorm(a) >= MOVING) & (hnorm(b) >= MOVING) & ~smask
    return [(float(ts[i]), float(ts[j - 1])) for i, j in runs(on) if (j - i) * GRID >= TURN_HOLD]


def source_events(rec, ctx, ts, smask):
    """The events the perception metrics set apart, as (kind, start, end) on the player's clock: take-off (`take_offs`),
    landing (the first frame back on the ground), start and stop (the player's speed rising or falling through
    MOVING), turn (`path_turns`) and impulse (the player's horizontal velocity changing by IMPULSE or more over
    0.1 s)."""
    src = ctx["src"]
    vel = src.vel(ts)
    sp = hnorm(vel)
    ev = [("take-off", float(rec.p_t[k]), float(rec.p_t[k])) for k in take_offs(rec)]
    g = rec.p_grounded
    ev += [("landing", float(rec.p_t[i]), float(rec.p_t[i])) for i in np.flatnonzero(~g[:-1] & g[1:]) + 1]
    up = np.flatnonzero((sp[:-1] < MOVING) & (sp[1:] >= MOVING)) + 1
    down = np.flatnonzero((sp[:-1] >= MOVING) & (sp[1:] < MOVING)) + 1
    ev += [("start", float(ts[i]), float(ts[i])) for i in up if not smask[i]]
    ev += [("stop", float(ts[i]), float(ts[i])) for i in down if not smask[i]]
    ev += [("turn", a, b) for a, b in path_turns(ts, src.vel, smask)]
    dv = hnorm(src.vel(ts + VJ_WINDOW / 2) - src.vel(ts - VJ_WINDOW / 2))
    ev += [("impulse", float(ts[a]), float(ts[b - 1])) for a, b in runs((dv >= IMPULSE) & ~smask)]
    return ev


def perception_frames(rec, ctx):
    """The per-frame quantities of the perception metrics, and the masks that split the ghost frames."""
    src, tau, use, masked = ctx["src"], ctx["tau"], ctx["use"], ctx["masked"]
    gt, go = rec.g_t, rec.g_pos
    ts = np.arange(rec.p_t[0], rec.p_t[-1], GRID)
    smask = ctx["src_masked"](ts)
    # the start: the ghost's first second, and the second after a gap in its frames or a jump of its playhead
    restart = np.zeros(gt.size, bool)
    restart[0] = True
    restart[1:] |= (np.diff(gt) > GAP) | (rec.g_hard[1:] & ~rec.g_hard[:-1])
    since = gt - np.maximum.accumulate(np.where(restart, gt, -np.inf))
    start = (since < START) & ~masked
    steady = use & ~start
    # a frame before a restart whose Δv reads past it: neither smooth nor other moving
    count = np.cumsum(restart)
    read_to = np.searchsorted(gt, gt + (VJ_WINDOW + VJ_SPAN) / 2).clip(max=gt.size - 1)
    before = count[read_to] > count
    # smooth: |a_S| < 1 m/s^2 within 0.2 s each way of the playhead, while the player moves
    h = SMOOTH_SPAN
    acc = np.linalg.norm(src.vel(ts + h) - src.vel(ts - h), axis=1) / (2 * h)
    calm = window_max(acc, int(round(SMOOTH_AROUND / GRID))) < SMOOTH_ACC
    v_s = src.vel(tau)
    sp_s = hnorm(v_s)
    calm_at = np.interp(tau, ts, calm.astype(float)) >= 1 - 1e-9
    events = source_events(rec, ctx, ts, smask)
    kinds = {}
    for kind, a, b in events:
        kinds.setdefault(kind, np.zeros(gt.size, bool))
        kinds[kind] |= (tau >= a - EVENT_AROUND) & (tau <= b + EVENT_AROUND)
    in_event = np.zeros(gt.size, bool)
    for mk in kinds.values():
        in_event |= mk
    dv, valid = velocity_jumps(src, gt, go, tau, np.ones(gt.size, bool), masked)
    # the ghost's velocity over each frame from the one before (v_o)
    vo = np.zeros((gt.size, 3))
    vo[1:] = np.diff(go, axis=0) / np.diff(gt)[:, None]
    # the player's over the same time up to this frame's playhead (v_p): both sides change speed in one frame,
    # and a playhead faster or slower than the clock still shows
    vp = np.zeros((gt.size, 3))
    vp[1:] = (src.at(tau) - src.at(tau - np.diff(gt, prepend=gt[0])))[1:] / np.diff(gt)[:, None]
    have_vo = np.zeros(gt.size, bool)
    have_vo[1:] = ~masked[1:] & ~masked[:-1]
    moving = steady & ~before & (sp_s >= MOVING) & ~in_event
    return dict(start=start, steady=steady, smooth=moving & calm_at, other=moving & ~calm_at,
                in_event=steady & in_event, kinds={k: steady & mk for k, mk in kinds.items()}, events=events,
                dv=dv, valid=valid, vo=vo, vp=vp, have_vo=have_vo, v_s=v_s, sp_s=sp_s,
                tangent=v_s / np.maximum(sp_s, 1e-9)[:, None], err=go - src.at(tau), dur=np.append(np.diff(gt), 0.0))


def first_at(tau, t):
    """The first ghost frame whose playhead reaches `t`, the last frame when none does. The playhead is not
    sorted (its arrivals jitter, a hard reset moves it back), so it is searched in order, not by bisection."""
    reached = np.flatnonzero(tau >= t)
    return int(reached[0]) if reached.size else tau.size - 1


def _most(rows, k, size=False):
    vals = [abs(r[k]) if size else r[k] for r in rows if math.isfinite(r[k])]
    return max(vals) if vals else NAN


def perception_values(rec, ctx, F, ev, sel, mode):
    """The perception metrics (M1-M13) over the ghost frames `sel` and the events played in `mode`."""
    src, obs, tau = ctx["src"], ctx["obs"], ctx["tau"]
    gt, go = rec.g_t, rec.g_pos
    m = {}
    dv, valid = F["dv"], F["valid"]
    # M1: Δv by context; M2: its episodes per second of smooth motion
    for part, name in (("smooth", "smooth"), ("other", "other"), ("in_event", "events"), ("start", "start")):
        vals = dv[F[part] & sel & valid]
        m[f"m1_{name}_p95"], m[f"m1_{name}_p99"] = q(vals, 95), q(vals, 99)
        m[f"m1_{name}_max"] = float(vals.max()) if vals.size else NAN
        m[f"m1_{name}_share"] = 100.0 * float((vals > DV_STRICT).mean()) if vals.size else NAN
    m["m1_by_event_p99"] = {k: q(dv[mk & sel & valid], 99) for k, mk in sorted(F["kinds"].items())}
    smooth = F["smooth"] & sel & valid
    secs = float(F["dur"][smooth].sum())
    m["m2_smooth_s"] = secs
    for thr, key in ((DV_STRICT, "m2_strict_per_s"), (DV_SEEN, "m2_seen_per_s")):
        m[key] = len(runs(smooth & (dv > thr))) / secs if secs > 0 else NAN
    # M3, M4, M12 on a 120 Hz grid of the ghost's clock: M3 and M4 read each side's velocity over the frame the
    # grid falls in (as drawn), M12 the smoother one over the frames around it (as L reads it)
    grid = np.arange(gt[0], gt[-1], GRID)
    g_tau = np.interp(grid, gt, tau)
    g_vo, g_vs = frame_vel(gt, go, grid), F["vp"][frame_of(gt, grid) + 1]
    s_vo, s_vs = obs.vel(grid), src.vel(g_tau)
    mods, shares, ld_s, ld_o, sp_s, sp_o = [], [], [], [], [], []
    per = int(round(1 / GRID))
    for a, b in runs(on_grid(F["smooth"] & sel, gt, grid)):
        for w0 in range(a, b - per + 1, per):
            so, ss = hnorm(g_vo[w0:w0 + per]), hnorm(g_vs[w0:w0 + per])
            if ss.mean() <= 0:
                continue
            mods.append((q(so, 95) - q(so, 5)) / ss.mean() * 100)
            if so.std() >= STILL_SPEED:  # a speed that does not change has no spectrum to share out
                spec = np.abs(np.fft.rfft(so - so.mean())) ** 2
                shares.append(spec[PULSE_HZ::PULSE_HZ].sum() / spec[1:].sum() * 100)
        if b - a >= per:
            ld_s.append(ldlj(s_vs[a:b][:, [0, 2]], GRID))
            ld_o.append(ldlj(s_vo[a:b][:, [0, 2]], GRID))
            sp_s.append(sparc(hnorm(s_vs[a:b]), 1 / GRID))
            sp_o.append(sparc(hnorm(s_vo[a:b]), 1 / GRID))
    m["m3_windows"] = len(mods)
    m["m3_mod_p50"], m["m3_mod_max"] = median(mods), (max(mods) if mods else NAN)
    m["m3_pulse_share"] = median(shares)
    diffs = [np.linalg.norm(low_pass(g_vo[a:b][:, [0, 2]], GRID) - low_pass(g_vs[a:b][:, [0, 2]], GRID), axis=1)
             for a, b in runs(on_grid(F["steady"] & sel, gt, grid)) if b - a >= 2]
    d = np.concatenate(diffs) if diffs else np.array([])
    m["m4_rms"] = float(np.sqrt((d ** 2).mean())) if d.size else NAN
    m["m4_max"] = float(d.max()) if d.size else NAN
    m["m12_ldlj_src"], m["m12_ldlj_obs"] = median(ld_s), median(ld_o)
    m["m12_sparc_src"], m["m12_sparc_obs"] = median(sp_s), median(sp_o)

    # M6, M7, M9: the events whose playhead first falls on a ghost frame of this mode
    def played(t):
        return rec.g_mode[first_at(tau, t)] == mode

    st = [r for r in ev["stops"] if played(r["t"])]
    ju = [r for r in ev["jumps"] if played(r["t"])]
    tu = [r for r in ev["turns"] if played(r["t"])]
    m["m6_stops"], m["m6_unsettled"] = len(st), sum(1 for r in st if r["unsettled"])
    m["m6_over_cm"], m["m6_return_cm"] = _most(st, "over_cm"), _most(st, "return_cm")
    m["m6_v_back"], m["m6_settle_ms"] = _most(st, "v_back"), _most(st, "settle_ms")
    m["m7_jumps"] = len(ju)
    m["m7_lag_ms"], m["m7_dip_cm"] = _most(ju, "lag_ms", size=True), _most(ju, "dip_cm")
    ratios = [r["g_ratio"] for r in ju if math.isfinite(r["g_ratio"])]
    m["m7_g_min"], m["m7_g_max"] = (min(ratios), max(ratios)) if ratios else (NAN, NAN)
    m["m7_peak_cm"] = peak_cm(rec, ctx, sel)
    m["m7_frame_ms"] = float(np.median(np.diff(gt))) * 1000
    # M8
    # backward against the player's velocity over the ghost's frame (v_p), not at the playhead, which turns before
    # the playhead reaches a reversal
    vo, vp, have = F["vo"], F["vp"], F["have_vo"] & F["steady"] & sel
    along = (vo[:, 0] * vp[:, 0] + vo[:, 2] * vp[:, 2]) / np.maximum(hnorm(vp), 1e-9)
    back = have & (hnorm(vp) >= MOVING) & (along < -BACKWARD)
    m["m8_backward"] = sum(1 for a, b in runs(back) if b - a >= 2)
    still = have & (F["sp_s"] >= FREEZE_SRC) & (hnorm(vo) < FREEZE_OBS)
    m["m8_freeze"] = sum(1 for a, b in runs(still) if gt[b - 1] - gt[a - 1] >= FREEZE_MIN - 1e-9)
    m["m8_ghost_move"] = sum(r["ghost_move"] for r in st if math.isfinite(r["ghost_move"]))
    m["m8_rest_drift_cm"] = _most(st, "rest_drift_cm")
    m["m8_ghost_jumps"] = sum(1 for _, b in ctx["ghost_jumps"] if sel[np.searchsorted(gt, b)])
    # M9
    both = have & (hnorm(vo) > HEADING_SPEED) & (hnorm(vp) > HEADING_SPEED)
    off = (course_deg(vo[both]) - course_deg(vp[both]) + 180) % 360 - 180
    m["m9_heading_pct"] = 100.0 * float((np.abs(off) > HEADING_OFF).mean()) if both.any() else NAN
    m["m9_turns"], m["m9_unmade"] = len(tu), sum(1 for r in tu if r["unmade"])
    m["m9_turn_over"], m["m9_turn_lag_ms"] = _most(tu, "yaw_over"), _most(tu, "lag_ms", size=True)
    corner = np.zeros(gt.size, bool)
    for kind, a, b in F["events"]:
        if kind == "turn":
            corner |= (tau >= a) & (tau <= b + TURN_E_AFTER)
    corner &= F["steady"] & sel
    e_perp = np.abs(F["err"][:, 0] * F["tangent"][:, 2] - F["err"][:, 2] * F["tangent"][:, 0]) * 100
    m["m9_e_perp_p95"] = q(e_perp[corner], 95)
    m["m9_e_perp_max"] = float(e_perp[corner].max()) if corner.any() else NAN
    # M10
    m.update(tempo(rec, ctx, F, sel))
    # M11: the sideways part of each side's speed
    turn_ok = have & np.isfinite(rec.g_yaw) & (hnorm(vo) >= MOVING)
    lat_o = lateral(hnorm(vo[turn_ok]), rec.g_yaw[turn_ok], course_deg(vo[turn_ok]))
    pv, faced = frame_vel(rec.p_t, rec.p_pos, tau), np.isfinite(rec.p_yaw)
    p_ok = have & (hnorm(pv) >= MOVING) & faced.any()
    p_yaw = np.interp(tau[p_ok], rec.p_t[faced], unwrap_deg(rec.p_yaw[faced])) if p_ok.any() else np.array([])
    lat_s = lateral(hnorm(pv[p_ok]), p_yaw, course_deg(pv[p_ok]))
    m["m11_lat_obs_p95"], m["m11_lat_src_p95"] = q(lat_o, 95), q(lat_s, 95)
    m["m11_lat_obs_share"] = 100.0 * float((lat_o > SLIP).mean()) if lat_o.size else NAN
    m["m11_lat_src_share"] = 100.0 * float((lat_s > SLIP).mean()) if lat_s.size else NAN
    # M13
    e_h, e_v = hnorm(F["err"]) * 100, np.abs(F["err"][:, 1]) * 100
    steady, start = F["steady"] & sel, F["start"] & sel
    m["m13_h_p50"], m["m13_h_p95"] = q(e_h[steady], 50), q(e_h[steady], 95)
    m["m13_v_p50"], m["m13_v_p95"] = q(e_v[steady], 50), q(e_v[steady], 95)
    m["m13_start_h_p95"], m["m13_start_v_p95"] = q(e_h[start], 95), q(e_v[start], 95)
    return m


def peak_cm(rec, ctx, sel):
    """The rig's `peak_cm` (metrics.rs): over each rise of the player, from its take-off to the next one's, the
    ghost's highest point at its playheads less the player's highest at the same playheads; the largest size, cm.
    The take-offs are `take_offs`' (a step up a stair is none here)."""
    tau, use, go = ctx["tau"], ctx["use"] & sel, rec.g_pos
    rises = rec.p_t[take_offs(rec)]
    if rises.size == 0:
        return NAN
    stretch = np.searchsorted(rises, tau, side="right")
    own = ctx["src"].at(tau)[:, 1]
    out = NAN
    for k in np.unique(stretch[use & (stretch >= 1)]):
        f = use & (stretch == k)
        d = abs(float(go[f, 1].max() - own[f].max())) * 100
        out = d if not math.isfinite(out) else max(out, d)
    return out


def tempo(rec, ctx, F, sel):
    """M10: the playback rate's largest change from one frame to the next (`play.rate`, as the rig's
    `largest_step`: where the player moves at the playhead; a hard reset or a frame without a rate starts it
    over), C3 r(t) = (tau(t + 0.5) - tau(t - 0.5)) / 1 s at P1 and P99 (the player moving for the whole second,
    with no hard reset in it or on the frame its end is read toward), and the hard resets."""
    gt, tau, masked = rec.g_t, ctx["tau"], ctx["masked"]
    rate, hard = rec.g_rate, rec.g_hard
    step, last = NAN, None
    for i in range(gt.size):
        if hard[i] or not math.isfinite(rate[i]) or masked[i]:
            last = None
            continue
        if last is not None and sel[i] and F["sp_s"][i] >= MOVING:
            step = abs(rate[i] - last) if not math.isfinite(step) else max(step, abs(rate[i] - last))
        last = rate[i]
    half = C3_SPAN / 2
    r = (np.interp(gt + half, gt, tau) - np.interp(gt - half, gt, tau)) / C3_SPAN
    bad_t = gt[(F["sp_s"] < MOVING) | hard | masked]
    # up to the frame r(t) reads the window's end toward: a hard reset there moves the playhead read between frames
    ends = gt[np.searchsorted(gt, gt + half).clip(max=gt.size - 1)]
    clear = np.searchsorted(bad_t, ends, side="right") == np.searchsorted(bad_t, gt - half)
    ok = (gt - half >= gt[0]) & (gt + half <= gt[-1]) & clear & sel & F["steady"]
    return {"m10_rate_step": step, "m10_c3_p1": q(r[ok], 1), "m10_c3_p99": q(r[ok], 99),
            "m10_hard_resets": int((hard & sel).sum())}


def perception(rec, ctx, ev):
    """{edges mode: the perception metrics} of one recording; `ev` its events (recording_events)."""
    F = perception_frames(rec, ctx)
    return {mode: perception_values(rec, ctx, F, ev, rec.g_mode == mode, mode)
            for mode in sorted(set(rec.g_mode[F["steady"] | F["start"]]))}


def _le(bar):
    return lambda v: v <= bar


def _ge(bar):
    return lambda v: v >= bar


# The perception table's rows: key, label, decimals, how a matrix joins its scenarios' values (`med`ian, `max`,
# `min`, `sum`), the bar as printed, the test a value passes (None: no bar; "frame": within one ghost frame) and the
# highest network level the bar holds at (None: every level). A row without a key is a metric the recordings
# cannot give; its last field says what it needs.
PERCEPTION = (
    ("m1_smooth_p95", "M1 Δv smooth P95, m/s", 2, "med", "", None, None),
    ("m1_smooth_p99", "M1 Δv smooth P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_smooth_max", "M1 Δv smooth max, m/s", 2, "max", "", None, None),
    ("m1_smooth_share", "M1 Δv smooth > 0.13 m/s, %", 1, "med", "", None, None),
    ("m1_other_p95", "M1 Δv other moving P95, m/s", 2, "med", "", None, None),
    ("m1_other_p99", "M1 Δv other moving P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_other_max", "M1 Δv other moving max, m/s", 2, "max", "", None, None),
    ("m1_other_share", "M1 Δv other moving > 0.13 m/s, %", 1, "med", "", None, None),
    ("m1_events_p95", "M1 Δv events P95, m/s", 2, "med", "", None, None),
    ("m1_events_p99", "M1 Δv events P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_events_max", "M1 Δv events max, m/s", 2, "max", "", None, None),
    ("m1_events_share", "M1 Δv events > 0.13 m/s, %", 1, "med", "", None, None),
    ("m1_start_p95", "M1 Δv start P95, m/s", 2, "med", "", None, None),
    ("m1_start_p99", "M1 Δv start P99, m/s", 2, "med", "≤ 0.4", _le(0.4), None),
    ("m1_start_max", "M1 Δv start max, m/s", 2, "max", "", None, None),
    ("m1_start_share", "M1 Δv start > 0.13 m/s, %", 1, "med", "", None, None),
    ("m2_strict_per_s", "M2 Δv > 0.13 m/s episodes per smooth s", 2, "med", "< 0.5", lambda v: v < 0.5, None),
    ("m2_seen_per_s", "M2 Δv > 0.4 m/s episodes per smooth s", 2, "med", "0", _le(0.0), None),
    ("m3_mod_p50", "M3 speed modulation P50 of 1 s windows, %", 1, "med", "≤ 12 (strict ≤ 5)", _le(12), None),
    ("m3_mod_max", "M3 speed modulation max of 1 s windows, %", 1, "max", "≤ 12 (strict ≤ 5)", _le(12), None),
    ("m3_pulse_share", "M3 speed power at 10 Hz and harmonics, %", 1, "med", "", None, None),
    ("m4_rms", "M4 perceived Δv (τ 40 ms) RMS, m/s", 3, "med", "comparative", None, None),
    ("m4_max", "M4 perceived Δv (τ 40 ms) max, m/s", 2, "max", "≤ 0.4", _le(0.4), None),
    (None, "M5 pairs: class, step, false breaks on smooth motion", 0, "", "< 5 %; steps ≤ 0.13 m/s", None,
     "n/a (needs the receiver's per-pair class, step and arrival times)"),
    ("m6_stops", "M6 stops", 0, "sum", "", None, None),
    ("m6_over_cm", "M6 stop overshoot max, cm", 1, "max", "≤ 5", _le(5), None),
    ("m6_return_cm", "M6 stop return max, cm", 1, "max", "≤ 5 (target 2)", _le(5), None),
    ("m6_v_back", "M6 stop v_back max, m/s", 2, "max", "≤ 0.4", _le(0.4), None),
    ("m6_settle_ms", "M6 stop settle max, ms", 0, "max", "", None, None),
    ("m6_unsettled", "M6 stops the ghost does not settle at", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m7_jumps", "M7 jumps", 0, "sum", "", None, None),
    ("m7_lag_ms", "M7 take-off lag max size, ms", 0, "max", "≤ 1 frame", "frame", None),
    ("m7_dip_cm", "M7 dip at take-off max, cm (level floor)", 1, "max", "≤ 1", _le(1), None),
    ("m7_g_min", "M7 g_eff ratio min", 2, "min", "≥ 0.92", _ge(0.92), None),
    ("m7_g_max", "M7 g_eff ratio max", 2, "max", "≤ 1.30", _le(1.30), None),
    ("m7_peak_cm", "M7 peak_cm", 1, "max", "", None, None),
    ("m8_backward", "M8 backward", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m8_freeze", "M8 freeze ≥ 100 ms", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m8_ghost_move", "M8 ghost_move", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m8_rest_drift_cm", "M8 rest_drift max, cm", 2, "max", "0 (≤ 0.5: 1 px at 5 m; N0–N2)", _le(0.5), 2),
    ("m8_ghost_jumps", "M8 ghost steps > 2 m no teleport explains", 0, "sum", "0 (N0–N2)", _le(0), 2),
    ("m9_heading_pct", "M9 heading > 45°, % of moving frames", 2, "med", "0 (N0–N1)", _le(0), 1),
    ("m9_turns", "M9 facing turns", 0, "sum", "", None, None),
    ("m9_unmade", "M9 facing turns the ghost does not make", 0, "sum", "0", _le(0), None),
    ("m9_turn_over", "M9 turn_over yaw max, deg", 1, "max", "≤ 5", _le(5), None),
    ("m9_turn_lag_ms", "M9 turn lag max size, ms", 0, "max", "≤ 30", _le(30), None),
    ("m9_e_perp_p95", "M9 E⊥ on path turns P95, cm", 1, "med", "not tightened", None, None),
    ("m9_e_perp_max", "M9 E⊥ on path turns max, cm", 1, "max", "not tightened", None, None),
    ("m10_rate_step", "M10 rate change per frame max", 3, "max", "", None, None),
    ("m10_c3_p1", "M10 C3 r(t) P1", 3, "med", "≥ 0.90", _ge(0.90), None),
    ("m10_c3_p99", "M10 C3 r(t) P99", 3, "med", "≤ 1.06", _le(1.06), None),
    ("m10_hard_resets", "M10 hard resets", 0, "sum", "", None, None),
    (None, "M11 foot slip (body speed less the clip's tempo)", 0, "", "comparative", None,
     "n/a (needs each locomotion clip's stride, m per cycle)"),
    ("m11_lat_obs_p95", "M11 sideways speed P95, replica, m/s", 2, "med", "comparative", None, None),
    ("m11_lat_src_p95", "M11 sideways speed P95, source, m/s", 2, "med", "comparative", None, None),
    ("m11_lat_obs_share", "M11 sideways > 0.2 m/s, replica, %", 1, "med", "comparative", None, None),
    ("m11_lat_src_share", "M11 sideways > 0.2 m/s, source, %", 1, "med", "comparative", None, None),
    ("m12_ldlj_src", "M12 LDLJ smooth, source", 2, "med", "comparative", None, None),
    ("m12_ldlj_obs", "M12 LDLJ smooth, replica", 2, "med", "comparative", None, None),
    ("m12_sparc_src", "M12 SPARC smooth, source", 3, "med", "comparative", None, None),
    ("m12_sparc_obs", "M12 SPARC smooth, replica", 3, "med", "comparative", None, None),
    ("m13_h_p50", "M13 E_play horizontal P50, cm", 1, "med", "", None, None),
    ("m13_h_p95", "M13 E_play horizontal P95, cm", 1, "med", "≤ 10 (N0–N1)", _le(10), 1),
    ("m13_v_p50", "M13 E_play vertical P50, cm", 1, "med", "", None, None),
    ("m13_v_p95", "M13 E_play vertical P95, cm", 1, "med", "≤ 10 (N0–N1)", _le(10), 1),
    ("m13_start_h_p95", "M13 E_play horizontal start P95, cm", 1, "med", "", None, None),
    ("m13_start_v_p95", "M13 E_play vertical start P95, cm", 1, "med", "", None, None),
)


def perception_rows(cells):
    """A profile's perception metrics over its recordings, by mode ({mode: values}); `cells` holds each
    recording's {mode: values}. Each row joins its values as PERCEPTION says; a barred row joined by its median
    keeps each recording's value in `scenarios`, so the table can mark those past the bar."""
    out = {}
    for mode in sorted({mo for c in cells for mo in c}):
        vals = [c[mode] for c in cells if mode in c]
        row = {}
        for key, _, _, agg, _, test, _ in PERCEPTION:
            if key is None:
                continue
            xs = [v[key] for v in vals if v.get(key) is not None and math.isfinite(v[key])]
            row[key] = (NAN if not xs else max(xs) if agg == "max" else min(xs) if agg == "min"
                        else sum(xs) if agg == "sum" else median(xs))
            if agg == "med" and test is not None and len(xs) > 1:
                row.setdefault("scenarios", {})[key] = xs
        row["m7_frame_ms"] = median([v["m7_frame_ms"] for v in vals])
        out[mode] = row
    return out


def perception_table(columns):
    """The perception metrics, a row each with its bar, a column per (label, values, network
    level); a value past its bar, at a level the bar holds at, is marked ✗ (level None: unknown, every bar holds). A
    median of a matrix's scenarios within its bar shows how many of them are past it, as `(1/3 ✗)`."""
    out = ["| Metric | Bar | " + " | ".join(label for label, _, _ in columns) + " |",
           "|" + "---|" * (2 + len(columns))]
    for key, label, dec, _, bar, test, scope in PERCEPTION:
        if key is None:
            out.append(f"| {label} | {bar} | " + " | ".join(scope for _ in columns) + " |")
            continue
        cells = []
        for _, vals, lvl in columns:
            v = vals.get(key, NAN)
            passes = test
            if test == "frame":
                frame = vals.get("m7_frame_ms", NAN)
                passes = (lambda x, f=frame: x <= f) if math.isfinite(frame) else None
            holds = scope is None or lvl is None or lvl <= scope
            past = passes and holds and v is not None and math.isfinite(v) and not passes(v)
            each = vals.get("scenarios", {}).get(key, ())
            worse = sum(1 for x in each if not passes(x)) if passes and holds and not past else 0
            cells.append(efmt(v, dec) + (" ✗" if past else f" ({worse}/{len(each)} ✗)" if worse else ""))
        out.append(f"| {label} | {bar} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def perception_columns(after, lvl, before=None, before_lvl=None):
    """The perception table's columns: each mode of `after`, `before`'s beside it when given, each run at its own
    network level."""
    cols = []
    for mode in sorted(set(after) | set(before or {})):
        name = mode if mode != "-" else "edges not recorded"
        if before is not None and mode in before:
            cols.append((f"{name} (before)", before[mode], before_lvl))
        if mode in after:
            cols.append((f"{name} (after)" if before is not None else name, after[mode], lvl))
    return cols


# ----------------------------------------------------------------------------------------- live input

def _wall(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def wall_zero(rec):
    """The wall clock at a live recording's t = 0: the footer's `wallAtZero`, else the frames' median `wz`."""
    z = _obj(rec["footer"]).get("wallAtZero")
    if _wall(z):
        return float(z)
    wz = [f["wz"] for f in rec["frames"] if _wall(f.get("wz"))]
    return float(statistics.median(wz)) if wz else None


def merge_live(src_path, obs_path):
    """One `dcl-self-replica/2` recording from two live ones: `player` from the source's (the client that
    moves), `ghost` from the observer's (the source as the other client draws it), both on the clock of the
    source's t = 0. The observer's frames are kept while their playhead, at any offset the fit may take
    (0..LIVE_FIT_MS), falls within the source's recording. Returns its lines."""
    def load(path):
        r = {"header": {}, "footer": None, "frames": [], "teleports": [], "playbacks": []}
        for d in read_lines(path):
            typ = d.get("type")
            if typ == "header":
                r["header"] = d
            elif typ == "footer":
                r["footer"] = d
            elif typ == "teleport":
                r["teleports"].append(d)
            elif typ == "playback" and _wall(d.get("t")):
                r["playbacks"].append(d)
            elif typ == "frame" and isinstance(d.get("t"), (int, float)) and not isinstance(d.get("t"), bool):
                r["frames"].append(d)
        return r

    s, o = load(src_path), load(obs_path)
    zs, zo = wall_zero(s), wall_zero(o)
    for z, path in ((zs, src_path), (zo, obs_path)):
        if z is None:
            raise SystemExit(f"{path}: no wall clock (`wz` on the frames or `wallAtZero` in the footer)")
    shift = zo - zs  # observer t + shift = source t
    source = str(s["header"].get("wallet") or "").lower()
    if not source:
        raise SystemExit(f"{src_path}: the header names no `wallet`, so the observer's frames of it cannot be told")
    peer = str(o["header"].get("peer") or "").lower() or None
    if peer and source != peer:
        raise SystemExit(f"{obs_path}: records the peer {peer}, not the source {source}")
    no_io = {"sent": 0, "sentAnims": 0, "movements": 0, "teleports": 0, "anims": 0}
    frames = [{"t": f["t"], "dt": f.get("dt"), "player": f["player"], "ghost": None, "io": no_io}
              for f in s["frames"] if isinstance(f.get("player"), dict)]
    if not frames:
        raise SystemExit(f"{src_path}: no frame carries the source's player")
    lo, hi = min(f["t"] for f in frames) + LIVE_FIT_MS / 1000, max(f["t"] for f in frames)
    mode, others, outside, drawn = None, 0, 0, 0
    for f in o["frames"]:
        g = _obj(f.get("ghost"))
        play = _obj(g.get("play"))
        if not _wall(play.get("tSrc")):
            continue
        if str(g.get("wallet") or "").lower() != source:
            others += 1
            continue
        t_src = play["tSrc"] + shift
        if not lo <= t_src <= hi:
            outside += 1
            continue
        mode = mode or play.get("mode")
        drawn += 1
        frames.append({"t": round(f["t"] + shift, 5), "dt": f.get("dt"), "player": None,
                       "ghost": dict(g, play=dict(play, tSrc=round(t_src, 4), tSent=None)),
                       "io": _obj(f.get("io")) or no_io})
    if not drawn:
        raise SystemExit(f"{obs_path}: no frame draws the source playing within the source's recording; "
                         f"{others} ghost frames name another `ghost.wallet` or none, {outside} play outside "
                         f"the source's recording (the arguments swapped, or the wall clocks disagree)")
    frames.sort(key=lambda f: f["t"])
    header = {"type": "header", "format": "dcl-self-replica/2",
              "clock": "real seconds since the source's recording started", "offsetEast": 0,
              "delayMode": mode or o["header"].get("delayMode"), "playback": o["header"].get("playback"),
              "net": {"profile": "live", "pulse": {"oneWayMs": 0, "jitterMs": LIVE_FIT_MS}, "live": True},
              "live": {"source": s["header"].get("wallet"), "observer": o["header"].get("wallet"),
                       "shiftS": round(shift, 6), "wzSource": zs, "wzObserver": zo, "otherPeerFrames": others,
                       "outsideFrames": outside}}
    footer = {"type": "footer", "frames": len(frames),
              "dropped": (_obj(s["footer"]).get("dropped") or 0) + (_obj(o["footer"]).get("dropped") or 0)}
    # how the observer plays the source, on the source's clock
    playbacks = [dict(d, t=round(d["t"] + shift, 5)) for d in o["playbacks"]]
    return [header, *s["teleports"], *playbacks, *({"type": "frame", "i": i, **f} for i, f in enumerate(frames)),
            footer]


def live_fit(rec, ctx):
    """A live recording's merge (the header's `live`) with the playhead offset its E P95 fit took, `fitMs`, and
    whether that is the middle of the search for want of moving frames, `fitFallback`; None for a self replica.
    Warns on stderr when the offset is the fallback or within FIT_EDGE_MS of a bound of the search."""
    net = _obj(rec.header.get("net"))
    if not net.get("live"):
        return None
    _, low, high, u, fallback = ctx["fit"]["segments"][0]
    at_bound = not fallback and (u - low <= FIT_EDGE_MS or high - u <= FIT_EDGE_MS)
    if fallback:
        print(f"{rec.name}: fewer than 10 moving frames to fit the live playhead offset; it is taken as "
              f"{u:.0f} ms, the middle of {low:.0f}..{high:.0f} ms", file=sys.stderr)
    elif at_bound:
        print(f"{rec.name}: the live playhead offset fit {u:.0f} ms is at the edge of its search, "
              f"{low:.0f}..{high:.0f} ms; E P95 may be too high (the clocks disagree or the delay is outside it)",
              file=sys.stderr)
    return dict(_obj(rec.header.get("live")), fitMs=u, fitFallback=fallback, fitAtBound=at_bound)


def measure(path=None, live=None, merged_out=None, with_events=False, with_perception=False):
    """One recording, or the merge of a live pair: (recording, its numbers and the receiver's delay, events).
    A live recording's `rec.live` holds its merge and its playhead offset (live_fit); `rec.perception`, with
    `with_perception`, its perception metrics by edges mode."""
    if live:
        lines = merge_live(*live)
        if merged_out:
            with open(merged_out, "w", encoding="utf-8") as f:
                f.write("".join(json.dumps(line) + "\n" for line in lines))
        rec = Recording(f"{os.path.basename(live[0])}+{os.path.basename(live[1])}", lines)
    else:
        rec = Recording(path)
    ctx = {}
    m = analyze(rec, ctx)
    m["d_p50"] = receiver_delay(rec, ctx)
    rec.live = live_fit(rec, ctx)
    ev = recording_events(rec, ctx) if with_events or with_perception else None
    rec.perception = perception(rec, ctx, ev) if with_perception else None
    return rec, m, ev if with_events else None

# ----------------------------------------------------------------------------------------- the table

def matrix(directory, events=None, percept=None):
    """{profile: {scenario: metrics}} of a matrix dir's recordings; `events` and `percept`, dicts, receive each
    recording's events and perception metrics (by edges mode) by `<profile>__<scenario>`."""
    out = {}
    for name in sorted(os.listdir(directory)):
        c = CELL.match(name)
        if not c:
            continue
        path = os.path.join(directory, name)
        if os.path.getsize(path) == 0:
            continue
        if events is None and percept is None:
            m = analyze(Recording(path))
        else:
            rec, ctx = Recording(path), {}
            m = analyze(rec, ctx)
            ev = recording_events(rec, ctx)
            if events is not None:
                events[f"{c['profile']}__{c['scenario']}"] = ev
            if percept is not None:
                percept[f"{c['profile']}__{c['scenario']}"] = perception(rec, ctx, ev)
        out.setdefault(c["profile"], {})[c["scenario"]] = m
    if not out:
        raise SystemExit(f"{directory}: no <profile>__<scenario>.jsonl recordings")
    return out


def profile_perception(cells):
    """{profile: {mode: values}} from each recording's perception metrics by `<profile>__<scenario>`."""
    by = {}
    for name, per_mode in cells.items():
        by.setdefault(CELL.match(name + ".jsonl")["profile"], []).append(per_mode)
    return {profile: perception_rows(c) for profile, c in by.items()}


def median(values):
    xs = [v for v in values if v is not None and math.isfinite(v)]
    return statistics.median(xs) if xs else NAN


def rows(cells):
    return {key: {k: median([m[k] for m in by.values()]) for k, _, _ in METRICS} | {"n": len(by)}
            for key, by in cells.items()}


def fmt(v, dec):
    return "-" if v is None or not math.isfinite(v) else f"{v:.{dec}f}"


def order(profile):
    return (profile != "clean", profile)


def table(after, before=None):
    head = "| Network | Scenarios | " + " | ".join(label for _, label, _ in METRICS) + " |"
    out = [head, "|" + "---|" * (2 + len(METRICS))]
    for key in sorted(after, key=order):
        a, b = after[key], (before or {}).get(key)
        cells = [f"{fmt(b[k], d)} → {fmt(a[k], d)}" if b else fmt(a[k], d) for k, _, d in METRICS]
        out.append(f"| {key} | {a['n']} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def cell_table(cells):
    out = ["| Network | Scenario | " + " | ".join(label for _, label, _ in METRICS) + " |",
           "|" + "---|" * (2 + len(METRICS))]
    for key in sorted(cells, key=order):
        for scenario, m in sorted(cells[key].items()):
            out.append(f"| {key} | {scenario} | " + " | ".join(fmt(m[k], d) for k, _, d in METRICS) + " |")
    return "\n".join(out)


def recording_table(rec, m, before=None):
    """One recording (a live pair's merge among them) with the receiver's delay, and a live one's playhead
    offset; `before` = (rec, m)."""
    cols = METRICS + (DELAY,)
    m = dict(m)
    bm = dict(before[1]) if before else None
    if rec.live:
        cols += (LIVE_FIT,)
        m["fitMs"] = rec.live["fitMs"]
        if bm is not None:
            bm["fitMs"] = before[0].live["fitMs"] if before[0].live else NAN
    out = ["| Network | Recording | " + " | ".join(label for _, label, _ in cols) + " |",
           "|" + "---|" * (2 + len(cols))]
    cells = [f"{fmt(bm[k], d)} → {fmt(m[k], d)}" if bm else fmt(m[k], d) for k, _, d in cols]
    profile = (rec.header.get("net") or {}).get("profile") or "-"
    out.append(f"| {profile} | {rec.name} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def efmt(v, dec):
    """fmt without a minus on a value that rounds to zero."""
    return fmt(round(v, dec) + 0.0 if v is not None and math.isfinite(v) else v, dec)


def events_table(after, before=None):
    """The events' summary, one row per recording: {name: summary}, `before` by the same names."""
    out = ["| Recording | " + " | ".join(label for _, label, _ in EVENT_METRICS) + " |",
           "|" + "---|" * (1 + len(EVENT_METRICS))]
    for name in sorted(after):
        a, b = after[name], (before or {}).get(name)
        cells = [f"{efmt(b[k], d)} → {efmt(a[k], d)}" if b else efmt(a[k], d) for k, _, d in EVENT_METRICS]
        out.append(f"| {name} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def event_lists(events):
    """One row per stop, turn and jump: {name: events}."""
    def block(title, head, kind, cols):
        lines = [title, "", "| Recording | " + " | ".join(head) + " |", "|" + "---|" * (1 + len(head))]
        for name in sorted(events):
            for r in events[name][kind]:
                lines.append(f"| {name} | " + " | ".join(col(r) for col in cols) + " |")
        return lines

    def num(k, dec):
        return lambda r: efmt(r[k], dec)

    def settle(r):
        return "unsettled" if r["unsettled"] else efmt(r["settle_ms"], 0)

    def yaw_lag(r):
        return "not made" if r["unmade"] else efmt(r["lag_ms"], 0)

    out = block("Stops", ["t, s", "Stand, s", "Overrun, cm", "Overrun, ms", "Return, cm", "Settle, ms",
                           "v_back, m/s", "Ghost moves", "Rest drift, cm"], "stops",
                [num("t", 2), num("stand_s", 2), num("over_cm", 1), num("over_ms", 0), num("return_cm", 1), settle,
                 num("v_back", 2), num("ghost_move", 0), num("rest_drift_cm", 2)])
    out += [""] + block("Turns", ["t, s", "Angle, deg", "Duration, ms", "Yaw overshoot, deg", "Yaw lag, ms",
                                  "E max, cm"], "turns",
                        [num("t", 2), num("angle", 0), num("dur_ms", 0), num("yaw_over", 1), yaw_lag,
                         num("e_max_cm", 1)])
    out += [""] + block("Jumps", ["t, s", "Airtime, s", "Height, m", "Apex error, cm", "Apex time error, ms",
                                  "Take-off lag, ms", "Dip, cm", "g ratio"],
                        "jumps", [num("t", 2), num("air_s", 2), num("height_m", 2), num("apex_cm", 1),
                                  num("apex_ms", 0), num("lag_ms", 0), num("dip_cm", 1), num("g_ratio", 2)])
    return "\n".join(out)


# ----------------------------------------------------------------------------------------- self-test

def synthetic(path, delay, extrap_from=None):
    """A recording whose ghost plays the player exactly, `delay` s behind: stand 1 s, run 4 m/s along x
    for 3 s, stand. The playhead is the player's time plus a 40 ms uplink."""
    fps, ow = 60, 40.0

    def x(t):
        return 4.0 * min(max(t - 1.0, 0.0), 3.0)

    lines = [{"type": "header", "format": "dcl-self-replica/2", "net": {"profile": "custom", "pulse": {"oneWayMs": ow,
                                                                                                         "jitterMs": 0.0}}}]
    for i in range(int(6 * fps)):
        t = i / fps
        frame = {"type": "frame", "i": i, "t": t, "player": {"pos": [x(t), 0.0, 0.0]}, "ghost": None, "io": {}}
        tau = t - delay
        if tau >= 0:
            frame["ghost"] = {"pos": [x(tau), 0.0, 0.0],
                              "play": {"tSrc": tau + ow / 1000, "tSent": tau,
                                       "extrapolating": extrap_from is not None and t >= extrap_from}}
        lines.append(frame)
    lines.append({"type": "footer", "frames": int(6 * fps), "dropped": 0})
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(json.dumps(line) for line in lines) + "\n")


def synthetic_events(path, delay=0.2, run=(4.0, 0.0), turn=90.0, yaw_lag=0.0):
    """A recording with one of each event, the ghost playing the player exactly `delay` s behind but for three
    errors: run at `run` (m/s along x and z, 4 m/s along x) from 0.5 to 2.5 s and stop, where the ghost runs 10 cm
    past the stop point and back over 0.4 s; turn in place by `turn`° (90°) from 3.6 to 3.85 s, where the ghost
    turns 5° past and back over 0.3 s and, with `yaw_lag` s, its facing is that much later than the state it
    plays; jump in place from 4.5 to 5.0 s (apex 0.625 m at 4.75 s), which the ghost plays 10 % lower."""
    fps, ow, t_stop, t_turn = 60, 40.0, 2.5, 3.85
    speed = math.hypot(*run)
    ux, uz = run[0] / speed, run[1] / speed

    def player(t):
        run_s = min(max(t - 0.5, 0.0), 2.0)
        x, z = run[0] * run_s, run[1] * run_s
        yaw = turn * min(max((t - 3.6) / 0.25, 0.0), 1.0)
        y = max(0.0, 5.0 * (t - 4.5) - 10.0 * (t - 4.5) ** 2) if 4.5 < t < 5.0 else 0.0
        return x, z, y, yaw

    lines = [{"type": "header", "format": "dcl-self-replica/2",
              "net": {"profile": "custom", "pulse": {"oneWayMs": ow, "jitterMs": 0.0}}}]
    for i in range(int(6.5 * fps)):
        t = i / fps
        x, z, y, yaw = player(t)
        frame = {"type": "frame", "i": i, "t": t, "dt": 1 / fps, "ghost": None, "io": {},
                 "player": {"pos": [x, y, z], "yaw": yaw, "grounded": y < LANDED}}
        tau = t - delay
        if tau >= 0:
            gx, gz, gy, _ = player(tau)
            gyaw = player(tau - yaw_lag)[3]
            if t_stop <= tau <= t_stop + 0.4:
                over = 0.1 * math.sin(math.pi * (tau - t_stop) / 0.4)
                gx, gz = gx + over * ux, gz + over * uz
            if t_turn + yaw_lag <= tau <= t_turn + yaw_lag + 0.3:
                gyaw += math.copysign(5.0, turn) * math.sin(math.pi * (tau - t_turn - yaw_lag) / 0.3)
            frame["ghost"] = {"pos": [gx, 0.9 * gy, gz], "yaw": gyaw, "grounded": gy < LANDED,
                              "play": {"d": delay, "tSrc": tau + ow / 1000, "tSent": tau, "extrapolating": False}}
        lines.append(frame)
    lines.append({"type": "footer", "frames": int(6.5 * fps), "dropped": 0})
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(json.dumps(line) for line in lines) + "\n")


def split_live(path, src_out, obs_out, late=3.217, wall=1.8e9):
    """Two live recordings from a self-replica one, as two clients write them: the source's `player` on its
    clock, the observer's `ghost` on a clock that starts `late` s later, each with its wall clock at t = 0; the
    observer keeps the playback (the header's and each `playback` line)."""
    lines = list(read_lines(path))
    head = {"type": "header", "format": "dcl-self-replica/2", "live": True}
    playback = next((d.get("playback") for d in lines if d.get("type") == "header"), None)
    src = [dict(head, wallet="0x000000000000000000000000000000000000000a")]
    obs = [dict(head, wallet="0x000000000000000000000000000000000000000b",
                peer="0x000000000000000000000000000000000000000a", playback=playback)]
    for d in lines:
        if d.get("type") == "playback":
            obs.append(dict(d, t=round(d["t"] - late, 5)))
        if d.get("type") != "frame":
            continue
        src.append(dict(d, ghost=None, wz=wall - 0.0004 * (d["i"] % 3)))
        g = d.get("ghost")
        if g:
            g = dict(g, wallet="0x000000000000000000000000000000000000000a",
                     play=dict(g["play"], tSrc=round(g["play"]["tSrc"] - late, 4), tSent=None))
        obs.append(dict(d, t=round(d["t"] - late, 5), ghost=g, player={"pos": [0.0, 0.0, 0.0]}, wz=wall + late))
    src.append({"type": "footer", "wallAtZero": wall})
    obs.append({"type": "footer"})
    for out, ls in ((src_out, src), (obs_out, obs)):
        with open(out, "w", encoding="utf-8") as f:
            f.write("".join(json.dumps(line) + "\n" for line in ls))


def selftest():
    import tempfile
    ok = True
    with tempfile.TemporaryDirectory() as d:
        checks = []
        for delay in (0.15, 0.2):
            p = os.path.join(d, f"custom__d{int(delay * 1000)}.jsonl")
            synthetic(p, delay)
            m = analyze(Recording(p))
            checks += [(f"L = {delay * 1000:.0f} ms", abs(m["L"] - delay * 1000) <= 2, m["L"]),
                       ("E P95 under 1 cm", m["e_p95"] < 1, m["e_p95"]),
                       ("no extrapolation", m["extrap_pct"] == 0, m["extrap_pct"]),
                       ("Δv P99 under 0.05 m/s", m["dv_p99"] < 0.05, m["dv_p99"])]
        p = os.path.join(d, "custom__extrap.jsonl")
        synthetic(p, 0.15, extrap_from=2.0)
        m = analyze(Recording(p))
        checks.append(("extrapolating from 2 s: a share of the moving frames", 30 < m["extrap_pct"] < 100, m["extrap_pct"]))

        p = os.path.join(d, "custom__events.jsonl")
        synthetic_events(p)
        _, m, ev = measure(p, with_events=True)
        st, tu, ju = ev["stops"], ev["turns"], ev["jumps"]
        checks += [("receiver delay P50 = 200 ms", abs(m["d_p50"] - 200) < 0.5, m["d_p50"]),
                   ("one stop, one turn, one jump", (len(st), len(tu), len(ju)) == (1, 1, 1),
                    len(st) * 100 + len(tu) * 10 + len(ju))]

        p = os.path.join(d, "custom__live.jsonl")
        synthetic(p, 0.15)
        _, one, _ = measure(p)
        a, b = os.path.join(d, "a.jsonl"), os.path.join(d, "b.jsonl")
        split_live(p, a, b)
        rec, two, _ = measure(live=(a, b))
        checks += [("live pair merged: L as one recording", abs(two["L"] - one["L"]) <= 2, two["L"] - one["L"]),
                   ("live pair merged: E P95 as one recording", abs(two["e_p95"] - one["e_p95"]) < 0.5,
                    two["e_p95"] - one["e_p95"]),
                   ("live pair merged: playhead offset 40 ms", abs(rec.live["fitMs"] - 40) <= 1, rec.live["fitMs"])]
        for what, passed, value in checks:
            print(f"{'ok  ' if passed else 'FAIL'} {what}: {value:.3f}")
            ok &= bool(passed)
    return ok


def jsonable(v):
    if isinstance(v, dict):
        return {k: jsonable(x) for k, x in v.items()}
    if isinstance(v, list):
        return [jsonable(x) for x in v]
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    return v


def main():
    sys.stdout.reconfigure(encoding="utf-8")  # Δ and → on a Windows console
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("matrix", nargs="?",
                    help="a matrix dir of <profile>__<scenario>.jsonl recordings, or one recording (.jsonl)")
    ap.add_argument("--before", help="a matrix dir, or one recording, to print as `before → after`")
    ap.add_argument("--live", nargs=2, metavar=("SOURCE", "OBSERVER"),
                    help="a live pair: the recording of the client that moves and of the client that watches it")
    ap.add_argument("--merged-out", metavar="FILE", help="with --live, also write the merged recording here")
    ap.add_argument("--cells", action="store_true", help="also one row per recording")
    ap.add_argument("--events", action="store_true", help="also the stops, turns and jumps, summed and one by one")
    ap.add_argument("--perception", action="store_true",
                    help="also the perception metrics M1-M13 with their bars, a column per edges mode")
    ap.add_argument("--json", help="write every recording's numbers and the rows as JSON to this file")
    ap.add_argument("--selftest", action="store_true", help="check the metrics on synthetic recordings")
    a = ap.parse_args()
    if a.selftest:
        return 0 if selftest() else 1
    if a.live and a.matrix:
        ap.error("give a matrix dir, a recording or --live, not two of them")
    for path in (a.matrix, a.before, *(a.live or ())):
        if path and not os.path.exists(path):
            ap.error(f"{path}: no such file or dir")
    if a.merged_out and not a.live:
        ap.error("--merged-out needs --live")
    if a.cells and (a.live or (a.matrix and os.path.isfile(a.matrix))):
        ap.error("--cells is for a matrix dir: one recording or --live is one row already")
    if a.live or (a.matrix and os.path.isfile(a.matrix)):
        if a.before and not os.path.isfile(a.before):
            ap.error("--before for one recording is one recording")
        rec, m, ev = measure(a.matrix, a.live, a.merged_out, a.events, a.perception)
        before = measure(a.before, with_events=a.events, with_perception=a.perception) if a.before else None
        print(recording_table(rec, m, before[:2] if before else None))
        if a.events:
            print()
            print(events_table({rec.name: ev["summary"]}, {rec.name: before[2]["summary"]} if before else None))
            print()
            print(event_lists({rec.name: ev}))
        if a.perception:
            print()
            print(perception_table(perception_columns(rec.perception, recording_level(rec),
                                                      *((before[0].perception, recording_level(before[0]))
                                                        if before else ()))))
        if a.json:
            payload = {"recording": rec.name, "numbers": m}
            if rec.live:
                payload["live"] = rec.live
            if a.events:
                payload["events"] = ev
            if a.perception:
                payload["perception"] = rec.perception
            if before:
                payload["before"] = {"recording": before[0].name, "numbers": before[1]}
                if before[0].live:
                    payload["before"]["live"] = before[0].live
                if a.events:
                    payload["before"]["events"] = before[2]
                if a.perception:
                    payload["before"]["perception"] = before[0].perception
            with open(a.json, "w", encoding="utf-8") as f:
                json.dump(jsonable(payload), f, indent=1)
        return 0
    if not a.matrix:
        ap.error("give a matrix dir, a recording or --live")
    if a.before and os.path.isfile(a.before):
        ap.error("--before for a matrix dir is a matrix dir")
    ev_after = {} if a.events else None
    ev_before = {} if a.events and a.before else None
    pe_after = {} if a.perception else None
    pe_before = {} if a.perception and a.before else None
    after = matrix(a.matrix, ev_after, pe_after)
    before = matrix(a.before, ev_before, pe_before) if a.before else None
    print(table(rows(after), rows(before) if before else None))
    if a.cells:
        print()
        print(cell_table(after))
    if a.events:
        print()
        print(events_table({k: v["summary"] for k, v in ev_after.items()},
                           {k: v["summary"] for k, v in ev_before.items()} if ev_before else None))
        print()
        print(event_lists(ev_after))
    pr_after = profile_perception(pe_after) if a.perception else None
    pr_before = profile_perception(pe_before) if pe_before is not None else None
    if a.perception:
        for profile in sorted(pr_after, key=order):
            print()
            print(f"Perception, {profile}")
            print()
            print(perception_table(perception_columns(pr_after[profile], level(profile),
                                                      None if pr_before is None else pr_before.get(profile, {}),
                                                      level(profile))))
    if a.json:
        payload = {
            "rows": rows(after),
            "cells": {f"{p}__{s}": v for p, by in after.items() for s, v in by.items()},
        }
        if a.events:
            payload["events"] = ev_after
            if ev_before is not None:
                payload.setdefault("before", {})["events"] = ev_before
        if a.perception:
            payload["perception"] = {"rows": pr_after, "cells": pe_after}
            if pe_before is not None:
                payload.setdefault("before", {})["perception"] = {"rows": pr_before, "cells": pe_before}
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(jsonable(payload), f, indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
