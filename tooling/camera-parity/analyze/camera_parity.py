#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Camera parity between the unity-explorer and Bevy traces of the camera scenarios.

  uv run camera_parity.py --unity <run> --bevy <run> [--bars ../bars.json] [--unity-noise <run>]
                          [--misses misses.json] [--write-misses misses.json] [--out report.md]
                          [--json] [--strict]
  uv run camera_parity.py --metrics <trace.jsonl>     one trace's metrics, as JSON
  uv run camera_parity.py --selftest                  synthetic traces from both camera models

A run directory holds `<level>/<client>/<scenario>__fps<N>__r<k>.jsonl`, level `first`, `third` or
`drone` (the drivers in `../bevy` and `../unity` write that layout). The format is
`../trace-format.md`.

Per trace it measures, from `extra.cam` and `in.look` (pointer motion, y up positive). Angles are
the rendered view's, `extra.cam.yaw` and `extra.cam.pitch`, never the axis values of
unity-explorer's `extra.cam.axis` or Bevy's `extra.cam.aim`, so an orbit's pitch compares in
degrees of view on both sides:
- each look segment (a run of frames with pointer motion on one axis; `yaw1`, `yaw2`, `pitch1`...):
  `gain` (degrees per pointer unit at the steady speed), `dir` (+1 when the angle moves with the
  motion's sign), `t99_in` (from the motion's start until the speed reaches 99 % of its steady
  value), `t99_out` (from its end until the speed falls to 1 %), `coast` (degrees turned after it
  ends). A pitch segment that runs into the end of the range instead has `limit` (the pitch it
  stops at), `brake_zone` (degrees from the limit where the speed starts dropping), `brake_s` (the
  time from there to the limit) and `brake_ratio` (the mean speed over that stretch as a share of
  the steady speed);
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
under 75 % of its target, look motion not consumed) fails the run too.
"""

from __future__ import annotations

import argparse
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


def trace_metrics(tr: Trace) -> dict:
    out = {}
    if tr.scenario.startswith("look-"):
        out.update(look_metrics(tr.frames))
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


def analyze(unity_run: Path, bevy_run: Path, bars: dict | None, listed: dict, unity_noise_run: Path | None = None):
    setup, headers = [], {"unity": set(), "bevy": set()}
    metrics: dict = {"unity": {}, "bevy": {}, "noise": {}}
    sources = [("unity", "unity", unity_run, ""), ("bevy", "bevy", bevy_run, "")]
    if unity_noise_run is not None:
        sources.append(("noise", "unity", unity_noise_run, "noise run: "))
    for slot, client, run, label in sources:
        for (level, scenario, fps), paths in find_traces(run, client).items():
            for p in paths:
                tr = load_trace(p)
                for name, ok, detail in setup_checks(tr, level):
                    setup.append({"trace": f"{label}{level}/{client}/{p.name}", "check": name, "pass": ok, "detail": detail})
                metrics[slot].setdefault((level, scenario, fps), []).append(trace_metrics(tr))
                headers[client].add(json.dumps({k: tr.run_info(k) for k in RUN_INFO}, sort_keys=True))
    rows = compare(metrics["unity"], metrics["bevy"], metrics["noise"])
    unpaired = sorted(f"{lv}/{sc}@{fps}" for (lv, sc, fps) in set(metrics["unity"]) ^ set(metrics["bevy"]))
    if bars is not None:
        for row in rows:
            set_bar(row, bars)
    rows = worst_per_metric(rows)
    if bars is not None:
        for row in rows:
            judge(row, bars, listed)
    setup_ok = all(c["pass"] for c in setup)
    verdict_ok = not any(r.verdict in FAILING for r in rows)
    return {
        "setup": setup,
        "rows": rows,
        "unpaired": unpaired,
        "headers": {k: [json.loads(h) for h in sorted(v)] for k, v in headers.items()},
        "judged": bars is not None,
        "noise_factor": (bars or {}).get("noise_factor", 2.0),
        "noise_rows": sum(1 for r in rows if r.noise is not None),
        "widened": [r.key for r in rows if r.widened],
        "pass": setup_ok and verdict_ok,
        "stale_listed": sorted(set(listed) - {r.key for r in rows}),
    }


def render_md(res) -> str:
    out = ["# Camera parity", ""]
    for client in CLIENTS:
        for h in res["headers"][client]:
            info = {**h, "cam_sensitivity": sensitivity_text(h.get("cam_sensitivity"))}
            out.append(f"- {client}: " + ", ".join(f"{k} {'null' if v is None else v}" for k, v in info.items()))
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
        out.append(
            f"| {r.level} | {r.scenario} | {r.metric} | {fmt(r.unity)} | {fmt(r.bevy)} | {fmt(r.delta)} | {fmt(r.noise)} | {bar} | {r.fps} | {r.verdict or '-'} |"
        )
    if res["stale_listed"]:
        out += ["", "Listed misses with no row in this run: " + ", ".join(res["stale_listed"])]
    out += ["", ("PASS" if res["pass"] else "FAIL") + ("" if res["judged"] else " (setup only: no bars given)")]
    return "\n".join(out) + "\n"


def to_json(res):
    rows = [{**r.__dict__, "key": r.key, "widened": r.widened, "value": None if math.isnan(r.value) else r.value} for r in res["rows"]]
    return {**res, "rows": rows}


def misses_of(rows):
    return {r.key: (None if math.isnan(r.value) else r4(r.value)) for r in rows if missed(r)}


# --------------------------------------------------------------------------- reference camera models
#
# The selftest writes traces from two models of the same camera and checks that the analyzer reads
# back the numbers the models are built from, and that its verdicts move as they should.
# - the "unity" model updates each input axis once per frame: the axis's speed is pointer motion
#   per frame times its gain, eased towards the input over the acceleration or deceleration time
#   (the time the gap takes to close to 1 %), slowed into an end over the last tenth of a bounded
#   range, and added to the value once per frame. The orbit's vertical axis runs 0..1 over a half
#   turn of pitch.
# - the "bevy" model keeps the speed per second and turns by speed x dt, as the Bevy camera does.
# Both widen the field of view while running with the glider closed: by up to 15 degrees in
# proportion to the speed (full at 10 m/s), 15 degrees a second up and 20 down; the drone keeps 70.

LN_RESIDUAL = -4.605170186
EPS = 1e-4
# level: (yaw gain deg/unit, yaw accel, yaw decel), (pitch gain, pitch accel, pitch decel, orbit)
LEVEL_AXES = {
    "first": ((0.1, 0.1, 0.03), (0.1, 0.1, 0.03, False)),
    "third": ((0.1, 0.1, 0.15), (0.001, 0.0, 0.066, True)),
    "drone": ((0.1, 0.1, 0.2), (0.001, 0.1, 0.1, True)),
}
FIRST_PITCH_LIMIT = 89.0


def damp(gap, time, dt):
    if time < EPS or abs(gap) < EPS:
        return gap
    if dt < EPS:
        return 0.0
    return gap * (1 - math.exp(LN_RESIDUAL / time * dt))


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
    def __init__(self, client, level, yaw0, overrides=None):
        (yg, ya, yd), (pg, pa, pd, orbit) = LEVEL_AXES[level]
        o = overrides or {}
        yg, yd = o.get("yaw_gain", yg), o.get("yaw_decel", yd)
        self.client, self.level, self.orbit = client, level, orbit
        if client == "unity":
            self.yaw = PerFrameAxis(yg, ya, yd, value=yaw0)
            self.pitch = PerFrameAxis(pg, pa, pd, 0.0, 1.0, 0.5) if orbit else PerFrameAxis(pg, pa, pd, -FIRST_PITCH_LIMIT, FIRST_PITCH_LIMIT)
        else:
            self.yaw = PerSecondAxis(math.radians(yg), ya, yd, value=math.radians(yaw0))
            pg_rad = pg * math.pi if orbit else math.radians(pg)
            limit = math.pi / 2 if orbit else math.radians(FIRST_PITCH_LIMIT)
            self.pitch = PerSecondAxis(pg_rad, pa, pd, limit)
        self.additive = 0.0

    def turn(self, dx, dy, dt):
        # pointer right turns clockwise (yaw up); pointer up (dy > 0) looks up (pitch up)
        self.yaw.update(dx, dt)
        self.pitch.update(dy, dt)

    def angles(self):
        if self.client == "unity":
            yaw = self.yaw.value
            pitch = (self.pitch.value - 0.5) * 180.0 if self.orbit else self.pitch.value
        else:
            yaw, pitch = math.degrees(self.yaw.value), math.degrees(self.pitch.value)
        yaw = (yaw + 180.0) % 360.0 - 180.0
        return (180.0 if yaw == -180.0 else yaw), pitch

    def fov(self, run, speed, dt):
        if run:
            target = 15.0 * min(max(speed / 10.0, 0.0), 1.0)
            step = 15.0 * dt
        else:
            target, step = 0.0, 20.0 * dt
        self.additive += max(-step, min(step, target - self.additive))
        return 70.0 if self.level == "drone" else 60.0 + self.additive


def keys_at(events, t):
    held = {"fwd": 0, "right": 0, "walk": False, "sprint": False, "jump": False}
    for ev in events:
        if ev["t"] <= t + 1e-4:
            held = {k: ev.get(k, False if k in ("walk", "sprint", "jump") else 0) for k in held}
    return held


# the shape unity-explorer's recorder writes, with made-up numbers
UNITY_SENSITIVITY = {"slider": 10.0, "horizontal": None, "vertical": None, "max_speed": {"first": [0.25, 0.25], "third": [0.25, 0.0625], "drone": [0.5, 0.0625]}}


def synth_trace(path: Path, scenario: dict, client: str, level: str, fps: int, *, jitter=0.0, seed=1, overrides=None, drop_look=False, mismatches=0):
    rng = random.Random(seed)
    model = CameraModel(client, level, scenario.get("camera_yaw", 0.0), overrides)
    jumped = any("jump" in ev for ev in scenario["events"])
    frames, t, speed, held_jump = [], 0.0, 0.0, 0.0
    base_dt = 1.0 / fps
    n = round(scenario["duration"] * fps)
    for i in range(n + 1):
        dt = base_dt * (1 + jitter * (2 * rng.random() - 1)) if i else base_dt
        t = t + dt if i else 0.0
        look = [0.0, 0.0]
        for seg in scenario.get("look", []):
            overlap = max(0.0, min(t, seg["t1"]) - max(t - dt, seg["t0"]))
            look[0] += seg["dx_per_s"] * overlap
            look[1] += seg["dy_per_s"] * overlap
        k = keys_at(scenario["events"], t)
        moving = bool(k["fwd"] or k["right"])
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
            keys["look"] = [round(look[0], 6), round(look[1], 6)]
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
            c["axis"] = {"x": {"value": model.yaw.value, "speed": model.yaw.speed}, "y": {"value": model.pitch.value, "speed": model.pitch.speed}}
        frames.append(
            {
                "type": "frame",
                "i": i,
                "t": round(t, 6),
                "dt": round(dt, 6),
                "in": keys,
                "pos": [0.0, 0.0, 0.0],
                "vel": None,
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
            "cam_sensitivity": 5.0 if client == "bevy" else UNITY_SENSITIVITY,
            "cam_smoothing": "Smoothed" if client == "bevy" else None,
        },
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        footer = {"type": "footer", "frames": len(frames), "dropped": 0, "extra": {"input_mismatch_frames": mismatches}}
        f.writelines(json.dumps(row) + "\n" for row in [header, *frames, footer])


def load_scenarios():
    out = {}
    for kind in ("look", "fov"):
        for p in sorted((SCENARIOS / kind).glob("*.json")):
            s = json.loads(p.read_text(encoding="utf-8"))
            out[s["id"]] = (kind, s)
    return out


def synth_run(root: Path, client: str, fps_list, *, levels=LEVELS, overrides=None, jitter=0.0, only=None, drop_look=False, mismatches=0, seed=0):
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
                    )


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
                want = 0.18 if orbit else pg
                c.near(f"{client} {level} pitch gain", p.get("pitch1.gain"), want, 0.002)
                c.near(f"{client} {level} pitch t99_out", p.get("pitch2.t99_out"), pitch_decel, frame)
                c.true(f"{client} {level} pitch dir (pointer up looks up)", p.get("pitch1.dir") == 1.0 and p.get("pitch2.dir") == 1.0)
                e = m(run, client, level, "look-pitch-end")
                top = 90.0 if orbit else FIRST_PITCH_LIMIT
                c.near(f"{client} {level} pitch upper limit", e.get("pitch1.limit"), top, 0.01)
                c.near(f"{client} {level} pitch lower limit", e.get("pitch2.limit"), -top, 0.01)
                # at this pace the per-frame model's third-person orbit hardly brakes (see below)
                if client == "bevy" or level != "third":
                    c.true(
                        f"{client} {level} pitch brakes into the end",
                        (e.get("pitch1.brake_ratio") or 1) < 0.95 and (e.get("pitch1.brake_s") or 0) > 0,
                        f"ratio {e.get('pitch1.brake_ratio')}, {e.get('pitch1.brake_s')} s over {e.get('pitch1.brake_zone')} deg",
                    )
        k = 1 - math.exp(LN_RESIDUAL / 0.066 * frame)
        c.near("bevy third pitch brake ratio (no ease in)", m(bevy, "bevy", "third", "look-pitch-end").get("pitch1.brake_ratio"), k, 0.05)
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
            r = next((r for r in res["rows"] if r.key == f"{level}/look-pitch-end/pitch1.brake_zone"), None)
            c.true(
                f"{level}: the braking into the end differs and is reported",
                r is not None and r.verdict == "NEW",
                f"over {fmt(r.unity)} deg vs {fmt(r.bevy)} deg at {r.fps} fps" if r else "no row",
            )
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
            c.near(f"{client} jittered pitch gain", j.get("pitch1.gain"), 0.18, 0.004)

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
    ap.add_argument("--metrics", type=Path, help="print one trace's metrics and setup checks")
    ap.add_argument("--selftest", action="store_true", help="check the analyzer on synthetic traces")
    a = ap.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if a.selftest:
        return selftest()
    if a.metrics:
        tr = load_trace(a.metrics)
        level = a.metrics.parent.parent.name if a.metrics.parent.parent.name in LEVELS else None
        print(json.dumps({"metrics": trace_metrics(tr), "setup": setup_checks(tr, level)}, indent=1))
        return 0
    if not a.unity or not a.bevy:
        ap.error("--unity and --bevy are needed (or --selftest, --metrics)")
    bars = json.loads(a.bars.read_text(encoding="utf-8")) if a.bars else None
    listed = json.loads(a.misses.read_text(encoding="utf-8")) if a.misses else {}
    res = analyze(a.unity, a.bevy, bars, listed, a.unity_noise)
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
