#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Camera parity between the unity-explorer and Bevy traces of the camera scenarios.

  uv run camera_parity.py --unity <run> --bevy <run> [--bars ../bars.json] [--unity-noise <run>]
                          [--misses misses.json] [--write-misses misses.json] [--out report.md]
                          [--exclude <level>/<client>/<file glob>]... [--extrapolate 30,144
                          [--extrapolate-from 60]] [--json] [--strict]
  uv run camera_parity.py --check-model <run> [--bars ../bars.json] [--exclude ...] [--strict]
                                                      the Bevy camera model against a run's Bevy traces
  uv run camera_parity.py --metrics <trace.jsonl>     one trace's metrics, as JSON
  uv run camera_parity.py --selftest                  synthetic traces from both camera models

A run directory holds `<level>/<client>/<scenario>__fps<N>__r<k>.jsonl`, level `first`, `third` or
`drone` (the drivers in `../bevy` and `../unity` write that layout). The format is
`../trace-format.md`.

Per trace it measures, from `extra.cam` and `in.look` (pointer motion, y up positive). Angles are
the rendered view's, `extra.cam.yaw` and `extra.cam.pitch`, so an orbit's pitch compares in
degrees of view on both sides; only the braking on the axis reads the axis:
- each look segment (a run of frames with pointer motion on one axis; `yaw1`, `yaw2`, `pitch1`...):
  `gain` (degrees per pointer unit at the steady speed), `dir` (+1 when the angle moves with the
  motion's sign), `t99_in` (from the motion's start until the speed reaches 99 % of its steady
  value), `t99_out` (from its end until the speed falls to 1 %), `coast` (degrees turned after it
  ends). A pitch segment that runs into the end of the range instead has `limit` (the pitch it
  stops at), `brake_zone` (degrees from the limit where the speed starts dropping), `brake_s` (the
  time from there to the limit) and `brake_ratio` (the mean speed over that stretch as a share of
  the steady speed). On an orbit these follow the ring geometry more than the camera's braking;
- the braking into each end of the pitch range on the axis itself (unity-explorer's
  `extra.cam.axis.y.value`, Bevy's `extra.cam.aim.pitch`, as a 0..1 position): `axis_up.*` and
  `axis_down.*`, `steady` (range per second mid-range), `brake_s` (from entering the last tenth to
  0.1 % from the end; null when it never gets there) and `brake_ratio` (the mean speed over that
  tenth as a share of `steady`; 1 is no braking). The report tables them per frame rate;
- the field of view: `fov_base` (the narrowest view of the run: the level's view at rest), `fov_max`, `fov_gain` (max - base), `fov_rise_start`
  (from the first frame with the run key held and a movement key until 10 % of the rise),
  `fov_rise_rate` and `fov_fall_rate` (degrees per second between 10 % and 90 % of the first rise
  and of the first fall after it).

Per level, scenario and metric it takes the median over repeats at each frame rate and the
difference Bevy - Unity at each. With `--bars` each is judged and the frame rate with the worst
margin to its bar is kept; without, the one with the largest difference. A bar is the largest
|difference| allowed: max(abs, rel x |Unity|) from the bars file, widened to `noise_factor` x the
Unity noise when that is larger. The noise of a metric is the spread (max - min) of its values
over the Unity traces of one level, scenario and frame rate: the repeats of `--unity` and of
`--unity-noise`, a second Unity run. The report lists every widened bar. A row whose difference
passes its bar is a miss. `--misses` lists the misses known so far, each with its recorded |difference|; the run
fails on a miss not listed (NEW), a listed one met (FIXED), or a listed one that moved past its
recorded value either way (WORSE, IMPROVED), by more than the bars' `miss_band`. A value over its
bar is a miss, however close; at or under it, it passes. `--write-misses` writes the list this run would hold.
A trace that fails a setup check (no camera keys, wrong level, input mismatches, a frame rate
under 75 % of its target, look motion not consumed, pointer motion the scenario did not feed)
fails the run too; `--exclude` leaves a trace out.

The header's `cam_sensitivity` of every trace gives the factor its pointer sensitivity puts on each
level's yaw and pitch gain against the default (Bevy: sensitivity / 5; unity-explorer: each axis's
max speed over the level's default). When unity-explorer's sliders are not 1.0 or the two clients'
factors differ, the report opens with a warning and lists every gain raw and normalised.

`--extrapolate` replaces Bevy at the given frame rates with the Bevy camera model (see "the Bevy
model on recorded runs" below), run from each Bevy trace at `--extrapolate-from`; `--check-model`
is its validation.
"""

from __future__ import annotations

import argparse
import bisect
import fnmatch
import json
import math
import random
import re
import statistics
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCENARIOS = HERE.parent / "scenarios"
LEVELS = ("first", "third", "drone")
CLIENTS = ("unity", "bevy")
NAME = re.compile(r"^(?P<id>.+)__fps(?P<fps>\d+)__r(?P<rep>\d+)\.jsonl$")
NAN = float("nan")


# ------------------------------------------------------------------------------------------ input


@dataclass
class Trace:
    path: str
    header: dict
    frames: list
    footer: dict

    @property
    def scenario(self) -> str:
        return str(self.header.get("scenario", ""))

    def run_info(self, key: str):
        """A header key: both recorders write the run's details under the header's `extra`."""
        return extra_or_top(self.header, key)

    def footer_count(self, key: str) -> int:
        return extra_or_top(self.footer, key) or 0


def extra_or_top(row: dict, key: str):
    extra = row.get("extra") or {}
    return extra[key] if key in extra else row.get(key)


def load_trace(path: Path) -> Trace:
    header, frames, footer = {}, [], {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            kind = row.get("type")
            if kind == "header":
                header = row
            elif kind == "frame":
                frames.append(row)
            elif kind == "footer":
                footer = row
    return Trace(str(path), header, frames, footer)


def find_traces(run: Path, client: str) -> dict:
    """{(level, scenario, fps): [path, ...]} of one client's traces in a run directory."""
    out: dict = {}
    for level in LEVELS:
        folder = run / level / client
        if not folder.is_dir():
            continue
        for p in sorted(folder.glob("*.jsonl")):
            m = NAME.match(p.name)
            if m:
                out.setdefault((level, m["id"], int(m["fps"])), []).append(p)
    return out


# ---------------------------------------------------------------------------------------- metrics


def cam(frame) -> dict:
    return (frame.get("extra") or {}).get("cam") or {}


def unwrap(angles):
    out, prev, offset = [], None, 0.0
    for a in angles:
        if a is None:
            out.append(None)
            continue
        if prev is not None:
            d = a - prev
            if d > 180:
                offset -= 360
            elif d < -180:
                offset += 360
        prev = a
        out.append(a + offset)
    return out


def times(frames):
    return [float(f["t"]) for f in frames]


def speeds(t, a):
    """Per-frame speed (units per second), assigned to the frame that ends the step."""
    v = [0.0] * len(a)
    for i in range(1, len(a)):
        step = t[i] - t[i - 1]
        if a[i] is None or a[i - 1] is None or step <= 0:
            v[i] = 0.0
        else:
            v[i] = (a[i] - a[i - 1]) / step
    return v


def look_of(frames, axis):
    out = []
    for f in frames:
        look = (f.get("in") or {}).get("look")
        out.append(float(look[axis]) if isinstance(look, (list, tuple)) and len(look) > axis and look[axis] is not None else 0.0)
    return out


def segments(look):
    """Runs of frames with motion of one sign on an axis: [(start, end)] inclusive."""
    out, i = [], 0
    while i < len(look):
        if look[i] == 0:
            i += 1
            continue
        sign = look[i] > 0
        j = i
        while j + 1 < len(look) and look[j + 1] != 0 and (look[j + 1] > 0) == sign:
            j += 1
        out.append((i, j))
        i = j + 1
    return out


def cross_up(t, v, lo, hi, thr):
    """Interpolated time the series first reaches `thr` going up, within frames lo..hi."""
    for i in range(max(lo, 1), hi + 1):
        if v[i] >= thr:
            if v[i - 1] >= thr or v[i] == v[i - 1]:
                return t[i]
            return t[i - 1] + (thr - v[i - 1]) / (v[i] - v[i - 1]) * (t[i] - t[i - 1])
    return None


def cross_down(t, v, lo, hi, thr):
    for i in range(max(lo, 1), hi + 1):
        if v[i] <= thr:
            if v[i - 1] <= thr or v[i] == v[i - 1]:
                return t[i]
            return t[i - 1] + (v[i - 1] - thr) / (v[i - 1] - v[i]) * (t[i] - t[i - 1])
    return None


def r4(x):
    return None if x is None or (isinstance(x, float) and math.isnan(x)) else round(float(x), 4)


def segment_metrics(t, a, look, start, end, next_start):
    """The metrics of one look segment, frames start..end, the axis free until next_start."""
    v = speeds(t, a)
    n = end - start + 1
    interior = [look[i] / (t[i] - t[i - 1]) for i in range(start + 1, end) if i > 0 and t[i] > t[i - 1]]
    if interior:
        rate = statistics.median(interior)
    else:
        span = t[end] - (t[start - 1] if start > 0 else t[0] - float(t[1] - t[0] if len(t) > 1 else 0))
        rate = sum(look[start : end + 1]) / span if span > 0 else 0.0
    if rate == 0 or n < 3:
        return None
    s = 1.0 if rate > 0 else -1.0
    sv = [s * x for x in v]
    # the motion's start and end, inside the first and last frames it covers
    t_on = t[start] - look[start] / rate
    t_off = t[end - 1] + look[end] / rate if end > 0 else t[end]
    dur = t_off - t_on
    out = {}
    # steady speed early in the segment (before any end of range) and over its last 40 %
    early = [v[i] for i in range(start + 1, end + 1) if t_on + 0.3 <= t[i] <= t_on + 0.3 + max(0.15, min(0.4, 0.4 * (dur - 0.3)))]
    late = [sv[i] for i in range(start + 1, end + 1) if t[i] >= t_on + 0.6 * dur]
    pre = statistics.median(early) if early else (s * statistics.median(late) if late else 0.0)
    tail = [i for i in range(start, end + 1) if t[i] >= t_on + 0.8 * dur]
    moved_tail = abs(a[tail[-1]] - a[tail[0]]) if len(tail) > 1 else 0.0
    expect_tail = abs(pre) * (t[tail[-1]] - t[tail[0]]) if len(tail) > 1 else 0.0
    stuck = expect_tail > 0 and moved_tail < 0.02 * expect_tail
    # a motion that slows by half while the pointer keeps moving has run into the end of its range
    slowed = bool(early) and bool(late) and abs(statistics.fmean(late)) < 0.5 * abs(pre)
    if stuck or slowed:
        # the motion's own sign, and the speed along it
        sg = 1.0 if pre > 0 else -1.0
        along = [sg * x for x in v]
        steady = abs(pre)
        out["gain"] = steady / abs(rate)
        out["dir"] = sg * s
        limit = a[end]
        out["limit"] = limit
        after = max((i for i in range(start, end + 1) if t[i] <= t_on + 0.7), default=start)

        def mean3(i):
            window = along[max(i - 1, 0) : i + 2]
            return sum(window) / len(window)

        brake = next((i for i in range(after + 1, end + 1) if mean3(i) < 0.95 * steady), None)
        if brake is not None and brake > 0:
            reach = next((i for i in range(brake, end + 1) if abs(a[i] - limit) <= 0.05), end)
            zone = sg * (limit - a[brake - 1])
            secs = t[reach] - t[brake - 1]
            out["brake_zone"] = zone
            out["brake_s"] = secs
            out["brake_ratio"] = (zone / secs) / steady if secs > 0 and steady else None
        return out
    steady = statistics.fmean(late) if late else pre
    if steady == 0:
        return {"gain": 0.0, "dir": 0.0}
    out["gain"] = abs(steady) / abs(rate)
    out["dir"] = 1.0 if steady > 0 else -1.0
    sign = 1.0 if steady > 0 else -1.0
    along = [sign * x for x in sv]
    mag = abs(steady)
    t_in = cross_up(t, along, start, end, 0.99 * mag)
    out["t99_in"] = None if t_in is None else t_in - t_on
    stop = (next_start - 1) if next_start is not None else len(t) - 1
    t_out = cross_down(t, along, end + 1, stop, 0.01 * mag)
    out["t99_out"] = None if t_out is None else t_out - t_off
    out["coast"] = sign * s * (a[stop] - a[end]) if stop > end else 0.0
    return out


def look_metrics(frames):
    t = times(frames)
    # the rendered view's angles: an orbit's axis value (unity-explorer's `axis`) or aim (Bevy's
    # `aim`) is not the pitch the player sees
    yaw = unwrap([cam(f).get("yaw", f.get("yaw_camera")) for f in frames])
    pitch = [cam(f).get("pitch") for f in frames]
    out = {}
    for axis, name, a in ((0, "yaw", yaw), (1, "pitch", pitch)):
        if any(x is None for x in a):
            continue
        look = look_of(frames, axis)
        segs = segments(look)
        for k, (start, end) in enumerate(segs):
            nxt = segs[k + 1][0] if k + 1 < len(segs) else None
            m = segment_metrics(t, a, look, start, end, nxt)
            for key, value in (m or {}).items():
                out[f"{name}{k + 1}.{key}"] = value
    return out


def running(frame):
    keys = frame.get("in") or {}
    return bool(keys.get("sprint")) and bool(keys.get("fwd") or keys.get("right"))


def fov_metrics(frames):
    fov = [cam(f).get("fov") for f in frames]
    if not fov or any(x is None for x in fov):
        return {}
    t = times(frames)
    base = min(fov)
    peak = max(range(len(fov)), key=lambda i: fov[i])
    gain = fov[peak] - base
    out = {"fov_base": base, "fov_max": fov[peak], "fov_gain": gain}
    if gain < 0.5:
        return out
    t10 = cross_up(t, fov, 1, peak, base + 0.1 * gain)
    t90 = cross_up(t, fov, 1, peak, base + 0.9 * gain)
    run0 = next((t[i] for i, f in enumerate(frames) if running(f)), None)
    out["fov_rise_start"] = t10 - run0 if t10 is not None and run0 is not None else None
    out["fov_rise_rate"] = 0.8 * gain / (t90 - t10) if t10 is not None and t90 is not None and t90 > t10 else None
    f90 = cross_down(t, fov, peak + 1, len(t) - 1, base + 0.9 * gain)
    f10 = cross_down(t, fov, peak + 1, len(t) - 1, base + 0.1 * gain)
    out["fov_fall_rate"] = 0.8 * gain / (f10 - f90) if f90 is not None and f10 is not None and f10 > f90 else None
    return out


def axis_position(frame, client, level):
    """Where the pitch axis is in its range: 0 at the bottom, 1 at the top. unity-explorer's
    `extra.cam.axis.y.value` (an orbit's 1 .. 0, first person's pitch with down positive), Bevy's
    `extra.cam.aim.pitch` (-90 .. 90 for an orbit, -89 .. 89 in first person)."""
    c = cam(frame)
    first = level == "first"
    if client == "unity":
        v = ((c.get("axis") or {}).get("y") or {}).get("value")
        if v is None:
            return None
        return (FIRST_PITCH_LIMIT - v) / (2 * FIRST_PITCH_LIMIT) if first else 1.0 - v
    v = (c.get("aim") or {}).get("pitch")
    if v is None:
        return None
    return (v + FIRST_PITCH_LIMIT) / (2 * FIRST_PITCH_LIMIT) if first else 0.5 + v / 180.0


def axis_brake_metrics(tr: Trace, level: str) -> dict:
    """Braking into each end of the pitch range, on the axis, not the rendered view (an orbit's
    view pitch is its ring geometry's, not linear in the axis). Per direction (`axis_up`,
    `axis_down`) whose pointer motion enters the last tenth of the range: `steady`, the median axis
    speed (range per second) mid-range (0.3 .. 0.7); `brake_s`, the time from entering the last
    tenth to 0.1 % from the end (None when it never gets there); `brake_ratio`, the mean speed over
    that stretch as a share of `steady` (1: no braking)."""
    fr = tr.frames
    client = "unity" if tr.header.get("client") == "unity" else "bevy"
    u = [axis_position(f, client, level) for f in fr]
    if len(fr) < 3 or any(x is None for x in u):
        return {}
    t = times(fr)
    dy = look_of(fr, 1)
    out = {}
    for name, sign, end in (("axis_up", 1, 1.0), ("axis_down", -1, 0.0)):
        idx = [i for i in range(1, len(t)) if dy[i] * sign > 0 and t[i] > t[i - 1]]
        mid = [sign * (u[i] - u[i - 1]) / (t[i] - t[i - 1]) for i in idx if 0.3 < u[i] < 0.7]
        if not mid:
            continue

        def dist(i, end=end):
            return abs(end - u[i])

        enter = next((i for i in idx if dist(i) < 0.1 <= dist(i - 1)), None)
        if enter is None:
            continue
        steady = statistics.median(mid)
        reach = next((i for i in idx if i >= enter and dist(i) < 0.001), None)
        # the entry time, interpolated to exactly a tenth from the end
        a, b = dist(enter - 1), dist(enter)
        t_in = t[enter - 1] + (a - 0.1) / (a - b) * (t[enter] - t[enter - 1])
        secs = None if reach is None else t[reach] - t_in
        out[f"{name}.steady"] = steady
        out[f"{name}.brake_s"] = secs
        out[f"{name}.brake_ratio"] = (0.099 / secs) / steady if secs and steady else None
    return out


def trace_level(tr: Trace):
    return next((cam(f).get("level") for f in tr.frames if cam(f).get("level")), None)


def trace_metrics(tr: Trace, level: str | None = None) -> dict:
    out = {}
    if tr.scenario.startswith("look-"):
        out.update(look_metrics(tr.frames))
        level = level or trace_level(tr)
        if level in LEVELS:
            out.update(axis_brake_metrics(tr, level))
    if tr.scenario.startswith("fov-") or any(running(f) for f in tr.frames):
        out.update(fov_metrics(tr.frames))
    return {k: r4(v) for k, v in out.items()}


def setup_checks(tr: Trace, level: str | None):
    """[(check, pass, detail)] for one trace."""
    fr = tr.frames
    checks = []
    with_cam = sum(1 for f in fr if cam(f))
    checks.append(("camera keys", bool(fr) and with_cam == len(fr), f"{with_cam}/{len(fr)} frames have extra.cam"))
    if level:
        wrong = sorted({cam(f).get("level") for f in fr if cam(f).get("level") not in (None, level)})
        checks.append(("level", not wrong, f"expected {level}" + (f", found {wrong}" if wrong else "")))
    mism = tr.footer_count("input_mismatch_frames")
    checks.append(("input mismatch", mism == 0, f"{mism} frames"))
    target = tr.header.get("fps_target") or 0
    if len(fr) > 1 and target:
        measured = (len(fr) - 1) / (fr[-1]["t"] - fr[0]["t"]) if fr[-1]["t"] > fr[0]["t"] else 0.0
        checks.append(("frame rate", measured >= 0.75 * target, f"{measured:.1f} fps, target {target}"))
    if tr.scenario.startswith("look-"):
        moved = any(any(x for x in look_of(fr, axis)) for axis in (0, 1))
        checks.append(("look consumed", moved, "in.look carries motion" if moved else "no frame has in.look motion"))
        scenario = load_scenarios().get(tr.scenario)
        if moved and scenario and fr:
            # pointer motion the scenario did not feed (a hand on the mouse) distorts every metric
            end = fr[-1]["t"]
            for axis, key in ((0, "dx_per_s"), (1, "dy_per_s")):
                want = sum(abs(seg[key]) * max(0.0, min(end, seg["t1"]) - max(0.0, seg["t0"])) for seg in scenario[1].get("look", []))
                got = sum(abs(x) for x in look_of(fr, axis))
                if abs(got - want) > 0.01 * want + 1.0:
                    checks.append(("look matches scenario", False, f"{'xy'[axis]}: {got:.1f} pointer units fed, the scenario's {want:.1f}"))
                    break
            else:
                checks.append(("look matches scenario", True, "in.look totals the scenario's motion"))
    return checks


# -------------------------------------------------------------------------------------- comparison


@dataclass
class Row:
    level: str
    scenario: str
    metric: str
    unity: float | None
    bevy: float | None
    delta: float | None
    value: float  # |delta|, NaN when one side has no value
    fps: int
    repeats: tuple
    noise: float | None = None  # spread of the Unity values; None under two Unity traces
    table_bar: float | None = None  # the bars file's bar
    bar: float | None = None  # the bar judged against: table_bar, or noise_factor x noise if larger
    verdict: str = ""

    @property
    def key(self) -> str:
        return f"{self.level}/{self.scenario}/{self.metric}"

    @property
    def widened(self) -> bool:
        return self.bar is not None and self.table_bar is not None and self.bar > self.table_bar


def median_or_none(values):
    values = [v for v in values if v is not None]
    return statistics.median(values) if values else None


def spread(values):
    values = [v for v in values if v is not None]
    return max(values) - min(values) if len(values) >= 2 else None


def compare(unity: dict, bevy: dict, unity_noise: dict | None = None):
    """unity, bevy, unity_noise: {(level, scenario, fps): [metrics per repeat]} -> [Row], one per
    level, scenario, metric and frame rate. The noise is the spread of the Unity values over the
    traces of `unity` and `unity_noise` together."""
    rows = []
    for key in sorted(set(unity) & set(bevy)):
        level, scenario, fps = key
        names = sorted({m for run in unity[key] + bevy[key] for m in run})
        extra = (unity_noise or {}).get(key, [])
        for name in names:
            u = median_or_none([run.get(name) for run in unity[key]])
            b = median_or_none([run.get(name) for run in bevy[key]])
            if u is None and b is None:
                continue
            delta = None if u is None or b is None else b - u
            value = NAN if delta is None else abs(delta)
            noise = spread([run.get(name) for run in unity[key] + extra])
            rows.append(Row(level, scenario, name, u, b, delta, value, fps, (len(unity[key]) + len(extra), len(bevy[key])), noise))
    return rows


def worst_per_metric(rows):
    """Per level, scenario and metric, the frame rate whose difference is largest against its bar,
    or largest outright without one."""
    best: dict = {}
    for row in rows:
        old = best.get(row.key)
        if old is None or worse_value(severity(row), severity(old)):
            best[row.key] = row
    return [best[k] for k in sorted(best)]


def severity(row: Row) -> float:
    if math.isnan(row.value):
        return NAN
    if row.bar is None:
        return row.value
    return row.value / row.bar if row.bar > 0 else (math.inf if row.value > 0 else 0.0)


def worse_value(a, b):
    if math.isnan(a):
        return not math.isnan(b)
    return not math.isnan(b) and a > b


# ---------------------------------------------------------------------------------------- verdicts


def table_bar(metric: str, unity: float | None, bars: dict):
    """The bars file's bar for a metric, by its name after the last dot: max(abs, rel x |Unity|)."""
    spec = bars.get("metrics", {}).get(metric.rsplit(".", 1)[-1])
    if spec is None or ("abs" not in spec and "rel" not in spec):
        return None
    return max(spec.get("abs", 0.0), spec.get("rel", 0.0) * abs(unity or 0.0))


def set_bar(row: Row, bars: dict):
    """The row's bar: the table's, or `noise_factor` x the Unity noise when that is larger."""
    row.table_bar = table_bar(row.metric, row.unity, bars)
    row.bar = row.table_bar
    if row.bar is not None and row.noise is not None:
        row.bar = max(row.bar, bars.get("noise_factor", 2.0) * row.noise)


def judge(row: Row, bars: dict, listed: dict):
    """The row's verdict against its bar and the listed misses, as in a cell of the replication
    test rig: NEW, FIXED, WORSE and IMPROVED fail; `miss (listed)` and `ok` pass. A value over its
    bar is a miss; `miss_band` only keeps a listed miss from flipping on noise around its recorded
    value."""
    miss_band = bars.get("miss_band", 0.15)
    limit = row.bar
    if limit is None:
        row.verdict = "no bar"
        return
    v = row.value
    over = math.isnan(v) or v > limit
    has = row.key in listed
    recorded = listed.get(row.key)
    recorded = NAN if recorded is None else float(recorded)
    if over and not has:
        row.verdict = "NEW"
    elif has and not over:
        row.verdict = "FIXED"
    elif has and ((math.isnan(v) and not math.isnan(recorded)) or (not math.isnan(v) and not math.isnan(recorded) and v > recorded * (1 + miss_band))):
        row.verdict = "WORSE"
    elif has and not math.isnan(v) and (math.isnan(recorded) or v < recorded * (1 - miss_band)):
        row.verdict = "IMPROVED"
    elif has:
        row.verdict = "miss (listed)"
    else:
        row.verdict = "ok"


FAILING = ("NEW", "FIXED", "WORSE", "IMPROVED")


def missed(row: Row) -> bool:
    return row.bar is not None and (math.isnan(row.value) or row.value > row.bar)


# ----------------------------------------------------------------------------------------- report


def fmt(x, d=4):
    if x is None:
        return "-"
    if isinstance(x, float) and math.isnan(x):
        return "NaN"
    return f"{x:.{d}g}" if abs(x) >= 1e-3 or x == 0 else f"{x:.2e}"


RUN_INFO = ("cam_sensitivity", "cam_smoothing", "dt_mode", "client_version")


def sensitivity_text(value) -> str:
    """`cam_sensitivity` as each recorder writes it: Bevy one number (the camera's sensitivity),
    unity-explorer the debug panel's slider, the settings' horizontal and vertical sliders and the
    max speed each level's axes got from them."""
    if value is None:
        return "not recorded"
    if isinstance(value, (int, float)):
        return fmt(float(value))
    if isinstance(value, dict):
        speeds = value.get("max_speed") or {}
        parts = [f"slider {fmt(value.get('slider'))}", f"horizontal {fmt(value.get('horizontal'))}", f"vertical {fmt(value.get('vertical'))}"]
        parts += [f"{level} max speed {speeds[level]}" for level in LEVELS if level in speeds]
        return "{" + ", ".join(parts) + "}"
    return json.dumps(value)


def gain_factors(tr: Trace, level: str):
    """(yaw, pitch): the factor the pointer sensitivity in effect puts on a level's turn gains
    against the default setting, from the header's `cam_sensitivity`; None when not recorded.
    Bevy: its sensitivity over the default 5. unity-explorer: each axis's max speed over the
    level's default (it carries the settings' sliders), or the sliders themselves."""
    s = tr.run_info("cam_sensitivity")
    if isinstance(s, bool):
        return None
    if isinstance(s, (int, float)):
        f = float(s) / BEVY_DEFAULT_SENSITIVITY
        return (f, f)
    if isinstance(s, dict):
        base = (LEVEL_AXES[level][0][0], LEVEL_AXES[level][1][0])
        ms = (s.get("max_speed") or {}).get(level)
        if isinstance(ms, list) and len(ms) == 2 and all(isinstance(x, (int, float)) for x in ms):
            return (ms[0] / base[0], ms[1] / base[1])
        return (float(s.get("horizontal") or 1.0), float(s.get("vertical") or 1.0))
    return None


def normalised_gains(metrics: dict, factors) -> dict:
    """The gain metrics with the sensitivity divided out: yaw by the yaw factor, pitch by the
    pitch factor."""
    return {k: v / factors[0 if k.startswith("yaw") else 1] for k, v in metrics.items() if k.endswith(".gain") and v is not None}


def sensitivity_warnings(factors: dict, sliders: set) -> list:
    """factors: {client: {level: {(yaw, pitch) or None}}}; sliders: unity-explorer's
    {(horizontal, vertical)}."""
    out = []
    for client in CLIENTS:
        for level, fs in factors[client].items():
            if None in fs:
                out.append(f"{client} {level}: `cam_sensitivity` not recorded on some traces; their gains cannot be normalised")
            if len(fs - {None}) > 1:
                out.append(f"{client} {level}: the sensitivity changed between traces: " + ", ".join(f"x{f[0]:.4g}/x{f[1]:.4g}" for f in sorted(fs - {None})))
    for h, v in sorted(sliders, key=str):
        if any(x is not None and abs(float(x) - 1.0) > 1e-3 for x in (h, v)):
            out.append(f"unity-explorer's mouse sensitivity sliders are horizontal {h}, vertical {v}: not 1.0 (reset both to 1.0 for a parity run)")
    for level in LEVELS:
        for a in sorted({f for f in factors["unity"].get(level, ()) if f}):
            for b in sorted({f for f in factors["bevy"].get(level, ()) if f}):
                for ax, name in ((0, "yaw"), (1, "pitch")):
                    if b[ax] and abs(a[ax] / b[ax] - 1.0) > 0.005:
                        out.append(f"{level}: the {name} gain is set to x{a[ax]:.4g} of its default in unity-explorer and x{b[ax]:.4g} in the Bevy Explorer")
    return list(dict.fromkeys(out))


def brake_cell(runs, direction):
    entered = [m for m in runs if f"{direction}.steady" in m]
    if not entered:
        return "-"
    ratios = [m[f"{direction}.brake_ratio"] for m in entered if m.get(f"{direction}.brake_ratio") is not None]
    secs = [m[f"{direction}.brake_s"] for m in entered if m.get(f"{direction}.brake_s") is not None]
    if not ratios:
        return "not reached"
    cell = f"{statistics.median(ratios):.2f} / {statistics.median(secs):.2f} s"
    return cell + (f" ({len(ratios)}/{len(entered)} reached)" if len(ratios) < len(entered) else "")


def brake_table(unity: dict, bevy: dict, model: dict, real_fps: dict) -> list:
    """Per scenario with end-of-range braking on the axis: columns (Unity, Bevy recorded, Bevy
    model at each frame rate) and one row per level and end; each cell the median `brake_ratio` /
    `brake_s` over repeats."""
    sources = [("unity", unity), ("bevy", bevy), ("model", model)]
    out = []
    has = {(sid, slot, fps) for slot, d in sources for (lv, sid, fps), runs in d.items() if any(k.startswith("axis_") for m in runs for k in m)}
    for sid in sorted({x[0] for x in has}):
        columns = []
        for fps in sorted({x[2] for x in has if x[0] == sid}):
            for slot, _ in sources:
                if (sid, slot, fps) not in has:
                    continue
                if slot == "unity":
                    label = f"Unity {fps}"
                elif slot == "model":
                    label = f"Bevy {fps} (model)"
                else:
                    real = statistics.median(real_fps.get(("bevy", fps)) or [fps])
                    label = f"Bevy {fps}" + (f" (ran at ~{real:.0f})" if real < 0.9 * fps else "")
                columns.append((label, slot, fps))
        rows = []
        for level in LEVELS:
            for direction, end in (("axis_up", "top"), ("axis_down", "bottom")):
                cells, steady = [], []
                for _, slot, fps in columns:
                    runs = dict(sources)[slot].get((level, sid, fps), [])
                    cells.append(brake_cell(runs, direction))
                    steady += [m[f"{direction}.steady"] for m in runs if m.get(f"{direction}.steady")]
                if any(c != "-" for c in cells):
                    rows.append({"level": level, "end": end, "no_brake_s": 0.099 / statistics.median(steady) if steady else None, "cells": cells})
        out.append({"scenario": sid, "columns": [c[0] for c in columns], "rows": rows})
    return out


def analyze(
    unity_run: Path,
    bevy_run: Path,
    bars: dict | None,
    listed: dict,
    unity_noise_run: Path | None = None,
    exclude=(),
    extrapolate=(),
    extrapolate_from: int = 60,
):
    setup, headers, skipped = [], {"unity": set(), "bevy": set()}, []
    metrics: dict = {"unity": {}, "bevy": {}, "noise": {}}
    normed: dict = {"unity": {}, "bevy": {}}
    factors: dict = {"unity": {}, "bevy": {}}
    sliders: set = set()
    real_fps: dict = {}
    model_sources: dict = {}
    sources = [("unity", "unity", unity_run, ""), ("bevy", "bevy", bevy_run, "")]
    if unity_noise_run is not None:
        sources.append(("noise", "unity", unity_noise_run, "noise run: "))
    for slot, client, run, label in sources:
        for (level, scenario, fps), paths in find_traces(run, client).items():
            for p in paths:
                rel = f"{level}/{client}/{p.name}"
                if excluded(rel, exclude):
                    skipped.append(label + rel)
                    continue
                tr = load_trace(p)
                for name, ok, detail in setup_checks(tr, level):
                    setup.append({"trace": label + rel, "check": name, "pass": ok, "detail": detail})
                m = trace_metrics(tr, level)
                metrics[slot].setdefault((level, scenario, fps), []).append(m)
                headers[client].add(json.dumps({k: tr.run_info(k) for k in RUN_INFO}, sort_keys=True))
                if slot == "noise" or not tr.frames:
                    continue
                f = gain_factors(tr, level)
                factors[client].setdefault(level, set()).add(f)
                s = tr.run_info("cam_sensitivity")
                if client == "unity" and isinstance(s, dict):
                    sliders.add((s.get("horizontal"), s.get("vertical")))
                if f:
                    normed[slot].setdefault((level, scenario, fps), []).append(normalised_gains(m, f))
                real_fps.setdefault((client, fps), []).append(measured_fps(tr))
                if client == "bevy" and fps == extrapolate_from:
                    model_sources.setdefault((level, scenario), []).append(tr)
    # Bevy at the extrapolated frame rates is the model's; recorded Bevy traces there stay in the
    # braking table only
    recorded_bevy = dict(metrics["bevy"])
    model: dict = {}
    scenarios = {sid: s for sid, (_, s) in load_scenarios().items()}
    for fx in extrapolate:
        for key in [k for k in metrics["bevy"] if k[2] == fx]:
            del metrics["bevy"][key]
            normed["bevy"].pop(key, None)
        for (level, sid), trs in model_sources.items():
            if sid not in scenarios:
                continue
            for tr in trs:
                m = trace_metrics(model_trace(level, scenarios[sid], tr, fx), level)
                model.setdefault((level, sid, fx), []).append(m)
                metrics["bevy"].setdefault((level, sid, fx), []).append(m)
                f = gain_factors(tr, level)
                if f:
                    normed["bevy"].setdefault((level, sid, fx), []).append(normalised_gains(m, f))
    rows = compare(metrics["unity"], metrics["bevy"], metrics["noise"])
    raw = {(r.key, r.fps): r for r in rows}
    unpaired = sorted(f"{lv}/{sc}@{fps}" for (lv, sc, fps) in set(metrics["unity"]) ^ set(metrics["bevy"]))
    gains = compare(normed["unity"], normed["bevy"])
    if bars is not None:
        for row in rows + gains:
            set_bar(row, bars)
    rows, gains = worst_per_metric(rows), worst_per_metric(gains)
    if bars is not None:
        for row in rows:
            judge(row, bars, listed)
        for row in gains:
            judge(row, bars, {})
    gain_rows = []
    for g in gains:
        r = raw.get((g.key, g.fps))
        gain_rows.append(
            {
                "key": g.key,
                "fps": g.fps,
                "unity_raw": r.unity if r else None,
                "bevy_raw": r.bevy if r else None,
                "unity": g.unity,
                "bevy": g.bevy,
                "delta": g.delta,
                "bar": g.bar,
                "verdict": g.verdict,
            }
        )
    setup_ok = all(c["pass"] for c in setup)
    verdict_ok = not any(r.verdict in FAILING for r in rows)
    fps_info = {f"{c} {f}": [min(v), statistics.median(v), max(v), len(v)] for (c, f), v in sorted(real_fps.items())}
    return {
        "setup": setup,
        "rows": rows,
        "unpaired": unpaired,
        "skipped": skipped,
        "headers": {k: [json.loads(h) for h in sorted(v)] for k, v in headers.items()},
        "judged": bars is not None,
        "noise_factor": (bars or {}).get("noise_factor", 2.0),
        "noise_rows": sum(1 for r in rows if r.noise is not None),
        "widened": [r.key for r in rows if r.widened],
        "fps": fps_info,
        "extrapolated": sorted(extrapolate),
        "extrapolate_from": extrapolate_from,
        "model_sources": sum(len(v) for v in model_sources.values()) if extrapolate else 0,
        "sensitivity": {
            "warnings": sensitivity_warnings(factors, sliders),
            "factors": {c: {lv: sorted([list(f) for f in fs if f]) for lv, fs in d.items()} for c, d in factors.items()},
        },
        "gains": gain_rows,
        "brake": brake_table(metrics["unity"], recorded_bevy, model, real_fps),
        "pass": setup_ok and verdict_ok,
        "stale_listed": sorted(set(listed) - {r.key for r in rows}),
    }


def render_md(res) -> str:
    out = ["# Camera parity", ""]
    warnings = res["sensitivity"]["warnings"]
    if warnings:
        out += [
            "> [!WARNING]",
            (
                "> **Pointer sensitivity differs from the reference setting.** The gain rows under Metrics compare raw values; "
                "see \"Gains, raw and normalised\". Reset unity-explorer's sliders to 1.0 and keep the Bevy sensitivity at its default (5) for a parity run."
            ),
            ">",
        ]
        out += [f"> - {w}" for w in warnings]
        out.append("")
    for client in CLIENTS:
        for h in res["headers"][client]:
            info = {**h, "cam_sensitivity": sensitivity_text(h.get("cam_sensitivity"))}
            out.append(f"- {client}: " + ", ".join(f"{k} {'null' if v is None else v}" for k, v in info.items()))
    if res["fps"]:
        out += ["", "| client | fps target | traces | measured fps (min / median / max) |", "|---|---|---|---|"]
        for key, (lo, med, hi, n) in res["fps"].items():
            client, fps = key.split(" ")
            out.append(f"| {client} | {fps} | {n} | {lo:.1f} / {med:.1f} / {hi:.1f} |")
    if res["extrapolated"]:
        fx = ", ".join(str(f) for f in res["extrapolated"])
        out += [
            "",
            (
                f"Bevy at {fx} fps is the camera model's, run at that fixed frame time from each Bevy trace at {res['extrapolate_from']} fps "
                f"({res['model_sources']} traces): their starting aim, ground speed and glider, the scenario's pointer motion and keys. "
                "Recorded Bevy traces at those rates appear only in the braking table."
            ),
        ]
    if res["skipped"]:
        out += ["", "Left out (`--exclude`): " + ", ".join(res["skipped"])]
    fails = [c for c in res["setup"] if not c["pass"]]
    out += ["", f"## Setup: {len(res['setup']) - len(fails)}/{len(res['setup'])} checks pass", ""]
    if fails:
        out += ["| trace | check | detail |", "|---|---|---|"]
        out += [f"| {c['trace']} | {c['check']} | {c['detail']} |" for c in fails]
    if res["unpaired"]:
        out += ["", "Recorded by one client only: " + ", ".join(res["unpaired"])]
    if res["judged"]:
        out += ["", "## Noise", ""]
        if not res["noise_rows"]:
            out.append("No row has two Unity traces: every bar is the table's, unchecked against the noise.")
        else:
            factor = fmt(float(res["noise_factor"]))
            out.append(f"Unity noise measured on {res['noise_rows']}/{len(res['rows'])} rows; a bar is max(table, {factor} x noise).")
            wide = [r for r in res["rows"] if r.widened]
            if wide:
                out += ["", "Bars widened by the noise:", "", "| level | scenario | metric | table bar | noise | bar | fps |", "|---|---|---|---|---|---|---|"]
                out += [f"| {r.level} | {r.scenario} | {r.metric} | {fmt(r.table_bar)} | {fmt(r.noise)} | {fmt(r.bar)} | {r.fps} |" for r in wide]
            else:
                out.append("No bar widened.")
    out += ["", "## Metrics", ""]
    out.append(
        "Per metric, the frame rate whose difference is largest against its bar; values are medians over repeats."
        if res["judged"]
        else "Per metric, the frame rate with the largest |Bevy - Unity|; values are medians over repeats."
    )
    out += ["", "| level | scenario | metric | Unity | Bevy | Δ | noise | bar | fps | verdict |", "|---|---|---|---|---|---|---|---|---|---|"]
    for r in res["rows"]:
        bar = fmt(r.bar) + (" (noise)" if r.widened else "")
        fps = f"{r.fps} (model)" if r.fps in res["extrapolated"] else str(r.fps)
        out.append(
            f"| {r.level} | {r.scenario} | {r.metric} | {fmt(r.unity)} | {fmt(r.bevy)} | {fmt(r.delta)} | {fmt(r.noise)} | {bar} | {fps} | {r.verdict or '-'} |"
        )
    if res["stale_listed"]:
        out += ["", "Listed misses with no row in this run: " + ", ".join(res["stale_listed"])]
    factors = res["sensitivity"]["factors"]
    if warnings or any(f != [1.0, 1.0] for d in factors.values() for fs in d.values() for f in fs):
        out += ["", "## Gains, raw and normalised", ""]
        for client in CLIENTS:
            out.append(f"- {client} gain factors against the default: " + ", ".join(f"{lv} " + " ".join(f"x{a:.4g}/x{b:.4g}" for a, b in fs) for lv, fs in factors[client].items()))
        out += [
            "",
            "Normalised: each gain divided by its trace's factor (yaw / pitch). Verdicts on the normalised values.",
            "",
            "| gain | Unity raw | Unity normalised | Bevy raw | Bevy normalised | Δ normalised | bar | fps | verdict |",
            "|---|---|---|---|---|---|---|---|---|",
        ]
        for g in res["gains"]:
            out.append(
                f"| {g['key']} | {fmt(g['unity_raw'])} | {fmt(g['unity'])} | {fmt(g['bevy_raw'])} | {fmt(g['bevy'])} | {fmt(g['delta'])} | {fmt(g['bar'])} | {g['fps']} | {g['verdict'] or '-'} |"
            )
    for table in res["brake"]:
        out += [
            "",
            f"## End-of-range braking on the axis: {table['scenario']}",
            "",
            (
                "Mean speed over the last tenth of the pitch range as a share of the steady speed mid-range / seconds to cross it, "
                "medians over repeats; 1.00 is no braking, `not reached` stops short of the end. Read on the axis "
                "(unity-explorer `axis.y.value`, Bevy `aim.pitch`), not the rendered pitch."
            ),
            "",
            "| level, end | no braking | " + " | ".join(table["columns"]) + " |",
            "|---|---|" + "---|" * len(table["columns"]),
        ]
        for row in table["rows"]:
            nb = "-" if row["no_brake_s"] is None else f"1.00 / {row['no_brake_s']:.2f} s"
            out.append(f"| {row['level']}, {row['end']} | {nb} | " + " | ".join(row["cells"]) + " |")
    out += ["", ("PASS" if res["pass"] else "FAIL") + ("" if res["judged"] else " (setup only: no bars given)")]
    return "\n".join(out) + "\n"


def to_json(res):
    rows = [{**r.__dict__, "key": r.key, "widened": r.widened, "value": None if math.isnan(r.value) else r.value} for r in res["rows"]]
    return {**res, "rows": rows}


def misses_of(rows):
    return {r.key: (None if math.isnan(r.value) else r4(r.value)) for r in rows if missed(r)}


# ---------------------------------------------------------------------------------- camera models
#
# Two models of the player camera, each updating the input axes as one client does:
# - the "unity" model, unity-explorer's (the reference client): the axis's speed is pointer motion
#   per frame times its gain, eased towards the input over the acceleration or deceleration time
#   (the time the gap takes to close to 1 %), slowed into an end over the last tenth of a bounded
#   range, and added to the value once per frame. The ease leaves a gap under its epsilon (1e-4)
#   whole.
# - the "bevy" model, this engine's (`camera_look.rs`, `camera.rs`): the speed is per second and
#   turns by speed x dt.
# Both orbit levels (third person, drone) share one geometry: the aim's pitch (-90..90, the orbit's
# axis value 1..0) places the camera on a spline through three rings (radius, height) around the
# player, and the view looks back at the player, tilted by the ring's screen_y; the rendered pitch
# is that view's (`camera_zoom.rs`; unity-explorer's orbit maps its axis value the same way, to a
# median of 0.002 degrees on recorded traces). First person renders its aim. In third person the
# run's wider view tilts the rings further.
# Both widen the field of view while running with the glider closed: by up to 15 degrees in
# proportion to the ground speed (full at 10 m/s), 15 degrees a second up and 20 down; the drone
# keeps 70.
#
# The selftest writes traces from both and checks that the analyzer reads back the numbers they are
# built from. The "bevy" model is also checked against recorded Bevy traces (`--check-model`) and
# stands in for this engine at frame rates it was not recorded at (`--extrapolate`).

LN_RESIDUAL = -4.605170186
EPS = 1e-4
# level: (yaw gain deg/unit, yaw accel, yaw decel), (pitch gain, pitch accel, pitch decel, orbit);
# an orbit's pitch gain is in its 0..1 axis per unit, a half turn of aim
LEVEL_AXES = {
    "first": ((0.1, 0.1, 0.03), (0.1, 0.1, 0.03, False)),
    "third": ((0.1, 0.1, 0.15), (0.001, 0.0, 0.066, True)),
    "drone": ((0.1, 0.1, 0.2), (0.001, 0.1, 0.1, True)),
}
FIRST_PITCH_LIMIT = 89.0
BASE_FOV = {"first": 60.0, "third": 60.0, "drone": 70.0}
# orbit level: rings (radius, height) bottom, middle, top, and each ring's screen_y
ORBIT = {
    "third": ([(0.7, -0.75), (4.5, 1.0), (1.2, 4.5)], [0.6, 0.55, 0.5]),
    "drone": ([(7.0, 0.5), (12.0, 4.0), (0.8, 12.0)], [0.6, 0.55, 0.5]),
}


def damp(gap, time, dt):
    if time < EPS or abs(gap) < EPS:
        return gap
    if dt < EPS:
        return 0.0
    return gap * (1 - math.exp(LN_RESIDUAL / time * dt))


def smooth_controls(knots):
    """Control points of the smooth curve through knots[0..4] (the orbit's spline), per segment."""
    n = 4
    c1 = [[0.0, 0.0] for _ in range(n)]
    c2 = [[0.0, 0.0] for _ in range(n)]
    for ax in range(2):
        k = [p[ax] for p in knots]
        a, b, c, r = [1.0] * n, [4.0] * n, [1.0] * n, [0.0] * n
        a[0], b[0], c[0] = 0.0, 2.0, 1.0
        r[0] = k[0] + 2 * k[1]
        for i in range(1, n - 1):
            r[i] = 4 * k[i] + 2 * k[i + 1]
        last = n - 1
        a[last], b[last], c[last] = 2.0, 7.0, 0.0
        r[last] = 8 * k[last] + k[n]
        for i in range(1, n):
            m = a[i] / b[i - 1]
            b[i] -= m * c[i - 1]
            r[i] -= m * r[i - 1]
        first = [0.0] * n
        first[last] = r[last] / b[last]
        for i in range(last - 1, -1, -1):
            first[i] = (r[i] - c[i] * first[i + 1]) / b[i]
        for i in range(last):
            c1[i][ax] = first[i]
            c2[i][ax] = 2 * k[i + 1] - first[i + 1]
        c1[last][ax] = first[last]
        c2[last][ax] = 0.5 * (k[n] + first[last])
    return c1, c2


_CONTROLS: dict = {}


def orbit_point(level, value):
    """(radius, height) of the orbit at axis value 0 (top of the range, camera low) .. 1."""
    knots = [(0.0, 0.0), *ORBIT[level][0], (0.0, 0.0)]
    if level not in _CONTROLS:
        _CONTROLS[level] = smooth_controls(knots)
    c1, c2 = _CONTROLS[level]
    seg, t = (2, (value - 0.5) * 2) if value > 0.5 else (1, value * 2)
    t = min(max(t, 0.0), 1.0)
    d = 1 - t
    return [d**3 * knots[seg][ax] + 3 * d * d * t * c1[seg][ax] + 3 * d * t * t * c2[seg][ax] + t**3 * knots[seg + 1][ax] for ax in range(2)]


def view_pitch(level, aim, fov=None):
    """The rendered pitch (degrees) of a level's camera at aim pitch `aim` (degrees). The ring's
    tilt depends on the field of view (`fov`, the level's base by default)."""
    if level not in ORBIT:
        return min(max(aim, -FIRST_PITCH_LIMIT), FIRST_PITCH_LIMIT)
    screen_y = ORBIT[level][1]
    value = min(max(0.5 - aim / 180.0, 0.0), 1.0)
    x, y = orbit_point(level, value)
    half = math.radians(fov or BASE_FOV[level]) / 2
    tilts = [math.atan((2 * s - 1) * math.tan(half)) for s in screen_y]
    u = value * 2 if value < 0.5 else (value - 0.5) * 2
    lo = 0 if value < 0.5 else 1
    tilt = tilts[lo] * (1 - u) + tilts[lo + 1] * u
    return math.degrees(tilt - math.atan2(y, x))


class PerFrameAxis:
    """An input axis whose speed is a per-frame amount added to its value each frame."""

    def __init__(self, gain, accel, decel, lo=None, hi=None, value=0.0):
        self.gain, self.accel, self.decel, self.lo, self.hi = gain, accel, decel, lo, hi
        self.speed, self.value = 0.0, value

    def clamp(self, v):
        return v if self.lo is None else min(max(v, self.lo), self.hi)

    def update(self, units, dt):
        inp = units * self.gain
        if dt > 0.0001:
            time = self.decel if abs(inp) < abs(self.speed) else self.accel
            self.speed += damp(inp - self.speed, time, dt)
            if self.lo is not None and self.decel > EPS and self.hi - self.lo > EPS:
                v0 = self.clamp(self.value)
                v = self.clamp(v0 + self.speed * dt)
                d = self.hi - v if self.speed > 0 else v - self.lo
                if d < 0.1 * (self.hi - self.lo) and abs(self.speed) > EPS:
                    self.speed = damp(v - v0, self.decel, dt) / dt
        self.value = self.clamp(self.value + self.speed)


class PerSecondAxis:
    """An input axis whose speed is per second; it turns by speed x dt. Radians inside."""

    def __init__(self, gain_rad, accel, decel, limit_rad=None, value=0.0):
        self.gain, self.accel, self.decel, self.limit = gain_rad, accel, decel, limit_rad
        self.speed, self.value = 0.0, value

    def update(self, units, dt):
        if dt < EPS:
            return
        target = units * self.gain / dt
        time = self.decel if abs(target) < abs(self.speed) else self.accel
        self.speed += damp(target - self.speed, time, dt)
        if self.limit is not None:
            lo, hi = -self.limit, self.limit
            if self.decel > EPS and hi - lo > EPS and abs(self.speed) > EPS:
                frm = min(max(self.value, lo), hi)
                to = min(max(frm + self.speed * dt, lo), hi)
                left = hi - to if self.speed > 0 else to - lo
                if left < 0.1 * (hi - lo):
                    self.speed = damp(to - frm, self.decel, dt) / dt
        self.value += self.speed * dt
        if self.limit is not None:
            self.value = min(max(self.value, -self.limit), self.limit)


class CameraModel:
    """One client's camera at one level, from aim (yaw0, pitch0), degrees."""

    def __init__(self, client, level, yaw0, overrides=None, pitch0=0.0):
        (yg, ya, yd), (pg, pa, pd, orbit) = LEVEL_AXES[level]
        o = overrides or {}
        yg, yd = o.get("yaw_gain", yg), o.get("yaw_decel", yd)
        self.client, self.level, self.orbit = client, level, orbit
        self.base_fov = BASE_FOV[level]
        if client == "unity":
            # the selftest's per-frame orbit axis runs 0 (bottom) .. 1 (top); `axis()` writes it as
            # unity-explorer does
            self.yaw = PerFrameAxis(yg, ya, yd, value=yaw0)
            if orbit:
                self.pitch = PerFrameAxis(pg, pa, pd, 0.0, 1.0, min(max(0.5 + pitch0 / 180.0, 0.0), 1.0))
            else:
                self.pitch = PerFrameAxis(pg, pa, pd, -FIRST_PITCH_LIMIT, FIRST_PITCH_LIMIT, pitch0)
        else:
            self.yaw = PerSecondAxis(math.radians(yg), ya, yd, value=math.radians(yaw0))
            pg_rad = pg * math.pi if orbit else math.radians(pg)
            limit = math.pi / 2 if orbit else math.radians(FIRST_PITCH_LIMIT)
            self.pitch = PerSecondAxis(pg_rad, pa, pd, limit, math.radians(pitch0))
        self.additive = 0.0

    def turn(self, dx, dy, dt):
        # pointer right turns clockwise (yaw up); pointer up (dy > 0) looks up (pitch up)
        self.yaw.update(dx, dt)
        self.pitch.update(dy, dt)

    def aim(self):
        """(yaw, pitch) of the aim, degrees; an orbit's pitch is its axis over -90..90."""
        if self.client == "unity":
            yaw = self.yaw.value
            pitch = (self.pitch.value - 0.5) * 180.0 if self.orbit else self.pitch.value
        else:
            yaw, pitch = math.degrees(self.yaw.value), math.degrees(self.pitch.value)
        yaw = (yaw + 180.0) % 360.0 - 180.0
        return (180.0 if yaw == -180.0 else yaw), pitch

    def angles(self):
        """(yaw, pitch) of the rendered view, degrees."""
        yaw, aim = self.aim()
        # third person's run widens the view, and with it the ring's tilt; the drone's stays
        fov = self.base_fov + (self.additive if self.level == "third" else 0.0)
        return yaw, view_pitch(self.level, aim, fov)

    def axis(self):
        """unity-explorer's `extra.cam.axis`: the orbit's vertical value runs 0 (top) .. 1
        (bottom), first person's is the pitch with down positive."""
        y = self.pitch
        value = 1.0 - y.value if self.orbit else -y.value
        return {"x": {"value": self.yaw.value, "speed": self.yaw.speed}, "y": {"value": value, "speed": -y.speed}}

    def fov(self, run, speed, dt):
        if run:
            target = 15.0 * min(max(speed / 10.0, 0.0), 1.0)
            step = 15.0 * dt
        else:
            target, step = 0.0, 20.0 * dt
        self.additive += max(-step, min(step, target - self.additive))
        return self.base_fov if self.level == "drone" else self.base_fov + self.additive


def keys_at(events, t):
    held = {"fwd": 0, "right": 0, "walk": False, "sprint": False, "jump": False}
    for ev in events:
        if ev["t"] <= t + 1e-4:
            held = {k: ev.get(k, False if k in ("walk", "sprint", "jump") else 0) for k in held}
    return held


def look_at(scenario, t, dt):
    """The pointer motion a recorder feeds on the frame (t - dt, t]: rate x overlap per segment."""
    out = [0.0, 0.0]
    for seg in scenario.get("look", []):
        overlap = max(0.0, min(t, seg["t1"]) - max(t - dt, seg["t0"]))
        out[0] += seg["dx_per_s"] * overlap
        out[1] += seg["dy_per_s"] * overlap
    return out


# the shape unity-explorer's recorder writes: sliders never stored, each level's default max speeds
UNITY_SENSITIVITY = {"slider": 10.0, "horizontal": None, "vertical": None, "max_speed": {lv: [yg, pg] for lv, ((yg, _, _), (pg, _, _, _)) in LEVEL_AXES.items()}}


def synth_trace(path: Path, scenario: dict, client: str, level: str, fps: int, *, jitter=0.0, seed=1, overrides=None, drop_look=False, mismatches=0, sensitivity=None):
    rng = random.Random(seed)
    model = CameraModel(client, level, scenario.get("camera_yaw", 0.0), overrides)
    jumped = any("jump" in ev for ev in scenario["events"])
    frames, t, speed, held_jump = [], 0.0, 0.0, 0.0
    base_dt = 1.0 / fps
    n = round(scenario["duration"] * fps)
    for i in range(n + 1):
        dt = base_dt * (1 + jitter * (2 * rng.random() - 1)) if i else base_dt
        t = t + dt if i else 0.0
        # rounded as the recorders write it; nothing moves on the frame at t = 0
        look = [round(x, 6) for x in look_at(scenario, t, dt)] if i else [0.0, 0.0]
        k = keys_at(scenario["events"], t)
        moving = bool(k["fwd"] or k["right"])
        fov = model.base_fov
        if i:
            held_jump = held_jump + dt if k["jump"] else 0.0
            glider = held_jump > 0.15  # the selftest's stand-in for an open glider
            target = 0.0 if not moving else (10.0 if k["sprint"] else 8.0)
            speed += max(-15.0 * dt, min(15.0 * dt, target - speed))
            model.turn(look[0], look[1], dt)
            fov = model.fov(k["sprint"] and moving and not glider, speed, dt)
        yaw, pitch = model.angles()
        keys = {"fwd": k["fwd"], "right": k["right"], "walk": k["walk"] and moving, "sprint": k["sprint"] and moving}
        if jumped:
            keys["jump"] = k["jump"]
        if "look" in scenario and not drop_look:
            keys["look"] = look
        c = {
            "yaw": round(yaw, 6),
            "pitch": round(pitch, 6),
            "fov": round(fov, 6),
            "pos": [0.0, 1.6, 0.0],
            "dist": {"desired": 4.0, "actual": 4.0},
            "level": level,
            "blending": None,
            "override": None,
        }
        if client == "unity":
            c["axis"] = model.axis()
        else:
            aim_yaw, aim_pitch = model.aim()
            c["aim"] = {"yaw": round(aim_yaw, 6), "pitch": round(aim_pitch, 6)}
        frames.append(
            {
                "type": "frame",
                "i": i,
                "t": round(t, 6),
                "dt": round(dt, 6),
                "in": keys,
                "pos": [0.0, 0.0, 0.0],
                "vel": [0.0, 0.0, round(speed, 6)],
                "grounded": True,
                "yaw_avatar": 0.0,
                "yaw_camera": round(yaw, 6),
                "extra": {"cam": c},
            }
        )
    header = {
        "type": "header",
        "format": 1,
        "client": client,
        "client_version": "selftest",
        "scenario": scenario["id"],
        "seed": scenario.get("seed"),
        "fps_target": fps,
        # the run's details under `extra`, as both recorders write them
        "extra": {
            "dt_mode": "fixed" if not jitter else "real",
            "camera_mode": level,
            "cam_sensitivity": sensitivity if sensitivity is not None else (BEVY_DEFAULT_SENSITIVITY if client == "bevy" else UNITY_SENSITIVITY),
            "cam_smoothing": "Smoothed" if client == "bevy" else None,
        },
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        footer = {"type": "footer", "frames": len(frames), "dropped": 0, "extra": {"input_mismatch_frames": mismatches}}
        f.writelines(json.dumps(row) + "\n" for row in [header, *frames, footer])


_SCENARIOS: dict = {}


def load_scenarios():
    """{id: (kind, scenario)} of the tracked scenarios."""
    if _SCENARIOS:
        return _SCENARIOS
    out = _SCENARIOS
    for kind in ("look", "fov"):
        for p in sorted((SCENARIOS / kind).glob("*.json")):
            s = json.loads(p.read_text(encoding="utf-8"))
            out[s["id"]] = (kind, s)
    return out


def synth_run(root: Path, client: str, fps_list, *, levels=LEVELS, overrides=None, jitter=0.0, only=None, drop_look=False, mismatches=0, seed=0, sensitivity=None):
    for sid, (kind, scenario) in load_scenarios().items():
        if only and sid not in only:
            continue
        for level in levels:
            for fps in fps_list:
                for rep in (1, 2):
                    p = root / level / client / f"{sid}__fps{fps}__r{rep}.jsonl"
                    synth_trace(
                        p,
                        scenario,
                        client,
                        level,
                        fps,
                        jitter=jitter,
                        seed=seed + rep * 7919 + fps,
                        overrides=(overrides or {}).get(level),
                        drop_look=drop_look,
                        mismatches=mismatches,
                        sensitivity=sensitivity,
                    )


# ------------------------------------------------------------------- the Bevy model on recorded runs
#
# The "bevy" model is this engine's camera code. `--check-model` checks it against recorded Bevy
# traces two ways: replayed on each trace's own pointer motion and frame times (and, for the field
# of view, its ground speed, run key and glider), it has to reproduce the recorded yaw, pitch and
# field of view; run at a fixed frame time, each trace's mean, from the trace's starting aim, its
# metrics have to land within the bars of the trace's. `--extrapolate` then runs it at frame rates
# the Bevy Explorer was not recorded at, from each Bevy trace of one recorded frame rate.

BEVY_DEFAULT_SENSITIVITY = 5.0
REPLAY_TOLERANCE = 0.01  # degrees: a replay further off than this does not reproduce the build


def measured_fps(tr: Trace) -> float:
    fr = tr.frames
    return (len(fr) - 1) / (fr[-1]["t"] - fr[0]["t"]) if len(fr) > 1 and fr[-1]["t"] > fr[0]["t"] else 0.0


def ground_speed(frame) -> float:
    v = frame.get("vel") or [0.0, 0.0, 0.0]
    return math.hypot(v[0], v[2])


def interp(ts, vs, t):
    if t <= ts[0]:
        return vs[0]
    if t >= ts[-1]:
        return vs[-1]
    hi = bisect.bisect_right(ts, t)
    lo = hi - 1
    a = (t - ts[lo]) / (ts[hi] - ts[lo]) if ts[hi] > ts[lo] else 0.0
    return vs[lo] + a * (vs[hi] - vs[lo])


def glider_window(frames):
    """(open, close) times of the glider, read off the recorded view: with the run key held, the
    first frame the view narrows, and the first frame after it that it widens again. When the
    glider opens is movement, not camera, so the model takes it from the trace."""
    fov = [cam(f).get("fov") for f in frames]
    if any(x is None for x in fov):
        return None
    k = next((i for i in range(1, len(frames)) if (frames[i].get("in") or {}).get("sprint") and fov[i] < fov[i - 1] - 1e-4), None)
    if k is None:
        return None
    j = next((i for i in range(k + 1, len(frames)) if fov[i] > fov[i - 1] + 1e-4), None)
    return frames[k]["t"], (frames[j]["t"] if j is not None else math.inf)


def start_aim(frame, client, level):
    """(yaw, pitch) of the aim on a trace's first frame, degrees."""
    c = cam(frame)
    if client == "unity":
        u = axis_position(frame, "unity", level)
        pitch = c.get("pitch") if level == "first" or u is None else (u - 0.5) * 180.0
        return c.get("yaw", 0.0), pitch or 0.0
    aim = c.get("aim") or {}
    return aim.get("yaw", c.get("yaw", 0.0)), aim.get("pitch", c.get("pitch", 0.0))


def replay(tr: Trace, level: str):
    """The model on a Bevy trace's own frames: (max |yaw error|, max |pitch error|, max |fov
    error|), degrees."""
    fr = tr.frames
    yaw0, pitch0 = start_aim(fr[0], "bevy", level)
    model = CameraModel("bevy", level, yaw0, pitch0=pitch0)
    gw = glider_window(fr) if tr.scenario == "fov-run-glide" else None
    err = [0.0, 0.0, 0.0]
    for i, f in enumerate(fr):
        fov = model.base_fov
        if i:
            dt = f.get("dt") or (f["t"] - fr[i - 1]["t"])
            look = (f.get("in") or {}).get("look") or [0.0, 0.0]
            model.turn(look[0] or 0.0, look[1] or 0.0, dt)
            gliding = gw is not None and gw[0] <= f["t"] < gw[1]
            fov = model.fov(bool((f.get("in") or {}).get("sprint")) and not gliding, ground_speed(f), dt)
        yaw, pitch = model.angles()
        c = cam(f)
        if c.get("yaw") is not None:
            err[0] = max(err[0], abs((yaw - c["yaw"] + 180.0) % 360.0 - 180.0))
        if c.get("pitch") is not None:
            err[1] = max(err[1], abs(pitch - c["pitch"]))
        if c.get("fov") is not None:
            err[2] = max(err[2], abs(fov - c["fov"]))
    return tuple(err)


def model_trace(level: str, scenario: dict, source: Trace, fps: float) -> Trace:
    """A Bevy trace of `scenario` at a fixed frame time 1/fps, from the model. `source` is a
    recorded Bevy trace of the same level and scenario: its first frame gives the starting aim,
    and for the fov scenarios its ground speed and glider window (movement, not camera). The
    pointer motion and keys are the scenario's."""
    dt = 1.0 / fps
    yaw0, pitch0 = start_aim(source.frames[0], "bevy", level)
    model = CameraModel("bevy", level, yaw0, pitch0=pitch0)
    ts = times(source.frames)
    sp = [ground_speed(f) for f in source.frames]
    gw = glider_window(source.frames) if scenario["id"] == "fov-run-glide" else None
    frames = []
    for i in range(round(scenario["duration"] * fps) + 1):
        t = i * dt
        look = [round(x, 6) for x in look_at(scenario, t, dt)] if i else [0.0, 0.0]
        k = keys_at(scenario["events"], t)
        moving = bool(k["fwd"] or k["right"])
        fov = model.base_fov
        if i:
            model.turn(look[0], look[1], dt)
            gliding = gw is not None and gw[0] <= t < gw[1]
            fov = model.fov(bool(k["sprint"]) and moving and not gliding, interp(ts, sp, t), dt)
        yaw, pitch = model.angles()
        aim_yaw, aim_pitch = model.aim()
        keys = {"fwd": k["fwd"], "right": k["right"], "walk": k["walk"] and moving, "sprint": k["sprint"] and moving}
        if "look" in scenario:
            keys["look"] = look
        c = {"yaw": yaw, "pitch": pitch, "fov": fov, "level": level, "aim": {"yaw": aim_yaw, "pitch": aim_pitch}}
        frames.append({"type": "frame", "i": i, "t": t, "dt": dt, "in": keys, "yaw_camera": yaw, "extra": {"cam": c}})
    header = {
        "type": "header",
        "format": 1,
        "client": "bevy",
        "client_version": "model",
        "scenario": scenario["id"],
        "fps_target": round(fps),
        "extra": {"dt_mode": "fixed", "cam_sensitivity": source.run_info("cam_sensitivity")},
    }
    return Trace(f"model of {source.path}", header, frames, {})


def excluded(rel: str, patterns) -> bool:
    return any(fnmatch.fnmatch(rel, p) for p in patterns or ())


def check_model(run: Path, bars: dict | None, exclude=()) -> tuple[str, bool]:
    """The model against every Bevy trace of a run: replay errors per level and frame rate, and the
    metrics at each trace's mean frame time against the trace's. Markdown, and whether every
    replay stays within REPLAY_TOLERANCE."""
    scenarios = {sid: s for sid, (_, s) in load_scenarios().items()}
    replays: dict = {}
    measured: dict = {}
    model: dict = {}
    skipped = []
    for (level, sid, fps), paths in find_traces(run, "bevy").items():
        for p in paths:
            rel = f"{level}/bevy/{p.name}"
            if excluded(rel, exclude):
                skipped.append(rel)
                continue
            tr = load_trace(p)
            if not tr.frames:
                continue
            replays.setdefault((level, fps), []).append((*replay(tr, level), p.name, measured_fps(tr)))
            if sid in scenarios:
                measured.setdefault((level, sid, fps), []).append(trace_metrics(tr, level))
                model.setdefault((level, sid, fps), []).append(trace_metrics(model_trace(level, scenarios[sid], tr, measured_fps(tr)), level))
    ok = True
    out = ["# The Bevy camera model against recorded Bevy traces", ""]
    if skipped:
        out += ["Left out: " + ", ".join(skipped), ""]
    out += [
        "## Replay",
        "",
        "Each trace's own pointer motion and frame times (and for the field of view its ground speed, run key and glider) through the model.",
        "",
        "| level | fps target | traces | measured fps | max yaw error | max pitch error | max fov error | worst trace |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for (level, fps), rows in sorted(replays.items(), key=lambda kv: (LEVELS.index(kv[0][0]), kv[0][1])):
        worst = max(rows, key=lambda r: max(r[:3]))
        ok = ok and max(worst[:3]) <= REPLAY_TOLERANCE
        real = sorted(r[4] for r in rows)
        out.append(
            f"| {level} | {fps} | {len(rows)} | {real[0]:.0f}-{real[-1]:.0f} | {fmt(max(r[0] for r in rows))} | {fmt(max(r[1] for r in rows))} | {fmt(max(r[2] for r in rows))} | {worst[3]} |"
        )
    out += ["", f"Replay {'reproduces' if ok else 'does NOT reproduce'} the build (tolerance {REPLAY_TOLERANCE} degrees).", ""]
    if bars is not None:
        out += ["## Fixed frame time", "", "The model at each trace's mean frame rate, from its starting aim, against the trace's metrics and the bars.", ""]
        rows = compare(measured, model)
        for r in rows:
            set_bar(r, {**bars, "noise_factor": 0})
            judge(r, bars, {})
        for fps in sorted({r.fps for r in rows}):
            judged = [r for r in rows if r.fps == fps and r.verdict in ("ok", "NEW")]
            miss = [r for r in judged if r.verdict == "NEW"]
            out.append(f"- {fps} fps target: {len(miss)}/{len(judged)} rows over their bar" + (": " + ", ".join(f"{r.key} ({fmt(r.unity)} vs {fmt(r.bevy)})" for r in miss) if miss else ""))
    return "\n".join(out) + "\n", ok


# ----------------------------------------------------------------------------------------- selftest


class Checks:
    def __init__(self):
        self.failed = 0
        self.count = 0

    def near(self, what, value, want, tol):
        self.count += 1
        ok = value is not None and not math.isnan(value) and abs(value - want) <= tol
        if not ok:
            self.failed += 1
        print(f"{'ok  ' if ok else 'FAIL'} {what}: {fmt(value)} (want {want} +- {fmt(tol)})")

    def true(self, what, ok, detail=""):
        self.count += 1
        if not ok:
            self.failed += 1
        print(f"{'ok  ' if ok else 'FAIL'} {what}{': ' + detail if detail else ''}")


def selftest() -> int:
    c = Checks()
    bars = json.loads((HERE.parent / "bars.json").read_text(encoding="utf-8"))
    frame = 1 / 60
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        unity, bevy = root / "unity-run", root / "bevy-run"
        synth_run(unity, "unity", (30, 60, 144))
        synth_run(bevy, "bevy", (30, 60, 144))

        def m(run, client, level, sid, fps=60):
            return trace_metrics(load_trace(run / level / client / f"{sid}__fps{fps}__r1.jsonl"))

        def pitch_step_gain(level, accel):
            """The rendered pitch's gain over the analyzer's window (the last 40 %) of
            look-pitch-step's first segment (0.8 s at 150 units/s from aim 0): the orbit's slope
            there, the aim lagging the ease in by about accel / 4.6 s of motion."""
            lag = 0.18 * 150 * accel / -LN_RESIDUAL
            a0, a1 = 0.18 * 150 * 0.48 - lag, 0.18 * 150 * 0.8 - lag
            return (view_pitch(level, a1) - view_pitch(level, a0)) / (150 * 0.32)

        print("-- the analyzer reads back the model's numbers (60 fps)")
        for client, run in (("unity", unity), ("bevy", bevy)):
            for level, ((_, _, yaw_decel), (pg, _, pitch_decel, orbit)) in LEVEL_AXES.items():
                y = m(run, client, level, "look-yaw-step-200")
                c.near(f"{client} {level} yaw gain", y.get("yaw1.gain"), 0.1, 0.001)
                c.near(f"{client} {level} yaw t99_in", y.get("yaw1.t99_in"), 0.1, frame)
                c.near(f"{client} {level} yaw t99_out", y.get("yaw1.t99_out"), yaw_decel, frame)
                c.true(f"{client} {level} yaw dir", y.get("yaw1.dir") == 1.0, str(y.get("yaw1.dir")))
                q = math.exp(LN_RESIDUAL / yaw_decel * frame)
                c.near(f"{client} {level} yaw coast", y.get("yaw1.coast"), 20.0 * frame * q / (1 - q), 0.02)
                left = m(run, client, level, "look-yaw-step-left-600")
                c.true(f"{client} {level} leftward yaw dir", left.get("yaw1.dir") == 1.0 and abs(left.get("yaw1.gain", 0) - 0.1) < 0.001)
                p = m(run, client, level, "look-pitch-step")
                # an orbit's rendered pitch follows its ring geometry, not the aim
                want = pitch_step_gain(level, LEVEL_AXES[level][1][1]) if orbit else pg
                c.near(f"{client} {level} pitch gain", p.get("pitch1.gain"), want, 0.002)
                c.near(f"{client} {level} pitch t99_out", p.get("pitch2.t99_out"), pitch_decel, frame)
                c.true(f"{client} {level} pitch dir (pointer up looks up)", p.get("pitch1.dir") == 1.0 and p.get("pitch2.dir") == 1.0)
                e = m(run, client, level, "look-pitch-end")
                c.near(f"{client} {level} pitch upper limit", e.get("pitch1.limit"), view_pitch(level, 90.0), 0.01)
                c.near(f"{client} {level} pitch lower limit", e.get("pitch2.limit"), view_pitch(level, -90.0), 0.01)
                c.near(f"{client} {level} steady axis speed mid-range", e.get("axis_up.steady"), 120 * pg / (1.0 if orbit else 2 * FIRST_PITCH_LIMIT), 1e-3)
                # the orbit's rendered pitch slows with its ring geometry; its braking is read on
                # the axis (below)
                if not orbit:
                    c.true(
                        f"{client} {level} pitch brakes into the end",
                        (e.get("pitch1.brake_ratio") or 1) < 0.95 and (e.get("pitch1.brake_s") or 0) > 0,
                        f"ratio {e.get('pitch1.brake_ratio')}, {e.get('pitch1.brake_s')} s over {e.get('pitch1.brake_zone')} deg",
                    )
        print("-- braking into the end of the pitch range, on the axis")
        # Third person's pitch has no ease in: inside the last tenth the per-second model's speed is
        # the steady speed x (1 - e^(-4.6 dt / decel)) every frame. The per-frame model's frame step
        # there (gain x units per frame x dt) is under its epsilon from 60 fps on, so it does not
        # brake; at 30 fps it is over and brakes as the per-second one does.
        for fps in (30, 60, 144):
            k = 1 - math.exp(LN_RESIDUAL / 0.066 / fps)
            for d in ("axis_up", "axis_down"):
                c.near(f"bevy third {d} brake ratio at {fps} fps", m(bevy, "bevy", "third", "look-pitch-end", fps).get(f"{d}.brake_ratio"), k, 0.03)
                c.near(f"unity third {d} brake ratio at {fps} fps", m(unity, "unity", "third", "look-pitch-end", fps).get(f"{d}.brake_ratio"), k if fps == 30 else 1.0, 0.03)
            # (at 144 fps the per-second drone, easing in again every frame, stops short of the top)
            b = m(bevy, "bevy", "drone", "look-pitch-end", fps).get("axis_up.brake_ratio")
            u = m(unity, "unity", "drone", "look-pitch-end", fps).get("axis_up.brake_ratio")
            c.true(f"drone at {fps} fps: the models agree at 30 and part above it", (None not in (b, u) and abs(b - u) < 0.03) == (fps == 30), f"per-frame {fmt(u)}, per-second {fmt(b)}")
            b = m(bevy, "bevy", "first", "look-pitch-end", fps)
            u = m(unity, "unity", "first", "look-pitch-end", fps)
            for d in ("axis_up", "axis_down"):
                c.near(f"first {d} at {fps} fps: the models agree", u.get(f"{d}.brake_ratio"), b.get(f"{d}.brake_ratio"), 0.03)
        c.true("a pitch step that stays mid-range has no braking metric", not any(k.startswith("axis_") for k in m(bevy, "bevy", "third", "look-pitch-step")))
        c.true("a direction that stops short of the end reads not reached", brake_cell([{"axis_up.steady": 0.12, "axis_up.brake_s": None, "axis_up.brake_ratio": None}], "axis_up") == "not reached")
        for client, run in (("unity", unity), ("bevy", bevy)):
            for level in ("first", "third"):
                f = m(run, client, level, "fov-run-hold-release")
                c.near(f"{client} {level} fov base", f.get("fov_base"), 60.0, 1e-6)
                c.near(f"{client} {level} fov max", f.get("fov_max"), 75.0, 1e-3)
                c.near(f"{client} {level} fov rise rate", f.get("fov_rise_rate"), 15.0, 0.3)
                c.near(f"{client} {level} fov fall rate", f.get("fov_fall_rate"), 20.0, 0.4)
                g = m(run, client, level, "fov-run-glide")
                c.near(f"{client} {level} fov falls with the glider open", g.get("fov_fall_rate"), 20.0, 0.4)
            d = m(run, client, "drone", "fov-run-hold-release")
            c.true(f"{client} drone keeps its fov", d.get("fov_base") == 70.0 and d.get("fov_gain") == 0.0)

        print("-- the two models agree at 30, 60 and 144 fps but on the orbit's pitch")
        # The per-frame model eases a per-frame amount and leaves a gap under its epsilon (1e-4)
        # whole. On the orbit's 0..1 pitch axis a frame's amount is small, so at a high frame rate
        # or a slow motion its ease ends early and it barely slows into the end of its range; the
        # per-second model eases every frame. The analyzer has to report that, and nothing else.
        res = analyze(unity, bevy, bars, {})

        def orbit_pitch(r):
            return r.level in ("third", "drone") and r.metric.startswith("pitch")

        bad = [r for r in res["rows"] if r.verdict in FAILING and not orbit_pitch(r)]
        c.true("every yaw, field of view and first-person row passes", not bad, "; ".join(f"{r.key}@{r.fps} {r.verdict} {fmt(r.delta)}" for r in bad[:8]))
        for r in res["rows"]:
            if orbit_pitch(r) and r.verdict != "ok":
                print(f"     reported: {r.key}@{r.fps} {r.verdict}: per-frame {fmt(r.unity)}, per-second {fmt(r.bevy)}")
        for level in ("third", "drone"):
            r = next((r for r in res["rows"] if r.key == f"{level}/look-pitch-end/axis_up.brake_ratio"), None)
            c.true(
                f"{level}: the braking into the end on the axis differs and is reported",
                r is not None and (r.delta is None or abs(r.delta) > 0.2),
                f"ratio {fmt(r.unity)} vs {fmt(r.bevy)} at {r.fps} fps" if r else "no row",
            )
        c.true("the defaults raise no sensitivity warning", not res["sensitivity"]["warnings"], "; ".join(res["sensitivity"]["warnings"]))
        table = res["brake"][0] if res["brake"] else {"columns": [], "rows": []}
        c.true("the braking table has every client and frame rate", table["columns"] == [f"{x} {f}" for f in (30, 60, 144) for x in ("Unity", "Bevy")], str(table["columns"]))
        c.true("and a row per level and end", [(r["level"], r["end"]) for r in table["rows"]] == [(lv, e) for lv in LEVELS for e in ("top", "bottom")])
        c.true("setup passes", all(x["pass"] for x in res["setup"]))
        c.true("rows cover every level", {r.level for r in res["rows"]} == set(LEVELS), f"{len(res['rows'])} rows")

        print("-- a real-time frame clock (dt +-20 %) still reads the gain")
        jit = root / "jitter"
        synth_run(jit, "unity", (60,), levels=("third",), jitter=0.2, only={"look-yaw-step-1000", "look-pitch-step"})
        synth_run(jit, "bevy", (60,), levels=("third",), jitter=0.2, only={"look-yaw-step-1000", "look-pitch-step"})
        for client in CLIENTS:
            j = m(jit, client, "third", "look-yaw-step-1000")
            c.near(f"{client} jittered yaw gain", j.get("yaw1.gain"), 0.1, 0.002)
            j = m(jit, client, "third", "look-pitch-step")
            c.near(f"{client} jittered pitch gain", j.get("pitch1.gain"), pitch_step_gain("third", 0.0), 0.004)

        print("-- the Bevy model replays a Bevy trace, and extrapolates")
        md, ok = check_model(jit, bars)
        c.true("the model reproduces jittered Bevy traces", ok, next((line for line in md.splitlines() if line.startswith("| third |")), md))
        res = analyze(unity, bevy, bars, {}, extrapolate=[30, 144])
        table = res["brake"][0]
        col = {name: i for i, name in enumerate(table["columns"])}
        for row in table["rows"]:
            for fps in (30, 144):
                rec, mod = row["cells"][col[f"Bevy {fps}"]], row["cells"][col[f"Bevy {fps} (model)"]]
                c.true(f"{row['level']} {row['end']}: the model from 60 fps reads as recorded at {fps}", rec == mod, f"{rec} vs {mod}")
        c.true("extrapolated rows are marked", "| 144 (model) |" in render_md(res))

        print("-- verdicts")
        slow = root / "bevy-slow"
        synth_run(slow, "bevy", (60,), levels=("third",), overrides={"third": {"yaw_gain": 0.29, "yaw_decel": 0.3}}, only={"look-yaw-step-200"})
        uni = root / "unity-one"
        synth_run(uni, "unity", (60,), levels=("third",), only={"look-yaw-step-200"})
        res = analyze(uni, slow, bars, {})
        new = {r.metric for r in res["rows"] if r.verdict == "NEW"}
        c.true("a changed gain and deceleration are new misses", {"yaw1.gain", "yaw1.t99_out"} <= new and not res["pass"], str(sorted(new)))
        listed = misses_of(res["rows"])
        res = analyze(uni, slow, bars, listed)
        c.true("listed with their recorded values, the run passes", res["pass"], str([(r.key, r.verdict) for r in res["rows"] if r.verdict in FAILING]))
        bigger = {k: (v * 2 if v else v) for k, v in listed.items()}
        res = analyze(uni, slow, bars, bigger)
        c.true("a listed miss well under its recorded value fails as improved", any(r.verdict == "IMPROVED" for r in res["rows"]) and not res["pass"])
        smaller = {k: (v / 2 if v else v) for k, v in listed.items()}
        res = analyze(uni, slow, bars, smaller)
        c.true("a listed miss well over its recorded value fails as worse", any(r.verdict == "WORSE" for r in res["rows"]) and not res["pass"])
        res = analyze(uni, uni_as_bevy(root, uni), bars, listed)
        c.true("a listed miss the run meets fails as fixed", any(r.verdict == "FIXED" for r in res["rows"]) and not res["pass"])
        row = Row("third", "s", "yaw1.gain", 0.1, 0.1052, 0.0052, 0.0052, 60, (1, 1))
        set_bar(row, bars)
        judge(row, bars, {})
        c.true("a value just past its bar (5 % of the gain) is a new miss", row.verdict == "NEW", f"{row.verdict}, bar {fmt(row.bar)}")
        row = Row("third", "s", "yaw1.gain", 0.1, None, None, 0.0, 60, (1, 1))
        set_bar(row, bars)
        row.value = row.bar
        judge(row, bars, {})
        c.true("a value at its bar passes", row.verdict == "ok", f"{row.verdict}, bar {fmt(row.bar)}")
        row = Row("third", "s", "yaw1.gain", 0.1, 0.1052, 0.0052, 0.0052, 60, (1, 1))
        set_bar(row, bars)
        judge(row, bars, {row.key: 0.0055})
        c.true("a listed miss within the miss band of its recorded value stays listed", row.verdict == "miss (listed)", row.verdict)
        row = Row("third", "s", "yaw1.gain", 0.1, None, None, NAN, 60, (1, 1))
        set_bar(row, bars)
        judge(row, bars, {})
        c.true("a metric one client lacks is a new miss", row.verdict == "NEW")
        row = Row("third", "s", "yaw1.coast", 1.0, 3.0, 2.0, 2.0, 60, (1, 1))
        set_bar(row, bars)
        judge(row, bars, {})
        c.true("a metric outside the table is reported, not judged", row.verdict == "no bar" and row.bar is None)

        print("-- the owner's table, and the noise rule")
        for metric, unity_value, want in (("yaw1.gain", 0.1, 0.005), ("pitch1.t99_out", 0.1, 0.017), ("yaw1.t99_in", 0.3, 0.03), ("pitch1.brake_zone", 18.0, 0.5), ("fov_rise_rate", 15.0, 1.5)):
            c.near(f"table bar of {metric} at Unity {unity_value}", table_bar(metric, unity_value, bars), want, 1e-9)
        row = Row("third", "s", "yaw1.gain", 0.1, 0.104, 0.004, 0.004, 60, (2, 2), noise=0.004)
        set_bar(row, bars)
        c.true("a bar under twice the noise widens to it", row.widened and abs(row.bar - 0.008) < 1e-12, f"bar {fmt(row.bar)}, table {fmt(row.table_bar)}")
        row = Row("third", "s", "yaw1.gain", 0.1, 0.104, 0.004, 0.004, 60, (2, 2), noise=0.001)
        set_bar(row, bars)
        c.true("a bar over twice the noise stays the table's", not row.widened and row.bar == row.table_bar)
        # a second Unity run whose gain is 4 % off: noise 0.004, bar 0.008; Bevy 6.5 % off misses the table but not that
        noisy = root / "unity-noise"
        synth_run(noisy, "unity", (60,), levels=("third",), overrides={"third": {"yaw_gain": 0.104}}, only={"look-yaw-step-200"})
        off = root / "bevy-off"
        synth_run(off, "bevy", (60,), levels=("third",), overrides={"third": {"yaw_gain": 0.1065}}, only={"look-yaw-step-200"})
        res = analyze(uni, off, bars, {})
        gain = next(r for r in res["rows"] if r.metric == "yaw1.gain")
        c.true("without the noise run, the table bar fails the gain", gain.verdict == "NEW" and not gain.widened, f"{gain.verdict}, bar {fmt(gain.bar)}")
        res = analyze(uni, off, bars, {}, noisy)
        gain = next(r for r in res["rows"] if r.metric == "yaw1.gain")
        c.true("with it, the gain's bar widens and passes", gain.verdict == "ok" and gain.widened, f"{gain.verdict}, bar {fmt(gain.bar)}, noise {fmt(gain.noise)}")
        md = render_md(res)
        c.true("the report lists the widened bar", "Bars widened by the noise" in md and "| third | look-yaw-step-200 | yaw1.gain |" in md)
        c.true("the report states both clients' sensitivity", "cam_sensitivity 5," in md and "cam_sensitivity {slider 10," in md)

        print("-- pointer sensitivity")
        slider = root / "unity-slider"
        sens = {**UNITY_SENSITIVITY, "horizontal": 0.9, "max_speed": {**UNITY_SENSITIVITY["max_speed"], "third": [0.09, 0.001]}}
        synth_run(slider, "unity", (60,), levels=("third",), overrides={"third": {"yaw_gain": 0.09}}, only={"look-yaw-step-200"}, sensitivity=sens)
        one = root / "bevy-one"
        synth_run(one, "bevy", (60,), levels=("third",), only={"look-yaw-step-200"})
        res = analyze(slider, one, bars, {})
        warn = res["sensitivity"]["warnings"]
        c.true("unity-explorer's slider off 1.0 is warned about", any("horizontal 0.9," in w for w in warn) and any(w.startswith("third: the yaw gain") for w in warn), "; ".join(warn))
        raw = next(r for r in res["rows"] if r.metric == "yaw1.gain")
        gain = next(g for g in res["gains"] if g["key"].endswith("/yaw1.gain"))
        c.true("its raw gain is a miss", raw.verdict == "NEW", f"{fmt(raw.unity)} vs {fmt(raw.bevy)}")
        c.near("the raw gain is reported", gain["unity_raw"], 0.09, 0.001)
        c.near("and normalised to the default", gain["unity"], 0.1, 0.001)
        c.true("normalised, it passes", gain["verdict"] == "ok", gain["verdict"])
        md = render_md(res)
        c.true("the report warns and lists the gains raw and normalised", "> [!WARNING]" in md and "## Gains, raw and normalised" in md)
        low = root / "bevy-low"
        synth_run(low, "bevy", (60,), levels=("third",), overrides={"third": {"yaw_gain": 0.08}}, only={"look-yaw-step-200"}, sensitivity=4.0)
        res = analyze(uni, low, bars, {})
        warn = res["sensitivity"]["warnings"]
        c.true(
            "sliders at 1.0 but the clients' gains set apart is warned about",
            any("x1 of its default in unity-explorer and x0.8 in the Bevy Explorer" in w for w in warn) and not any("sliders" in w for w in warn),
            "; ".join(warn),
        )
        gain = next(g for g in res["gains"] if g["key"].endswith("/yaw1.gain"))
        c.near("Bevy's gain normalised to its default", gain["bevy"], 0.1, 0.001)

        print("-- stray input, left-out traces and a model that does not fit")
        stray = root / "bevy-stray"
        synth_run(stray, "bevy", (60,), levels=("third",), only={"look-yaw-step-200"})
        p = stray / "third" / "bevy" / "look-yaw-step-200__fps60__r1.jsonl"
        lines = [json.loads(x) for x in p.read_text(encoding="utf-8").splitlines()]
        lines[5]["in"]["look"] = [0.0, 40.0]  # a hand on the mouse
        p.write_text("".join(json.dumps(x) + "\n" for x in lines), encoding="utf-8")
        res = analyze(uni, stray, bars, {})
        c.true("pointer motion the scenario did not feed fails the setup", any(x["check"] == "look matches scenario" and not x["pass"] for x in res["setup"]))
        res = analyze(uni, stray, bars, {}, exclude=["third/bevy/*__r1.jsonl"])
        c.true("left out with --exclude, the setup passes", all(x["pass"] for x in res["setup"]) and res["skipped"] == ["third/bevy/look-yaw-step-200__fps60__r1.jsonl"])
        md, ok = check_model(slow, None)
        c.true("traces of another camera fail the model's replay", not ok)

        print("-- setup checks")
        nolook = root / "bevy-nolook"
        synth_run(nolook, "bevy", (60,), levels=("third",), only={"look-yaw-step-200"}, drop_look=True)
        res = analyze(uni, nolook, bars, {})
        c.true("look motion not consumed fails the run", any(x["check"] == "look consumed" and not x["pass"] for x in res["setup"]) and not res["pass"])
        wrong = root / "bevy-wrong-level"
        synth_run(wrong, "bevy", (60,), levels=("first",), only={"look-yaw-step-200"})
        (wrong / "third").mkdir(parents=True, exist_ok=True)
        (wrong / "first" / "bevy").rename(wrong / "third" / "bevy")
        res = analyze(uni, wrong, bars, {})
        c.true("a trace of another level fails the level check", any(x["check"] == "level" and not x["pass"] for x in res["setup"]))
        mism = root / "bevy-mismatch"
        synth_run(mism, "bevy", (60,), levels=("third",), only={"look-yaw-step-200"}, mismatches=3)
        res = analyze(uni, mism, bars, {})
        c.true("input mismatches in the footer's extra fail the run", any(x["check"] == "input mismatch" and not x["pass"] for x in res["setup"]) and not res["pass"])
        md = render_md(analyze(unity, bevy, bars, {}))
        c.true("the report renders", "| level | scenario | metric | Unity | Bevy |" in md)
    print(f"selftest: {c.count - c.failed}/{c.count} pass")
    return 1 if c.failed else 0


def uni_as_bevy(root: Path, uni: Path) -> Path:
    """The unity traces again, as bevy's: an exact copy."""
    out = root / "copy"
    for p in (uni / "third" / "unity").glob("*.jsonl"):
        dst = out / "third" / "bevy" / p.name
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(p.read_text(encoding="utf-8"), encoding="utf-8")
    return out


# --------------------------------------------------------------------------------------------- main


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--unity", type=Path, help="run directory with <level>/unity/*.jsonl")
    ap.add_argument("--bevy", type=Path, help="run directory with <level>/bevy/*.jsonl")
    ap.add_argument("--bars", type=Path, help="bars JSON (../bars.json); without it nothing is judged")
    ap.add_argument("--unity-noise", type=Path, help="a second Unity run of the same scenarios, for the noise")
    ap.add_argument("--misses", type=Path, help='the misses known so far: {"level/scenario/metric": recorded |difference|}')
    ap.add_argument("--write-misses", type=Path, help="write the misses this run would list")
    ap.add_argument("--out", type=Path, help="also write the markdown report here")
    ap.add_argument("--json", action="store_true", help="print JSON instead of markdown")
    ap.add_argument("--strict", action="store_true", help="exit 1 when the run fails")
    ap.add_argument("--exclude", action="append", default=[], metavar="GLOB", help="leave out traces whose <level>/<client>/<file> matches (repeatable)")
    ap.add_argument("--extrapolate", type=lambda v: [int(x) for x in v.split(",") if x], default=[], metavar="FPS,...", help="Bevy at these frame rates from the camera model")
    ap.add_argument("--extrapolate-from", type=int, default=60, metavar="FPS", help="the recorded Bevy frame rate the model starts from (60)")
    ap.add_argument("--check-model", type=Path, metavar="RUN", help="check the Bevy camera model against a run's Bevy traces")
    ap.add_argument("--metrics", type=Path, help="print one trace's metrics and setup checks")
    ap.add_argument("--selftest", action="store_true", help="check the analyzer on synthetic traces")
    a = ap.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if a.selftest:
        return selftest()
    bars = json.loads(a.bars.read_text(encoding="utf-8")) if a.bars else None
    if a.check_model:
        md, ok = check_model(a.check_model, bars, a.exclude)
        if a.out:
            a.out.parent.mkdir(parents=True, exist_ok=True)
            a.out.write_text(md, encoding="utf-8")
        print(md)
        return 1 if a.strict and not ok else 0
    if a.metrics:
        tr = load_trace(a.metrics)
        level = a.metrics.parent.parent.name if a.metrics.parent.parent.name in LEVELS else None
        print(json.dumps({"metrics": trace_metrics(tr), "setup": setup_checks(tr, level)}, indent=1))
        return 0
    if not a.unity or not a.bevy:
        ap.error("--unity and --bevy are needed (or --selftest, --metrics, --check-model)")
    listed = json.loads(a.misses.read_text(encoding="utf-8")) if a.misses else {}
    res = analyze(a.unity, a.bevy, bars, listed, a.unity_noise, a.exclude, a.extrapolate, a.extrapolate_from)
    for w in res["sensitivity"]["warnings"]:
        print(f"WARNING: sensitivity: {w}", file=sys.stderr)
    md = render_md(res)
    if a.out:
        a.out.parent.mkdir(parents=True, exist_ok=True)
        a.out.write_text(md, encoding="utf-8")
    if a.write_misses:
        a.write_misses.write_text(json.dumps(misses_of(res["rows"]), indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(to_json(res), indent=1, default=str) if a.json else md)
    return 1 if a.strict and not res["pass"] else 0


if __name__ == "__main__":
    sys.exit(main())
