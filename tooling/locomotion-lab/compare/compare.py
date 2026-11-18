# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2", "matplotlib>=3.9"]
# ///
"""Locomotion trace comparison Unity <-> Bevy (+ numerical simulation as a third series). Kata dmax.

  uv run compare.py --suite suites/core/base \
      --series unity=../traces/core/unity-fixeddt/unity \
      --series bevy=../traces/core/bevy-fixeddt \
      [--series unity-kbd=../traces/unity-kbd-fixeddt/unity ...] [--no-sim] [--fps 30,60,144] \
      --out report/core

The first --series is the reference (Unity), the second the candidate (Bevy); more series are shown
in tables and plots but not judged. A series may list several dirs separated by ','. Traces are matched
by (scenario id, fps target, repeat); repeats from different dirs of one series are kept apart.
Scenarios come from --suite (dirs or files, ','-separated); traces of unknown scenarios are skipped.

Outputs in --out: report.html (single file, images inline), summary.md, metrics.csv (one row per run),
groups.csv (per scenario x fps x series: mean, spread, n).
"""
import argparse
import base64
import csv
import importlib.util
import io
import json
import math
import statistics
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from html import escape
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

HERE = Path(__file__).resolve().parent
SIM_PATH = HERE.parent / "research" / "sim_models.py"
MOVING = 0.05      # m/s: slower counts as stopped
EPS_T = 1e-4       # a frame this close before an event's t has reached it (trace-format.md)
GAIT_OF = lambda e: "walk" if e.get("walk") else ("run" if e.get("sprint") else "jog")  # noqa: E731

# categorical slots (dataviz reference palette, light): fixed order, never cycled
PALETTE = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"]
SIM_OF = {"sim-unity": 0, "sim-bevy": 1}  # sim series wear their client's hue, dashed

METRICS = [
    # key, label, unit, kind (t = time, d = distance, v = speed, r = ratio, f = frames)
    ("first_move_frames", "задержка первого движения", "кадр", "f"),
    ("t90_s", "время до 90% скорости (с места)", "с", "t"),
    ("plateau_mps", "установившаяся скорость", "м/с", "v"),
    ("peak_mps", "пиковая скорость", "м/с", "v"),
    ("hold_dist_m", "путь до последнего отпускания", "м", "d"),
    ("stop_time_s", "время остановки", "с", "t"),
    ("stop_dist_m", "путь остановки", "м", "d"),
    ("chg_dip", "провал скорости при смене направления (1−vmin/v)", "доля", "r"),
    ("chg_dip_s", "время ниже 50% скорости при смене", "с", "t"),
    ("chg_recover_s", "восстановление до 90% по новому направлению", "с", "t"),
    ("chg_overshoot_m", "вынос в сторону старого направления после смены", "м", "d"),
    ("yaw_resp_s", "поворот модели: до ±10° от цели", "с", "t"),
    ("traj_max_dev_m", "макс. отклонение траектории от эталона", "м", "d"),
    ("end_dev_m", "отклонение конечной точки от эталона", "м", "d"),
]
MKEYS = [m[0] for m in METRICS]
MLABEL = {m[0]: m[1] for m in METRICS}
MUNIT = {m[0]: m[2] for m in METRICS}

# Proposed tolerances for |Bevy - Unity| per (scenario, fps), on means over repeats. Each is the max of its
# parts: abs (metric units), rel (share of the reference value), t = (s, frames): a time window, for
# distances multiplied by the reference's peak speed. Rationale: Unity itself is quantised by the 50 Hz physics
# tick (20 ms) and by the frame; an input lands at a random tick/frame phase, so its own repeats differ by up to
# ~1 tick + 1 frame of time, or that window x speed of distance. The report checks Unity against itself.
TICK = 0.02
TOL = {
    "first_move_frames": {"t": (TICK, 1)},
    "t90_s": {"t": (TICK, 1), "rel": 0.10},
    "plateau_mps": {"rel": 0.02},
    "peak_mps": {"rel": 0.03},
    "hold_dist_m": {"rel": 0.03, "vt": (TICK, 1)},
    "stop_time_s": {"t": (TICK, 1)},
    "stop_dist_m": {"abs": 0.05, "vt": (TICK, 1)},
    "chg_dip": {"abs": 0.10},
    "chg_dip_s": {"t": (TICK, 1)},
    "chg_recover_s": {"t": (TICK, 2)},
    "chg_overshoot_m": {"abs": 0.05, "vt": (TICK, 1)},
    "yaw_resp_s": {"t": (0.03, 2)},
    "traj_max_dev_m": {"abs": 0.10, "rel": 0.03, "vt": (TICK, 1)},
    "end_dev_m": {"abs": 0.10, "rel": 0.03, "vt": (TICK, 1)},
}


def tol_value(key, ref, fps, vref=0.0):
    rule, parts = TOL[key], [0.0]
    if "abs" in rule:
        parts.append(rule["abs"])
    if "rel" in rule:
        parts.append(rule["rel"] * abs(ref))
    if "t" in rule:
        w = rule["t"][0] + rule["t"][1] / fps
        parts.append(w * fps if key.endswith("_frames") else w)
    if "vt" in rule:
        parts.append(abs(vref) * (rule["vt"][0] + rule["vt"][1] / fps))
    return max(parts)


def tol_text(key):
    rule, u, parts = TOL[key], MUNIT[key], []
    if "abs" in rule:
        parts.append(f"{rule['abs']:g} {u}")
    if "rel" in rule:
        parts.append(f"{rule['rel'] * 100:g}%" + (" пути" if key in ("traj_max_dev_m", "end_dev_m") else ""))
    if "t" in rule:
        parts.append(f"{rule['t'][0] * 1000:g} мс + {rule['t'][1]} кадр")
    if "vt" in rule:
        parts.append(f"v×({rule['vt'][0] * 1000:g} мс + {rule['vt'][1]} кадр)")
    return "±" + (parts[0] if len(parts) == 1 else "max(" + ", ".join(parts) + ")")


# ------------------------------------------------------------------ data
@dataclass
class Trace:
    series: str
    source: str
    scenario: str
    fps: int
    repeat: str
    t: np.ndarray
    dt: np.ndarray
    pos: np.ndarray          # (n, 2): x east, z north, relative to the start
    yaw: np.ndarray
    header: dict = field(default_factory=dict)
    footer: dict = field(default_factory=dict)
    m: dict = field(default_factory=dict)
    changes: list = field(default_factory=list)

    @property
    def speed(self):
        return np.hypot(*self.vel.T)

    @property
    def vel(self):
        prev = np.vstack([[0.0, 0.0], self.pos[:-1]])
        d = np.where(self.dt > 1e-6, self.dt, np.nan)[:, None]
        v = (self.pos - prev) / d
        return np.nan_to_num(v)


def load_trace(path, series):
    lines = [json.loads(x) for x in Path(path).read_text(encoding="utf-8").splitlines() if x.strip()]
    header = lines[0]
    footer = lines[-1] if lines[-1].get("type") == "footer" else {}
    frames = [x for x in lines if x.get("type") == "frame"]
    if not frames:
        return None
    ex = header.get("extra", {})
    # Unity frame 0 is before any movement; Bevy writes the position the run started from
    p0 = ex.get("start_pos") or frames[0]["pos"]
    return Trace(
        series=series, source=str(path), scenario=header["scenario"], fps=int(header["fps_target"]),
        repeat=f"{Path(path).parent.name}:{ex.get('repeat', Path(path).stem.rsplit('__r', 1)[-1])}",
        t=np.array([f["t"] for f in frames], float), dt=np.array([f["dt"] for f in frames], float),
        pos=np.array([[f["pos"][0] - p0[0], f["pos"][2] - p0[2]] for f in frames], float),
        yaw=np.array([f.get("yaw_avatar") or 0.0 for f in frames], float),
        header=header, footer=footer,
    )


def load_suite(spec):
    out = {}
    for p in spec.split(","):
        p = Path(p)
        files = sorted(p.glob("*.json")) if p.is_dir() else [p]
        for f in files:
            data = json.loads(f.read_text(encoding="utf-8"))
            for s in data if isinstance(data, list) else [data]:
                out.setdefault(s["id"], s)
    return out


@dataclass
class Seg:
    t0: float
    t1: float
    d: tuple | None   # unit (x, z) or None when no key is held
    gait: str
    key: tuple


def segments(sc):
    evs = sc["events"]
    segs = []
    for i, e in enumerate(evs):
        t1 = evs[i + 1]["t"] if i + 1 < len(evs) else sc["duration"]
        f, r = e.get("fwd", 0), e.get("right", 0)
        n = math.hypot(f, r)
        segs.append(Seg(e["t"], t1, (r / n, f / n) if n else None, GAIT_OF(e), (f, r, GAIT_OF(e))))
    return segs


def first_frame_at(t, te):
    i = int(np.searchsorted(t, te - EPS_T))
    return min(i, len(t) - 1)


def wrap(a):
    return (a + 180.0) % 360.0 - 180.0


def yaw_of(d):
    return math.degrees(math.atan2(d[0], d[1]))


# ------------------------------------------------------------------ per-run metrics
def run_metrics(tr: Trace, sc):
    t, pos, yaw = tr.t, tr.pos, tr.yaw
    spd = tr.speed
    vel = tr.vel
    fps = tr.fps
    segs = segments(sc)
    m = {}
    moving = [s for s in segs if s.d is not None]
    if not moving:
        tr.m = m
        return
    first = moving[0]
    i0 = first_frame_at(t, first.t0)
    mv = np.nonzero(np.hypot(*pos.T) > 1e-3)[0]
    mv = mv[mv >= i0]
    m["first_move_frames"] = round((t[mv[0]] - first.t0) * fps, 2) if len(mv) else None
    # start from rest: the first segment, when long enough to settle
    if first.t1 - first.t0 >= 1.0 - 1e-9 and first is segs[0]:
        a, b = first_frame_at(t, first.t1 - 0.3), first_frame_at(t, first.t1)
        vref = float(np.median(spd[a:b])) if b > a else float("nan")
        m["plateau_mps"] = round(vref, 4)
        hit = np.nonzero(spd[i0:b] >= 0.9 * vref)[0]
        m["t90_s"] = round(t[i0 + hit[0]] - first.t0, 4) if len(hit) else None
    m["peak_mps"] = round(float(spd.max()), 4)
    # final release: the last event that holds no key
    last = segs[-1]
    if last.d is None:
        r = first_frame_at(t, last.t0)
        seglen = np.hypot(*np.diff(pos, axis=0).T)
        m["hold_dist_m"] = round(float(np.hypot(*pos[0]) + seglen[: max(r - 1, 0)].sum()), 4)
        after = np.nonzero(spd[r:] > MOVING)[0]
        m["stop_time_s"] = round(float(t[r + after[-1]] - t[r]), 4) if len(after) else 0.0
        m["stop_dist_m"] = round(float(seglen[max(r - 1, 0):].sum()), 4)
    # direction changes: a key press whose direction differs from the last moving one, within 0.3 s of it
    changes = []
    last_mov = None
    for s in segs:
        if s.d is None:
            continue
        if last_mov is not None and s.t0 - last_mov.t1 <= 0.3 + 1e-9:
            ang = math.degrees(math.acos(max(-1, min(1, s.d[0] * last_mov.d[0] + s.d[1] * last_mov.d[1]))))
            if ang > 30:
                ie = first_frame_at(t, s.t0)
                ib = max(ie - 1, 0)
                # speed before the change: at the last frame of the old input
                ip = max(first_frame_at(t, last_mov.t1) - 1, 0)
                vpre = float(spd[ip])
                we = first_frame_at(t, s.t0 + 0.8)
                c = {"t": s.t0, "angle": int(round(ang / 45) * 45), "vpre": vpre}
                if vpre > 0.3 and we > ie:
                    vmin = float(spd[ie:we + 1].min())
                    c["chg_dip"] = round(min(1.0, max(0.0, 1 - vmin / vpre)), 4)  # 0 = no dip
                    c["chg_dip_s"] = round(float(tr.dt[ie:we + 1][spd[ie:we + 1] < 0.5 * vpre].sum()), 4)
                    # overshoot: drift towards the old direction's part that the new one does not share
                    # (= along the old direction for 90 and 180 deg), until the new key is released
                    o, nd = np.array(last_mov.d), np.array(s.d)
                    u = o - (o @ nd) * nd
                    u = o if np.hypot(*u) < 1e-6 else u / np.hypot(*u)
                    we2 = first_frame_at(t, s.t1)
                    drift = (pos[ie:max(we2, ie + 1)] - pos[ib]) @ u
                    c["chg_overshoot_m"] = round(max(0.0, float(drift.max())), 4)
                if s.t1 - s.t0 >= 1.0 - 1e-9:
                    a, b = first_frame_at(t, s.t1 - 0.3), first_frame_at(t, s.t1)
                    vnew = float(np.median(vel[a:b] @ np.array(s.d))) if b > a else float("nan")
                    hit = np.nonzero(vel[ie:b] @ np.array(s.d) >= 0.9 * vnew)[0]
                    if vnew > 0.3 and len(hit):
                        c["chg_recover_s"] = round(float(t[ie + hit[0]] - s.t0), 4)
                changes.append(c)
        last_mov = s
    tr.changes = changes
    if changes:
        c0 = changes[0]
        m["chg_angle"] = c0["angle"]
        for k in ["chg_dip", "chg_dip_s", "chg_recover_s", "chg_overshoot_m"]:
            if k in c0:
                m[k] = c0[k]
    # model yaw: the first held segment whose target differs from the current yaw by > 20 deg
    for s in moving:
        if s.t1 - s.t0 < 0.5 - 1e-9:
            continue
        ie = first_frame_at(t, s.t0)
        tgt = yaw_of(s.d)
        if abs(wrap(yaw[max(ie - 1, 0)] - tgt)) <= 20:
            continue
        b = first_frame_at(t, s.t1)
        hit = np.nonzero(np.abs(wrap(yaw[ie:b + 1] - tgt)) < 10)[0]
        m["yaw_resp_s"] = round(float(t[ie + hit[0]] - s.t0), 4) if len(hit) else None
        m["yaw_angle"] = int(round(abs(wrap(yaw[max(ie - 1, 0)] - tgt)) / 45) * 45)
        break
    ex = tr.footer.get("extra", {})
    n = len(t)
    m["fps_measured"] = round((n - 1) / t[-1], 1) if t[-1] > 0 else None
    m["dropped"] = tr.footer.get("dropped")
    m["mismatch"] = ex.get("input_mismatch_frames")
    if "scene_tick_frames" in ex:
        m["scene_tick_share"] = round(ex["scene_tick_frames"] / n, 3)
    tr.m = m


# ------------------------------------------------------------------ simulation
def load_sim():
    spec = importlib.util.spec_from_file_location("sim_models", SIM_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def sim_traces(sim, sc, fps):
    evs = sc["events"]

    def inp(t):
        e = None
        for x in evs:
            if x["t"] <= t + EPS_T:
                e = x
        if e is None:
            return (0, 0, "jog")
        return (e.get("fwd", 0), e.get("right", 0), GAIT_OF(e))

    out = []
    for label, frames in (("sim-unity", sim.unity_run(inp, fps, sc["duration"])),
                          ("sim-bevy", sim.ms_run(inp, fps, sc["duration"], 1, 0))):
        t = np.array([f[0] for f in frames])
        out.append(Trace(series=label, source="sim", scenario=sc["id"], fps=fps, repeat="sim:1", t=t,
                         dt=np.r_[1.0 / fps, np.diff(t)], pos=np.array([f[1] for f in frames]),
                         yaw=np.array([wrap(f[2]) for f in frames])))
    return out


# ------------------------------------------------------------------ aggregation
def resample(tr, grid):
    return np.column_stack([np.interp(grid, tr.t, tr.pos[:, 0]), np.interp(grid, tr.t, tr.pos[:, 1])])


def mean_curve(trs, grid):
    return np.mean([resample(x, grid) for x in trs], axis=0)


def stat(vals):
    v = [x for x in vals if isinstance(x, (int, float)) and not (isinstance(x, float) and math.isnan(x))]
    if not v:
        return None
    return {"mean": statistics.fmean(v), "spread": max(v) - min(v), "n": len(v)}


def pct(vals, q):
    v = sorted(x for x in vals if x is not None and not math.isnan(x))
    if not v:
        return None
    k = (len(v) - 1) * q
    lo, hi = math.floor(k), math.ceil(k)
    return v[lo] + (v[hi] - v[lo]) * (k - lo)


# ------------------------------------------------------------------ plotting helpers
def series_style(name, order):
    if name in SIM_OF:
        return dict(color=PALETTE[SIM_OF[name]], ls=(0, (4, 2)), lw=1.4, alpha=0.95)
    return dict(color=PALETTE[order.index(name) % len(PALETTE)], ls="-", lw=1.3, alpha=0.75)


def fig_png(fig):
    buf = io.BytesIO()
    fig.savefig(buf, format="png", dpi=72, bbox_inches="tight")
    plt.close(fig)
    return base64.b64encode(buf.getvalue()).decode()


def style_ax(ax):
    ax.grid(True, color="#e6e5e0", lw=0.6)
    ax.set_axisbelow(True)
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    for s in ("left", "bottom"):
        ax.spines[s].set_color("#9b9a95")
    ax.tick_params(colors="#52514e", labelsize=8)


def scenario_figure(sc, by_fps, order, fps_list):
    """rows: speed(t), position (one axis vs t if the run is 1-D, else top-down path), avatar yaw(t, unwrapped);
    columns: fps. Shared axes per row."""
    fig, axes = plt.subplots(3, len(fps_list), figsize=(4.1 * len(fps_list), 8.4), squeeze=False)
    evts = [e["t"] for e in sc["events"]]
    xs_used = any(e.get("right") for e in sc["events"])
    zs_used = any(e.get("fwd") for e in sc["events"])
    path2d = xs_used and zs_used
    axis = 0 if xs_used else 1
    handles = {}
    for c, fps in enumerate(fps_list):
        trs = by_fps.get(fps, {})
        for name in list(dict.fromkeys([*order, "sim-unity", "sim-bevy"])):
            for tr in trs.get(name, []):
                st = series_style(name, order)
                h, = axes[0][c].plot(tr.t, tr.speed, **st, label=name)
                if path2d:
                    axes[1][c].plot(tr.pos[:, 0], tr.pos[:, 1], **st)
                else:
                    axes[1][c].plot(tr.t, tr.pos[:, axis], **st)
                axes[2][c].plot(tr.t, np.degrees(np.unwrap(np.radians(tr.yaw))), **st)
                handles.setdefault(name, h)
        for r in ((0, 2) if path2d else (0, 1, 2)):
            for te in evts:
                axes[r][c].axvline(te, color="#c3c2b7", lw=0.8, zorder=0)
        axes[0][c].set_title(f"{fps} fps", fontsize=10, color="#0b0b0b")
        if path2d:
            axes[1][c].plot([0], [0], marker="o", ms=4, color="#52514e")
    pos_lab = ("z (север), м", "x (восток), м") if path2d else (("x (восток), м" if axis == 0 else "z (север), м"), "t, с")
    for r, (yl, xl) in enumerate([("скорость, м/с", "t, с"), pos_lab, ("yaw модели, ° (развёрнут)", "t, с")]):
        for c in range(len(fps_list)):
            style_ax(axes[r][c])
            axes[r][c].set_xlabel(xl, fontsize=8, color="#52514e")
        axes[r][0].set_ylabel(yl, fontsize=9, color="#52514e")
        if r == 1 and path2d:
            continue
        # shared limits across fps columns
        ys = [axes[r][c].get_ylim() for c in range(len(fps_list))]
        xs = [axes[r][c].get_xlim() for c in range(len(fps_list))]
        for c in range(len(fps_list)):
            axes[r][c].set_ylim(min(y[0] for y in ys), max(y[1] for y in ys))
            axes[r][c].set_xlim(min(x[0] for x in xs), max(x[1] for x in xs))
    if path2d:
        # top-down path: one square window for all columns, equal scale
        xs = [axes[1][c].get_xlim() for c in range(len(fps_list))]
        ys = [axes[1][c].get_ylim() for c in range(len(fps_list))]
        x0, x1 = min(x[0] for x in xs), max(x[1] for x in xs)
        y0, y1 = min(y[0] for y in ys), max(y[1] for y in ys)
        span = max(x1 - x0, y1 - y0, 0.5)
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        for c in range(len(fps_list)):
            axes[1][c].set_xlim(cx - span / 2, cx + span / 2)
            axes[1][c].set_ylim(cy - span / 2, cy + span / 2)
            axes[1][c].set_aspect("equal", adjustable="box")
    fig.legend(handles.values(), handles.keys(), loc="upper center", ncol=len(handles), frameon=False,
               fontsize=9, bbox_to_anchor=(0.5, 1.02))
    fig.suptitle(sc["id"], y=1.05, fontsize=11, color="#0b0b0b")
    fig.tight_layout()
    return fig_png(fig)


# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--suite", required=True)
    ap.add_argument("--series", action="append", default=[], help="label=dir[,dir...]")
    ap.add_argument("--sim-only", action="store_true",
                    help="no traces: sim-unity is the reference and sim-bevy the candidate, for every suite scenario")
    ap.add_argument("--out", required=True)
    ap.add_argument("--fps", default="30,60,144")
    ap.add_argument("--no-sim", action="store_true")
    ap.add_argument("--no-plots", action="store_true")
    ap.add_argument("--title", default="")
    ap.add_argument("--notes", help="HTML fragment (file) shown at the top of the report: findings in words")
    a = ap.parse_args()
    fps_list = [int(x) for x in a.fps.split(",")]
    suite = load_suite(a.suite)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)

    order, traces, skipped = [], [], defaultdict(int)
    series_dirs = {}
    for spec in a.series:
        name, dirs = spec.split("=", 1)
        order.append(name)
        series_dirs[name] = dirs.split(",")
        for d in dirs.split(","):
            for f in sorted(Path(d).glob("*.jsonl")):
                tr = load_trace(f, name)
                if tr is None or tr.scenario not in suite or tr.fps not in fps_list:
                    skipped[name] += 1
                    continue
                traces.append(tr)
    if a.sim_only:
        order, present = ["sim-unity", "sim-bevy"], sorted(suite)
        series_dirs = {n: ["research/sim_models.py"] for n in order}
    else:
        present = sorted({tr.scenario for tr in traces})
    ref, cand = order[0], order[1] if len(order) > 1 else None
    if not a.no_sim or a.sim_only:
        sim = load_sim()
        for sid in present:
            for fps in fps_list:
                traces += sim_traces(sim, suite[sid], fps)
    for tr in traces:
        run_metrics(tr, suite[tr.scenario])
    if a.sim_only:
        a.no_sim = True  # the sims are the main pair; no separate sim sections
        a.no_plots = a.no_plots or len(present) > 150

    # index: scenario -> fps -> series -> [traces]
    idx = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    for tr in traces:
        idx[tr.scenario][tr.fps][tr.series].append(tr)

    # trajectory deviation from the reference mean; also from the simulated Unity model (proxy reference),
    # stored under "<key>@sim-unity"
    traj_refs = list(dict.fromkeys([ref, "sim-unity"]))
    for sid, byf in idx.items():
        for fps, bys in byf.items():
            for rname in traj_refs:
                refs = bys.get(rname, [])
                if not refs:
                    continue
                sfx = "" if rname == ref else f"@{rname}"
                grid = np.arange(0, suite[sid]["duration"] + 1e-9, 0.01)
                rmean = mean_curve(refs, grid)
                path_len = float(np.hypot(*np.diff(rmean, axis=0).T).sum())
                for name, trs in bys.items():
                    for tr in trs:
                        dev = np.hypot(*(resample(tr, grid) - rmean).T)
                        tr.m["traj_max_dev_m" + sfx] = round(float(dev.max()), 4)
                        tr.m["end_dev_m" + sfx] = round(float(dev[-1]), 4)
                        tr.m["ref_path_m" + sfx] = round(path_len, 3)

    # per group stats
    groups = {}  # (sid, fps, series) -> {metric: stat}
    for sid, byf in idx.items():
        for fps, bys in byf.items():
            for name, trs in bys.items():
                groups[(sid, fps, name)] = {k: stat([tr.m.get(k) for tr in trs]) for k in
                                            [*MKEYS, "scene_tick_share", "fps_measured",
                                             "traj_max_dev_m@sim-unity", "end_dev_m@sim-unity"]}
                groups[(sid, fps, name)]["_n"] = len(trs)
                groups[(sid, fps, name)]["_chg_angle"] = trs[0].m.get("chg_angle")
                groups[(sid, fps, name)]["_yaw_angle"] = trs[0].m.get("yaw_angle")
    # repeat spread of the trajectory itself, per series: max over t (and at the end) of the pairwise
    # distance between repeats; replaces the spread of traj_max_dev_m / end_dev_m (which are distances
    # from the reference mean and would hide the noise)
    for sid, byf in idx.items():
        for fps, bys in byf.items():
            for name, trs in bys.items():
                g = groups[(sid, fps, name)]
                tkeys = [k + sfx for k in ("traj_max_dev_m", "end_dev_m") for sfx in ("", "@sim-unity")]
                if len(trs) < 2:
                    for k in tkeys:
                        if g.get(k):
                            g[k]["spread"], g[k]["n"] = 0.0, 1
                    continue
                grid = np.arange(0, suite[sid]["duration"] + 1e-9, 0.01)
                cs = [resample(x, grid) for x in trs]
                pairs = [np.hypot(*(cs[i] - cs[j]).T) for i in range(len(cs)) for j in range(i + 1, len(cs))]
                for k in tkeys:
                    if g.get(k):
                        g[k]["spread"] = max(float(d.max() if k.startswith("traj") else d[-1]) for d in pairs)

    # deviations
    def deviations(sa, sb):
        rows = []
        for (sid, fps, name), g in groups.items():
            if name != sb or (sid, fps, sa) not in groups:
                continue
            gr = groups[(sid, fps, sa)]
            for k in MKEYS:
                traj = k in ("traj_max_dev_m", "end_dev_m")
                sfx = f"@{sa}" if traj and sa != ref else ""
                if g.get(k + sfx) is None or gr.get(k + sfx) is None:
                    continue
                if traj:
                    dv = g[k + sfx]["mean"]  # already a distance from the reference's mean trajectory
                    refv = next((tr.m.get("ref_path_m" + sfx) for tr in idx[sid][fps][sa]), 0.0)
                else:
                    dv = g[k]["mean"] - gr[k]["mean"]
                    refv = gr[k]["mean"]
                vref = gr["peak_mps"]["mean"] if gr.get("peak_mps") else 0.0
                tol = tol_value(k, refv, fps, vref)
                rows.append({"scenario": sid, "family": suite[sid].get("family", "?"), "fps": fps, "metric": k,
                             "ref": gr[k]["mean"] if k not in ("traj_max_dev_m", "end_dev_m") else 0.0,
                             "val": g[k + sfx]["mean"], "dev": dv, "ref_spread": gr[k + sfx]["spread"],
                             "val_spread": g[k + sfx]["spread"],
                             "tol": tol, "ok": abs(dv) <= tol, "angle": g["_chg_angle"]})
        return rows

    dev_main = deviations(ref, cand) if cand else []
    dev_sim_u = deviations(ref, "sim-unity") if not a.no_sim else []
    dev_sim_b = deviations(cand, "sim-bevy") if (cand and not a.no_sim) else []
    # proxy: the candidate against the simulated Unity model, for scenarios Unity has not recorded yet
    dev_proxy = deviations("sim-unity", cand) if (cand and not a.no_sim) else []
    dev_other = {name: deviations(ref, name) for name in order[2:]}

    # ---------------- csv
    with open(out / "metrics.csv", "w", newline="", encoding="utf-8") as f:
        cols = ["series", "scenario", "family", "fps", "repeat", *MKEYS, "chg_angle", "yaw_angle",
                "scene_tick_share", "fps_measured", "dropped", "mismatch", "source"]
        w = csv.DictWriter(f, cols, extrasaction="ignore")
        w.writeheader()
        for tr in sorted(traces, key=lambda x: (x.series, x.scenario, x.fps, x.repeat)):
            w.writerow({"series": tr.series, "scenario": tr.scenario, "family": suite[tr.scenario].get("family"),
                        "fps": tr.fps, "repeat": tr.repeat, "source": tr.source, **tr.m})
    with open(out / "groups.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["scenario", "fps", "series", "n", *[f"{k}_{s}" for k in MKEYS for s in ("mean", "spread")]])
        for (sid, fps, name), g in sorted(groups.items()):
            w.writerow([sid, fps, name, g["_n"], *[(round(g[k][s], 4) if g[k] else "") for k in MKEYS
                                                   for s in ("mean", "spread")]])
    with open(out / "deviations.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, ["pair", "scenario", "family", "fps", "metric", "ref", "val", "dev", "ref_spread",
                               "val_spread", "tol", "ok", "angle"])
        w.writeheader()
        for pair, rows in [(f"{cand}-{ref}", dev_main), (f"sim-unity-{ref}", dev_sim_u),
                           (f"sim-bevy-{cand}", dev_sim_b), (f"{cand}-sim-unity", dev_proxy), *[(f"{n}-{ref}", r) for n, r in dev_other.items()]]:
            for r in rows:
                w.writerow({"pair": pair, **r})

    # ---------------- summaries
    def summarize(rows, by=("metric",)):
        agg = defaultdict(list)
        for r in rows:
            agg[tuple(r[b] for b in by)].append(r)
        res = []
        for k, rs in sorted(agg.items(), key=lambda kv: [str(x) for x in kv[0]]):
            devs = [r["dev"] for r in rs]
            res.append({**dict(zip(by, k)), "n": len(rs),
                        "ref_mean": statistics.fmean(r["ref"] for r in rs),
                        "val_mean": statistics.fmean(r["val"] for r in rs),
                        "dev_med": statistics.median(devs), "absdev_p90": pct([abs(d) for d in devs], 0.9),
                        "absdev_max": max(abs(d) for d in devs),
                        "ref_spread_p95": pct([r["ref_spread"] for r in rs], 0.95),
                        "val_spread_p95": pct([r["val_spread"] for r in rs], 0.95),
                        "ok_share": sum(r["ok"] for r in rs) / len(rs)})
        return res

    def ref_spreads(name):
        res = {}
        for k in MKEYS:
            gs = [(fps, g) for (sid, fps, n), g in groups.items() if n == name and g[k] and g[k]["n"] >= 2]
            vals = [g[k]["spread"] for fps, g in gs]
            # self-check: is the series' own repeat-to-repeat spread inside the tolerance?
            ok = [g[k]["spread"] <= tol_value(k, g[k]["mean"] if k not in ("traj_max_dev_m", "end_dev_m") else
                                              0.0, fps, g["peak_mps"]["mean"] if g.get("peak_mps") else 0.0) + 1e-9
                  for fps, g in gs]
            res[k] = (pct(vals, 0.5), pct(vals, 0.95), max(vals) if vals else None, len(vals),
                      (sum(ok) / len(ok)) if ok else None)
        return res

    # fps dependence: per series, metric value at fps minus value at 60, median and IQR over scenarios
    def fps_dep(name):
        res = {}
        for k in MKEYS:
            if k in ("traj_max_dev_m", "end_dev_m") and name == ref:
                continue
            per = {}
            for fps in fps_list:
                diffs = []
                for sid in present:
                    g, g60 = groups.get((sid, fps, name)), groups.get((sid, 60, name))
                    if g and g60 and g[k] and g60[k]:
                        diffs.append(g[k]["mean"] - g60[k]["mean"])
                per[fps] = (pct(diffs, 0.25), pct(diffs, 0.5), pct(diffs, 0.75), len(diffs))
            res[k] = per
        return res

    sm_main = summarize(dev_main)
    sm_fam = summarize(dev_main, ("family", "metric"))
    sm_fps = summarize(dev_main, ("fps", "metric"))
    sm_sim_u = summarize(dev_sim_u)
    sm_sim_b = summarize(dev_sim_b)
    sm_proxy = summarize(dev_proxy)
    proxy_n = len({r["scenario"] for r in dev_proxy})
    main_n = len({r["scenario"] for r in dev_main})
    sm_other = {n: summarize(r) for n, r in dev_other.items()}
    spreads = {n: ref_spreads(n) for n in order}
    deps = {n: fps_dep(n) for n in [*order, *([] if a.no_sim else ["sim-unity", "sim-bevy"])]}

    # provenance
    prov = []
    for name in order:
        trs = [tr for tr in traces if tr.series == name]
        versions = sorted({tr.header.get("client_version", "?") for tr in trs})
        modes = sorted({str(tr.header.get("extra", {}).get("dt_mode")) for tr in trs})
        seams = sorted({str(tr.header.get("extra", {}).get("input_seam")) for tr in trs})
        anim = sorted({str(tr.header.get("animations")) for tr in trs})
        byfps = {}
        for fps in fps_list:
            ft = [tr for tr in trs if tr.fps == fps]
            if ft:
                byfps[fps] = {
                    "runs": len(ft), "scen": len({tr.scenario for tr in ft}),
                    "fps_meas": statistics.median([tr.m.get("fps_measured") or 0 for tr in ft]),
                    "dropped": sum((tr.m.get("dropped") or 0) for tr in ft),
                    "mismatch": sum((tr.m.get("mismatch") or 0) for tr in ft),
                    "tick": (statistics.median([tr.m["scene_tick_share"] for tr in ft if "scene_tick_share" in tr.m])
                             if any("scene_tick_share" in tr.m for tr in ft) else None),
                }
        prov.append({"name": name, "dirs": series_dirs[name], "runs": len(trs), "versions": versions,
                     "dt": modes, "seam": seams, "anim": anim, "byfps": byfps, "skipped": skipped.get(name, 0)})

    # ---------------- figures
    figs = {}
    if not a.no_plots:
        for sid in present:
            figs[sid] = scenario_figure(suite[sid], idx[sid], order, fps_list)
    dep_png = fps_dep_figure(deps, order, fps_list, a.no_sim) if not a.no_plots else None
    head_png = headline_figure(groups, suite, order, fps_list, a.no_sim) if not a.no_plots else None

    ctx = dict(title=a.title or f"Locomotion: {ref} vs {cand}", suite=a.suite, ref=ref, cand=cand, order=order,
               prov=prov, sm_main=sm_main, sm_fam=sm_fam, sm_fps=sm_fps, sm_sim_u=sm_sim_u, sm_sim_b=sm_sim_b, sm_proxy=sm_proxy, proxy_n=proxy_n, main_n=main_n,
               sm_other=sm_other, spreads=spreads, deps=deps, figs=figs, dep_png=dep_png, head_png=head_png,
               present=present, suite_map=suite, groups=groups, fps_list=fps_list, no_sim=a.no_sim,
               dev_main=dev_main, notes=Path(a.notes).read_text(encoding="utf-8") if a.notes else "")
    (out / "report.html").write_text(render_html(ctx), encoding="utf-8")
    (out / "summary.md").write_text(render_md(ctx), encoding="utf-8")
    print(f"traces: {len(traces)} ({', '.join(f'{p['name']}={p['runs']}' for p in prov)}), scenarios: {len(present)}, "
          f"skipped: {dict(skipped)} -> {out / 'report.html'}")


def fps_dep_figure(deps, order, fps_list, no_sim):
    keys = ["hold_dist_m", "stop_dist_m", "stop_time_s", "t90_s", "first_move_frames", "chg_overshoot_m",
            "chg_recover_s", "yaw_resp_s"]
    names = [*order[:2], *([] if no_sim else ["sim-unity", "sim-bevy"])]
    fig, axes = plt.subplots(2, 4, figsize=(15, 6.4), squeeze=False)
    handles = {}
    for ax, k in zip(axes.flat, keys):
        for j, name in enumerate(names):
            per = deps.get(name, {}).get(k)
            if not per:
                continue
            xs, med, lo, hi = [], [], [], []
            for i, fps in enumerate(fps_list):
                q1, q2, q3, n = per[fps]
                if q2 is None:
                    continue
                xs.append(i + (j - (len(names) - 1) / 2) * 0.08)
                med.append(q2); lo.append(q2 - q1); hi.append(q3 - q2)
            if not xs:
                continue
            st = series_style(name, order)
            h = ax.errorbar(xs, med, yerr=[lo, hi], color=st["color"], ls=st["ls"], lw=1.4, marker="o", ms=5,
                            capsize=3, label=name)
            handles.setdefault(name, h)
        ax.axhline(0, color="#9b9a95", lw=0.8)
        ax.set_xticks(range(len(fps_list)), [str(f) for f in fps_list])
        ax.set_title(f"{MLABEL[k]}\nΔ к 60 fps, {MUNIT[k]}", fontsize=9)
        ax.set_xlabel("fps", fontsize=8)
        style_ax(ax)
    fig.legend(handles.values(), handles.keys(), loc="upper center", ncol=len(handles), frameon=False,
               bbox_to_anchor=(0.5, 1.03))
    fig.tight_layout()
    return fig_png(fig)


def headline_figure(groups, suite, order, fps_list, no_sim):
    """Per gait x fps: stop distance, t90, hold distance, change overshoot - one dot per scenario group."""
    keys = [("stop_dist_m", "grid"), ("t90_s", None), ("chg_overshoot_m", None), ("traj_max_dev_m", None)]
    names = [*order[:2], *([] if no_sim else ["sim-unity", "sim-bevy"])]
    fig, axes = plt.subplots(1, 4, figsize=(16, 4.2), squeeze=False)
    handles = {}
    cats = [(g, f) for g in ("walk", "jog", "run") for f in fps_list]
    for ax, (k, fam) in zip(axes[0], keys):
        for j, name in enumerate(names):
            if k == "traj_max_dev_m" and name == order[0]:
                continue
            xs, ys = [], []
            for (sid, fps, n), g in groups.items():
                if n != name or not g[k]:
                    continue
                sc = suite[sid]
                if fam and sc.get("family") not in (fam, "legacy"):
                    continue
                gait = GAIT_OF(sc["events"][0])
                xs.append(cats.index((gait, fps)) + (j - (len(names) - 1) / 2) * 0.12)
                ys.append(g[k]["mean"])
            if xs:
                st = series_style(name, order)
                h = ax.scatter(xs, ys, s=14, color=st["color"], alpha=0.7,
                               marker="o" if name not in SIM_OF else "x", label=name)
                handles.setdefault(name, h)
        ax.set_xticks(range(len(cats)), [f"{g}\n{f}" for g, f in cats], fontsize=7)
        ax.set_title(f"{MLABEL[k]}, {MUNIT[k]}", fontsize=9)
        style_ax(ax)
    fig.legend(handles.values(), handles.keys(), loc="upper center", ncol=len(handles), frameon=False,
               bbox_to_anchor=(0.5, 1.06))
    fig.tight_layout()
    return fig_png(fig)


# ------------------------------------------------------------------ rendering
def f4(x, d=3):
    if x is None or (isinstance(x, float) and math.isnan(x)):
        return "—"
    return f"{x:.{d}f}"


def table_html(head, rows, cls=""):
    h = "".join(f"<th>{escape(str(c))}</th>" for c in head)
    b = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows)
    return f'<table class="{cls}"><thead><tr>{h}</tr></thead><tbody>{b}</tbody></table>'


def table_md(head, rows):
    out = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    return "\n".join(out)


def sm_rows(sm, by_first=None, html=True):
    rows = []
    for s in sm:
        k = s["metric"]
        lead = [s[by_first]] if by_first else []
        ok = f"{s['ok_share'] * 100:.0f}%"
        rows.append([*lead, MLABEL[k] if html else k, MUNIT[k], s["n"], f4(s["ref_mean"]), f4(s["val_mean"]),
                     f4(s["dev_med"]), f4(s["absdev_p90"]), f4(s["absdev_max"]), f4(s["ref_spread_p95"]),
                     f4(s["val_spread_p95"]), tol_text(k), ok])
    return rows


SM_HEAD = ["метрика", "ед.", "групп", "эталон, среднее", "сравниваемый, среднее", "Δ медиана", "|Δ| p90", "|Δ| max",
           "разброс эталона p95", "разброс сравн. p95", "допуск (предл.)", "в допуске"]


def prov_rows(prov, fps_list):
    rows = []
    for p in prov:
        for fps, b in p["byfps"].items():
            rows.append([p["name"], fps, b["runs"], b["scen"], f4(b["fps_meas"], 1), b["dropped"], b["mismatch"],
                         f4(b["tick"], 2) if b["tick"] is not None else "—", ", ".join(p["dt"]), ", ".join(p["seam"]),
                         ", ".join(p["anim"])])
    return rows


PROV_HEAD = ["серия", "fps", "прогонов", "сценариев", "fps факт (медиана)", "dropped", "input mismatch",
             "доля кадров с ответом сцены", "dt", "ввод", "анимации"]


def dep_rows(deps, fps_list):
    rows = []
    for name, per in deps.items():
        for k, byf in per.items():
            cells = []
            for fps in fps_list:
                q1, q2, q3, n = byf[fps]
                cells.append("—" if q2 is None else f"{q2:+.3f} [{q1:+.3f}; {q3:+.3f}]")
            rows.append([name, k, MUNIT[k], *cells])
    return rows


def spread_rows(spreads, order):
    rows = []
    for k in MKEYS:
        cells = []
        for n in order[:2]:
            p50, p95, mx, cnt, ok = spreads[n][k]
            cells.append("—" if p95 is None else f"{f4(p50)} / {f4(p95)} / {f4(mx)} (n={cnt})")
            cells.append("—" if ok is None else f"{ok * 100:.0f}%")
        rows.append([k, MUNIT[k], *cells, tol_text(k)])
    return rows


CSS = """
body{font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#0b0b0b;background:#fcfcfb;margin:24px auto;max-width:1400px;padding:0 16px}
h1{font-size:22px}h2{font-size:18px;margin-top:32px;border-bottom:1px solid #e6e5e0;padding-bottom:4px}h3{font-size:15px}
table{border-collapse:collapse;margin:8px 0 16px;font-size:12px}th,td{border:1px solid #e6e5e0;padding:3px 6px;text-align:right}
th{background:#f3f2ee;color:#52514e;font-weight:600}td:first-child,th:first-child{text-align:left}
.note{color:#52514e}.bad{color:#b3261e;font-weight:600}img{max-width:100%}details{margin:6px 0}
summary{cursor:pointer;color:#2a78d6}.key{display:inline-block;width:18px;height:3px;vertical-align:middle;margin-right:4px}
"""


def render_html(c):
    ref, cand, order = c["ref"], c["cand"], c["order"]
    P = []
    P.append(f"<!doctype html><html lang='ru'><meta charset='utf-8'><title>{escape(c['title'])}</title><style>{CSS}</style><body>")
    P.append(f"<h1>{escape(c['title'])}</h1>")
    P.append(f"<p class='note'>Сгенерировано {datetime.now(timezone.utc):%Y-%m-%d %H:%M} UTC скриптом "
             f"<code>compare/compare.py</code>; набор сценариев <code>{escape(c['suite'])}</code>, "
             f"{len(c['present'])} сценариев с трейсами. Эталон: <b>{escape(ref)}</b>. Сравниваемый: <b>{escape(str(cand))}</b>. "
             "Симуляция (<code>research/sim_models.py</code>, первое приближение) — штриховые линии того же цвета, что её клиент. "
             "Сырые данные: metrics.csv (по прогонам), groups.csv (по сценарию × fps × серии), deviations.csv.</p>")
    if c["notes"]:
        P.append(c["notes"])
    legend = " ".join(f"<span class='key' style='background:{series_style(n, order)['color']}'></span>{escape(n)}"
                      for n in order)
    P.append(f"<p>Цвета: {legend}; sim-unity / sim-bevy — штрих.</p>")
    P.append("<h2>1. Данные и условия</h2>")
    P.append(table_html(PROV_HEAD, prov_rows(c["prov"], c["fps_list"])))
    for p in c["prov"]:
        P.append(f"<p class='note'><b>{escape(p['name'])}</b>: {escape(', '.join(p['dirs']))}; версия клиента: "
                 f"{escape('; '.join(p['versions']))}; пропущено файлов (нет в наборе / другой fps): {p['skipped']}</p>")
    P.append(LIMITS_HTML)
    if c["head_png"]:
        P.append("<h2>2. Главное на одном графике</h2><p class='note'>Каждая точка — среднее по повторам одного сценария "
                 "при данном fps; ось x — аллюр первого шага × fps. Путь остановки — только сетка (gait × направление × "
                 "удержание) и legacy; отклонение траектории — от средней траектории эталона.</p>")
        P.append(f"<img src='data:image/png;base64,{c['head_png']}'>")
    P.append(f"<h2>3. Отклонения {escape(str(cand))} − {escape(ref)}</h2>")
    P.append("<p class='note'>Для каждой пары (сценарий, fps) берутся средние по повторам, Δ = сравниваемый − эталон. "
             "«Разброс» — max−min по повторам внутри группы (шум). Для траектории Δ — максимум по времени расстояния "
             "между средней траекторией сравниваемого и эталона. Метрики смены направления — по первой смене в сценарии.</p>")
    P.append(table_html(SM_HEAD, sm_rows(c["sm_main"])))
    P.append("<details><summary>по семействам сценариев</summary>")
    P.append(table_html(["семейство", *SM_HEAD], sm_rows(c["sm_fam"], "family")))
    P.append("</details><details><summary>по fps</summary>")
    P.append(table_html(["fps", *SM_HEAD], sm_rows(c["sm_fps"], "fps")))
    P.append("</details>")
    # change metrics by angle
    by_angle = defaultdict(list)
    for r in c["dev_main"]:
        if r["metric"].startswith("chg_") and r["angle"] is not None:
            by_angle[(r["angle"], r["metric"])].append(r)
    if by_angle:
        rows = []
        for (ang, k), rs in sorted(by_angle.items()):
            rows.append([f"{ang}°", k, MUNIT[k], len(rs), f4(statistics.fmean(r["ref"] for r in rs)),
                         f4(statistics.fmean(r["val"] for r in rs)), f4(statistics.median(r["dev"] for r in rs))])
        P.append("<h3>Смена направления по углу</h3>")
        P.append(table_html(["угол", "метрика", "ед.", "групп", f"{ref}", f"{cand}", "Δ медиана"], rows))
    for name, sm in c["sm_other"].items():
        P.append(f"<h3>Доп. серия {escape(name)} − {escape(ref)}</h3>")
        P.append(table_html(SM_HEAD, sm_rows(sm)))
    P.append("<h2>4. Зависимость от fps</h2>")
    P.append("<p class='note'>Для каждого сценария: значение метрики при данном fps минус значение при 60 fps "
             "(средние по повторам). Точка — медиана по сценариям, усы — межквартильный размах. Независимость от fps = "
             "точки на нуле.</p>")
    if c["dep_png"]:
        P.append(f"<img src='data:image/png;base64,{c['dep_png']}'>")
    P.append("<details><summary>таблица: медиана [q1; q3] по сценариям</summary>")
    P.append(table_html(["серия", "метрика", "ед.", *[f"{f} fps" for f in c["fps_list"]]], dep_rows(c["deps"], c["fps_list"])))
    P.append("</details>")
    if not c["no_sim"]:
        P.append("<h2>5. Симуляция против реальности</h2>")
        P.append(f"<p class='note'>sim-unity − {escape(ref)} и sim-bevy − {escape(str(cand))}; та же методика. Симуляция "
                 "детерминирована и не моделирует задержку ответа сцены (P1L0), поэтому её расхождение с реальностью — "
                 "мера того, насколько модель объясняет поведение.</p>")
        P.append(f"<h3>sim-unity − {escape(ref)}</h3>" + table_html(SM_HEAD, sm_rows(c["sm_sim_u"])))
        P.append(f"<h3>sim-bevy − {escape(str(cand))}</h3>" + table_html(SM_HEAD, sm_rows(c["sm_sim_b"])))
        if c["proxy_n"] > c["main_n"]:
            P.append(f"<h3>{escape(str(cand))} − sim-unity (прокси эталона)</h3><p class='note'>Unity записан только для "
                     f"{c['main_n']} из {c['proxy_n']} сценариев; здесь {escape(str(cand))} сравнивается с моделью Unity на "
                     "всех. Это не замена эталону: доверие к прокси — в таблице «sim-unity − эталон» выше.</p>"
                     + table_html(SM_HEAD, sm_rows(c["sm_proxy"])))
    P.append("<h2>6. Шум: разброс по повторам и предложение допусков</h2>")
    P.append("<p class='note'>Разброс = max−min по повторам внутри (сценарий, fps): медиана / p95 / максимум по группам. "
             "Допуски — предложение, их нужно согласовать.</p>")
    P.append(table_html(["метрика", "ед.", f"разброс {ref}", f"{ref}: повторы в допуске", f"разброс {cand}",
                                f"{cand}: повторы в допуске", "допуск (предл.)"],
                        spread_rows(c["spreads"], order)))
    P.append("<h2>7. Сценарии</h2><p class='note'>Строки: модуль скорости по времени; позиция (для одномерных сценариев — координата по времени, "
             "иначе вид сверху, старт в (0,0)); yaw модели (развёрнут, без скачков ±180°). Столбцы: fps; оси общие по строке. Вертикальные линии — события ввода. Каждый повтор — своя "
             "тонкая линия.</p>")
    fam = defaultdict(list)
    for sid in c["present"]:
        fam[c["suite_map"][sid].get("family", "?")].append(sid)
    for f, sids in fam.items():
        P.append(f"<h3>{escape(f)} ({len(sids)})</h3>")
        for sid in sids:
            sc = c["suite_map"][sid]
            evs = "; ".join(f"{e['t']:g}s fwd{e.get('fwd', 0):+d} right{e.get('right', 0):+d} "
                            f"{'walk' if e.get('walk') else ('run' if e.get('sprint') else ('jog' if (e.get('fwd') or e.get('right')) else 'stop'))}"
                            for e in sc["events"])
            rows = []
            for fps in c["fps_list"]:
                for n in list(dict.fromkeys([*order, "sim-unity", "sim-bevy"])):
                    g = c["groups"].get((sid, fps, n))
                    if not g:
                        continue
                    rows.append([n, fps, g["_n"], *[f4(g[k]["mean"]) + (f" ±{g[k]['spread'] / 2:.3f}" if g[k] and g[k]["n"] > 1 else "")
                                                    if g[k] else "—" for k in ["t90_s", "hold_dist_m", "stop_time_s", "stop_dist_m",
                                                                               "chg_overshoot_m", "chg_recover_s", "yaw_resp_s",
                                                                               "traj_max_dev_m"]]])
            P.append(f"<details {'open' if f in ('legacy',) else ''}><summary>{escape(sid)}</summary>"
                     f"<p class='note'>{escape(evs)}; duration {sc['duration']} с</p>")
            if sid in c["figs"]:
                P.append(f"<img loading='lazy' src='data:image/png;base64,{c['figs'][sid]}'>")
            P.append(table_html(["серия", "fps", "n", "t90, с", "путь удерж., м", "остановка, с", "путь ост., м",
                                 "вынос при смене, м", "восст., с", "yaw, с", "откл. траект., м"], rows))
            P.append("</details>")
    P.append("</body></html>")
    return "\n".join(P)


LIMITS_HTML = """<h3>Ограничения</h3><ul class='note'>
<li>Unity — Editor (play mode), не сборка; ввод через компонент (<code>input=component</code>), а не клавиатуру; клавиатурный контроль — отдельная серия, если есть.</li>
<li>fixed dt — у обоих клиентов шаг кадра задан ровно 1/fps; реальный dt (real dt) Unity в Editor не выше ~52 fps, поэтому эталон — fixed dt.</li>
<li>Bevy — headless web (Chrome, WebGPU); movement-scene (SDK7) идёт асинхронно в sandbox-worker, отвечает не в каждом кадре (см. «доля кадров с ответом сцены»), поэтому даже при fixed dt результат зависит от загрузки машины.</li>
<li>Скорость получена из позиций (разность / dt), не из внутренних переменных; пороги: «стоит» &lt; 0.05 м/с, 90% — от установившейся скорости этого же прогона.</li>
<li>Анимации выключены (кроме отмеченных серий); площадка — пустая сцена Custom Fonts (sdk7testscenes.dcl.eth), spawn 32,0,8, камера yaw 0.</li>
<li>Симуляция — первое приближение по исходникам; не моделирует задержку сцены (P1L0) и коллизии.</li>
</ul>"""


def render_md(c):
    ref, cand, order = c["ref"], c["cand"], c["order"]
    L = [f"# {c['title']}", "", f"Suite `{c['suite']}`, {len(c['present'])} scenarios with traces. Reference `{ref}`, "
         f"candidate `{cand}`. Report: `report.html`.", "", "## Data", "",
         table_md(PROV_HEAD, prov_rows(c["prov"], c["fps_list"])), "",
         f"## Deviations {cand} − {ref}", "", table_md(SM_HEAD, sm_rows(c["sm_main"], html=False)), ""]
    if not c["no_sim"]:
        L += [f"## sim-unity − {ref}", "", table_md(SM_HEAD, sm_rows(c["sm_sim_u"], html=False)), "",
              f"## sim-bevy − {cand}", "", table_md(SM_HEAD, sm_rows(c["sm_sim_b"], html=False)), ""]
        if c["proxy_n"] > c["main_n"]:
            L += [f"## {cand} − sim-unity (proxy reference: {c['main_n']} of {c['proxy_n']} scenarios have real Unity)", "",
                  table_md(SM_HEAD, sm_rows(c["sm_proxy"], html=False)), ""]
    for name, sm in c["sm_other"].items():
        L += [f"## {name} − {ref}", "", table_md(SM_HEAD, sm_rows(sm, html=False)), ""]
    L += ["## fps dependence (value − value@60: median [q1; q3] over scenarios)", "",
          table_md(["series", "metric", "unit", *[f"{f} fps" for f in c["fps_list"]]], dep_rows(c["deps"], c["fps_list"])), "",
          "## Repeat spread (p50 / p95 / max) and proposed tolerances", "",
          table_md(["metric", "unit", f"spread {ref}", f"{ref} repeats within tol", f"spread {cand}",
                    f"{cand} repeats within tol", "tolerance"], spread_rows(c["spreads"], order)), ""]
    return "\n".join(L)


if __name__ == "__main__":
    sys.exit(main())
