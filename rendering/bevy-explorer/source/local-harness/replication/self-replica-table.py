# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy"]
# ///
"""The self-replica table: what other players see of the player, from `/self_replica` recordings and from
live recordings of two clients.

  uv run self-replica-table.py <matrix dir> [--before <matrix dir>] [--cells] [--events] [--json <file>]
  uv run self-replica-table.py <recording.jsonl> [--before <recording.jsonl>] [--events] [--json <file>]
  uv run self-replica-table.py --live <source.jsonl> <observer.jsonl> [--merged-out <file>]
                               [--before <recording.jsonl>] [--events] [--json <file>]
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
the median `wz`, is taken). The merge keeps the source's `player` frames and the observer's `ghost`
frames of the source's wallet (a ghost frame without that wallet is dropped), moves the observer's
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
           carries the pose of the frame before (`tSent` decides). 95th percentile over the frames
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
  Turn     the player's facing (`yaw`) turning faster than 90°/s for >= 50 ms (runs of one sense less
           than 50 ms apart joined), extended both ways while faster than 10°/s.
             angle, deg      the facing's change from the turn's start to its end
             yaw overshoot   how far the ghost's facing goes past the final facing, deg, over the playheads
                             from the turn's end to 0.5 s after (or the next turn), less how far the
                             player's own facing goes on past it at the same playheads
             yaw lag, ms     the playhead at which the ghost's facing crosses the turn's middle facing, less
                             the time the player's does (both interpolated linearly): > 0 the ghost turns
                             later than the state it plays. The ghost frames read start 0.3 s before the
                             turn's start, or at the end of the turn before if later, so its facing before
                             the turn is seen
             E max, cm       the largest E (as E P95) over the playheads from the turn's start to 0.3 s past
                             its end
  Jump     a take-off of the player, a jump or an air jump, as the rig's `peak_cm` (metrics.rs
           TAKE_OFF): its climb from one frame to the next grows upward by more than 2 m/s over the
           climb before, and the next frame is off the ground (`grounded` false). The jump runs to the
           next take-off, or to 0.2 s after its landing (the first frame back on the ground) if sooner.
             airtime, s      from the take-off to the landing; none when the next take-off comes first
             height, m       the player's apex over its height at the take-off
             apex error, cm  the ghost's highest point over the playheads in the jump, less the player's
                             apex (< 0: lower). The rig's `peak_cm` is the largest size of this over a run;
                             its jump runs to the next take-off however long after the landing
             apex time, ms   that frame's playhead less the time of the player's apex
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
APEX_AFTER = 0.2         # a jump's ghost apex window ends this long after the landing, s
EVENT_METRICS = (("stops", "Stops", 0), ("over_cm", "Overrun max, cm", 1), ("over_ms", "Overrun max, ms", 0),
                 ("return_cm", "Return max, cm", 1), ("settle_ms", "Settle max, ms", 0), ("unsettled", "Unsettled", 0),
                 ("turns", "Turns", 0), ("yaw_over", "Yaw overshoot max, deg", 1),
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
        self.live = None  # a live recording's merge and playhead offset, set by measure()
        P = {"t": [], "pos": [], "yaw": [], "grounded": []}
        G = {"t": [], "pos": [], "tsrc": [], "tsent": [], "extrap": [], "yaw": [], "d": []}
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
    it, the fit of the segment with the most moving frames). `fit`, a dict, receives per segment
    `segments`: (start s, low ms, high ms, the uplink taken ms, whether it is the middle for want of
    moving frames)."""
    taken = []
    segs = [(0.0, *rec.pulse())]
    for n in rec.nets:
        segs.append((float(n["t"]), *rec.pulse(n.get("net"))))
    seg_of = np.searchsorted([s[0] for s in segs], gt, side="right") - 1
    u_hat = np.array([(segs[i][1] + segs[i][2] / 2) / 1000 for i in seg_of])
    votes = []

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
        ctx.update(src=src, obs=obs, tau=tau, use=use, src_masked=src_masked, fit=fit)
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
            settle = 0.0
        elif unsettled:
            settle = NAN
        else:
            settle = float(gt[idx[far[-1] + 1]] - gt[idx[reached[0]]]) * 1000
        out.append({"t": tau_s, "stand_s": tau_end - tau_s, "over_cm": max(0.0, float(along.max())) * 100,
                    "over_ms": float(dur[along > NEAR].sum()) * 1000,
                    "return_cm": max(0.0, float(along.max() - along[-1])) * 100,
                    "settle_ms": settle, "unsettled": unsettled})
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
        ic, oc = np.flatnonzero(cs >= 0), np.flatnonzero(co >= 0)
        lag = NAN
        if ic.size and ic[0] > 0 and oc.size and oc[0] > 0:
            i, j = ic[0], oc[0]
            tau_c = crossing(sg[i - 1], sg[i], cs[i - 1], cs[i])
            tau_o = crossing(tau[idx[j - 1]], tau[idx[j]], co[j - 1], co[j])
            lag = float(tau_o - tau_c) * 1000
        e = use & (tau >= ta) & (tau <= tb + TURN_E_AFTER)
        e_max = float(hnorm(go[e] - src.at(tau[e])).max()) * 100 if e.any() else NAN
        out.append({"t": ta, "dur_ms": (tb - ta) * 1000, "angle": ye - ys, "yaw_over": over, "lag_ms": lag,
                    "e_max_cm": e_max})
    return out


def take_offs(rec):
    """The player's take-offs, jumps and air jumps, as indices of its frames: its climb between two frames
    grows upward by more than TAKE_OFF m/s over the one before (metrics.rs TAKE_OFF), and the frame after
    is off the ground, so a step up a stair is none and walking off a ledge has no climb."""
    t, y = rec.p_t, rec.p_pos[:, 1]
    if t.size < 3:
        return np.array([], int)
    c = np.diff(y) / np.diff(t)
    k = np.flatnonzero((c[1:] > 0) & (c[1:] - c[:-1] > TAKE_OFF)) + 1
    return k[~rec.p_grounded[k + 1]]


def find_jumps(rec, ctx):
    tau, use, go = ctx["tau"], ctx["use"], rec.g_pos
    out = []
    ks = take_offs(rec)
    for n, a in enumerate(ks):
        nxt = int(ks[n + 1]) if n + 1 < ks.size else rec.p_t.size
        land = next((j for j in range(a + 2, nxt) if rec.p_grounded[j]), None)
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
        out.append({"t": t_to, "air_s": float(rec.p_t[land]) - t_to if land is not None else NAN,
                    "height_m": float(rec.p_pos[k, 1] - rec.p_pos[a, 1]),
                    "apex_cm": float(go[kg, 1] - rec.p_pos[k, 1]) * 100,
                    "apex_ms": float(tau[kg] - rec.p_t[k]) * 1000})
    return out


def event_summary(ev):
    st, tu, ju = ev["stops"], ev["turns"], ev["jumps"]

    def finite(rows, k):
        return [r[k] for r in rows if math.isfinite(r[k])]

    def most(rows, k):
        vals = finite(rows, k)
        return max(vals) if vals else NAN

    apex = max((r for r in ju if math.isfinite(r["apex_cm"])), key=lambda r: abs(r["apex_cm"]), default=None)
    return {"stops": len(st), "over_cm": most(st, "over_cm"), "over_ms": most(st, "over_ms"),
            "return_cm": most(st, "return_cm"), "settle_ms": most(st, "settle_ms"),
            "unsettled": sum(1 for r in st if r["unsettled"]),
            "turns": len(tu), "yaw_over": most(tu, "yaw_over"), "yaw_lag_p50": median(finite(tu, "lag_ms")),
            "turn_e_max": most(tu, "e_max_cm"),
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


def merge_live(src_path, obs_path, label="live"):
    """One `dcl-self-replica/2` recording from two live ones: `player` from the source's (the client that
    moves), `ghost` from the observer's (the source as the other client draws it), both on the clock of the
    source's t = 0. The observer's frames are kept while their playhead, at any offset the fit may take
    (0..LIVE_FIT_MS), falls within the source's recording. Returns its lines."""
    def load(path):
        r = {"header": {}, "footer": None, "frames": [], "teleports": []}
        for d in read_lines(path):
            typ = d.get("type")
            if typ == "header":
                r["header"] = d
            elif typ == "footer":
                r["footer"] = d
            elif typ == "teleport":
                r["teleports"].append(d)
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
        raise SystemExit(f"{obs_path}: no frame draws the source playing within the source's recording")
    frames.sort(key=lambda f: f["t"])
    header = {"type": "header", "format": "dcl-self-replica/2",
              "clock": "real seconds since the source's recording started", "offsetEast": 0,
              "delayMode": mode or o["header"].get("delayMode"),
              "net": {"profile": label, "pulse": {"oneWayMs": 0, "jitterMs": LIVE_FIT_MS}, "live": True},
              "live": {"source": s["header"].get("wallet"), "observer": o["header"].get("wallet"),
                       "shiftS": round(shift, 6), "wzSource": zs, "wzObserver": zo, "otherPeerFrames": others,
                       "outsideFrames": outside}}
    footer = {"type": "footer", "frames": len(frames),
              "dropped": (_obj(s["footer"]).get("dropped") or 0) + (_obj(o["footer"]).get("dropped") or 0)}
    return [header, *s["teleports"], *({"type": "frame", "i": i, **f} for i, f in enumerate(frames)), footer]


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


def measure(path=None, live=None, merged_out=None, with_events=False):
    """One recording, or the merge of a live pair: (recording, its numbers and the receiver's delay, events).
    A live recording's `rec.live` holds its merge and its playhead offset (live_fit)."""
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
    return rec, m, recording_events(rec, ctx) if with_events else None

# ----------------------------------------------------------------------------------------- the table

def matrix(directory, events=None):
    """{profile: {scenario: metrics}} of a matrix dir's recordings; `events`, a dict, receives each
    recording's events by `<profile>__<scenario>`."""
    out = {}
    for name in sorted(os.listdir(directory)):
        c = CELL.match(name)
        if not c:
            continue
        path = os.path.join(directory, name)
        if os.path.getsize(path) == 0:
            continue
        if events is None:
            m = analyze(Recording(path))
        else:
            rec, ctx = Recording(path), {}
            m = analyze(rec, ctx)
            events[f"{c['profile']}__{c['scenario']}"] = recording_events(rec, ctx)
        out.setdefault(c["profile"], {})[c["scenario"]] = m
    if not out:
        raise SystemExit(f"{directory}: no <profile>__<scenario>.jsonl recordings")
    return out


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

    out = block("Stops", ["t, s", "Stand, s", "Overrun, cm", "Overrun, ms", "Return, cm", "Settle, ms"], "stops",
                [num("t", 2), num("stand_s", 2), num("over_cm", 1), num("over_ms", 0), num("return_cm", 1), settle])
    out += [""] + block("Turns", ["t, s", "Angle, deg", "Duration, ms", "Yaw overshoot, deg", "Yaw lag, ms",
                                  "E max, cm"], "turns",
                        [num("t", 2), num("angle", 0), num("dur_ms", 0), num("yaw_over", 1), num("lag_ms", 0),
                         num("e_max_cm", 1)])
    out += [""] + block("Jumps", ["t, s", "Airtime, s", "Height, m", "Apex error, cm", "Apex time error, ms"],
                        "jumps", [num("t", 2), num("air_s", 2), num("height_m", 2), num("apex_cm", 1),
                                  num("apex_ms", 0)])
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
                 "player": {"pos": [x, y, z], "yaw": yaw, "grounded": y <= 0.0}}
        tau = t - delay
        if tau >= 0:
            gx, gz, gy, _ = player(tau)
            gyaw = player(tau - yaw_lag)[3]
            if t_stop <= tau <= t_stop + 0.4:
                over = 0.1 * math.sin(math.pi * (tau - t_stop) / 0.4)
                gx, gz = gx + over * ux, gz + over * uz
            if t_turn + yaw_lag <= tau <= t_turn + yaw_lag + 0.3:
                gyaw += math.copysign(5.0, turn) * math.sin(math.pi * (tau - t_turn - yaw_lag) / 0.3)
            frame["ghost"] = {"pos": [gx, 0.9 * gy, gz], "yaw": gyaw, "grounded": gy <= 0.0,
                              "play": {"d": delay, "tSrc": tau + ow / 1000, "tSent": tau, "extrapolating": False}}
        lines.append(frame)
    lines.append({"type": "footer", "frames": int(6.5 * fps), "dropped": 0})
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(json.dumps(line) for line in lines) + "\n")


def split_live(path, src_out, obs_out, late=3.217, wall=1.8e9):
    """Two live recordings from a self-replica one, as two clients write them: the source's `player` on its
    clock, the observer's `ghost` on a clock that starts `late` s later, each with its wall clock at t = 0."""
    lines = list(read_lines(path))
    head = {"type": "header", "format": "dcl-self-replica/2", "live": True}
    src = [dict(head, wallet="0x000000000000000000000000000000000000000a")]
    obs = [dict(head, wallet="0x000000000000000000000000000000000000000b",
                peer="0x000000000000000000000000000000000000000a")]
    for d in lines:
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
    ap.add_argument("--json", help="write every recording's numbers and the rows as JSON to this file")
    ap.add_argument("--selftest", action="store_true", help="check the metrics on synthetic recordings")
    a = ap.parse_args()
    if a.selftest:
        return 0 if selftest() else 1
    if a.live and a.matrix:
        ap.error("give a matrix dir, a recording or --live, not two of them")
    if a.merged_out and not a.live:
        ap.error("--merged-out needs --live")
    if a.cells and (a.live or (a.matrix and os.path.isfile(a.matrix))):
        ap.error("--cells is for a matrix dir: one recording or --live is one row already")
    if a.live or (a.matrix and os.path.isfile(a.matrix)):
        if a.before and not os.path.isfile(a.before):
            ap.error("--before for one recording is one recording")
        rec, m, ev = measure(a.matrix, a.live, a.merged_out, a.events)
        before = measure(a.before, with_events=a.events) if a.before else None
        print(recording_table(rec, m, before[:2] if before else None))
        if a.events:
            print()
            print(events_table({rec.name: ev["summary"]}, {rec.name: before[2]["summary"]} if before else None))
            print()
            print(event_lists({rec.name: ev}))
        if a.json:
            payload = {"recording": rec.name, "numbers": m}
            if rec.live:
                payload["live"] = rec.live
            if a.events:
                payload["events"] = ev
            if before:
                payload["before"] = {"recording": before[0].name, "numbers": before[1]}
                if before[0].live:
                    payload["before"]["live"] = before[0].live
                if a.events:
                    payload["before"]["events"] = before[2]
            with open(a.json, "w", encoding="utf-8") as f:
                json.dump(jsonable(payload), f, indent=1)
        return 0
    if not a.matrix:
        ap.error("give a matrix dir, a recording or --live")
    if a.before and os.path.isfile(a.before):
        ap.error("--before for a matrix dir is a matrix dir")
    ev_after = {} if a.events else None
    ev_before = {} if a.events and a.before else None
    after = matrix(a.matrix, ev_after)
    before = matrix(a.before, ev_before) if a.before else None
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
    if a.json:
        payload = {
            "rows": rows(after),
            "cells": {f"{p}__{s}": v for p, by in after.items() for s, v in by.items()},
        }
        if a.events:
            payload["events"] = ev_after
            if ev_before is not None:
                payload["before"] = {"events": ev_before}
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(jsonable(payload), f, indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
