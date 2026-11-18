# /// script
# requires-python = ">=3.11"
# ///
"""Compare research/sim_models.py against the 2026-11-16 real-dt traces.

Run (from tooling/locomotion-lab): uv run python research/sim_vs_realdt.py

Physics is imported unchanged from sim_models.py (unity_run, ms_run, ms_tick). This wrapper only:
- drives them with the three suite scenarios (scenarios/*.json) and the measured mean fps;
- Bevy "closest native" settings: ms_run period/latency P1L0 (scene answers every frame) or
  P2L1 (dispatch every 2nd frame, reply one frame later); ms_run cannot express a fractional
  answer share or a variable frame dt;
- Bevy "replay": per trace, feeds ms_tick the trace's own frame dt sequence, input per frame and
  scene_tick flags (a reply lands on frames with scene_tick=1; it was dispatched on the frame after
  the previous reply landed, with that frame's input, and its tickTime is the engine time between
  dispatches); the engine holds the last reply's velocity in between (as ms_run does).
Metrics follow bevy-drive/analyze.mjs (position based) plus a signed final offset for the reversal.
"""
import json
import math
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import sim_models as S  # noqa: E402

UNITY_DIR = os.path.join(ROOT, "traces", "unity-standalone-realdt-empty", "unity")
BEVY_DIR = os.path.join(ROOT, "traces", "bevy-realdt-vsync-empty-2")
SCEN = ["jog-W-hold2.0-release", "run-W1.5-reverse-S1.5-release", "walk-D-tap0.1"]
FPS = [30, 60, 144]
MOVING = 0.05


# ------------------------------------------------------------------ scenarios
def load_scenario(sid):
    with open(os.path.join(ROOT, "scenarios", sid + ".json")) as f:
        return json.load(f)


def scenario_input(sc):
    ev = sorted(sc["events"], key=lambda e: e["t"])

    def inp(t):
        cur = None
        for e in ev:
            if t >= e["t"] - 1e-9:
                cur = e
        if cur is None:
            return (0, 0, "jog")
        mode = "walk" if cur["walk"] else "run" if cur["sprint"] else "jog"
        return (cur["fwd"], cur["right"], mode)

    return inp


# ------------------------------------------------------------------ metrics (analyze.mjs)
def metrics(fr, p0=(0.0, 0.0)):
    """fr: list of dict(t, dt, x, z, held). Same definitions as analyze.mjs."""
    h = lambda a, b: math.hypot(a[0] - b[0], a[1] - b[1])
    n = len(fr)
    release = n
    for i in range(n - 1, -1, -1):
        if fr[i]["held"]:
            break
        release = i
    pos = [(f["x"], f["z"]) for f in fr]
    speed = [0.0] + [h(pos[i], pos[i - 1]) / fr[i]["dt"] if fr[i]["dt"] > 0 else 0.0 for i in range(1, n)]
    last_moving = max((i for i in range(1, n) if speed[i] > MOVING), default=-1)
    rel = fr[min(release, n - 1)]
    rel_prev = pos[max(release - 1, 0)]
    # signed final offset along the direction of the farthest point (reversal scenario)
    far = max(pos, key=lambda p: h(p, p0))
    d = h(far, p0) or 1.0
    ux, uz = (far[0] - p0[0]) / d, (far[1] - p0[1]) / d
    return dict(
        held=h(rel_prev, p0),
        stopT=(fr[last_moving]["t"] - rel["t"]) if release < n and last_moving >= release else 0.0,
        stopD=h(pos[-1], rel_prev) if release < n else float("nan"),
        total=h(pos[-1], p0),
        final=(pos[-1][0] - p0[0]) * ux + (pos[-1][1] - p0[1]) * uz,
        peak=max(speed),
    )


def mean_m(ms):
    return {k: statistics.fmean(m[k] for m in ms) for k in ms[0]}


# ------------------------------------------------------------------ traces
def load_trace(path):
    with open(path) as f:
        lines = [json.loads(l) for l in f if l.strip()]
    hdr, frames = lines[0], [l for l in lines if l.get("type") == "frame"]
    p0 = hdr["extra"].get("start_pos") or frames[0]["pos"]
    fr = [dict(t=f["t"], dt=f["dt"], x=f["pos"][0], z=f["pos"][2], held=bool(f["in"]["fwd"] or f["in"]["right"]),
               inp=f["in"], tick=f["extra"].get("scene_tick"), vel=f["vel"],
               vel_req=f["extra"].get("vel_requested", [0, 0, 0])) for f in frames]
    m = metrics(fr, (p0[0], p0[2]))
    # Unity positions are printed to 1 mm at |x| ~ 2000 m: 1 mm / 16.7 ms = 0.06 m/s > MOVING,
    # so analyze.mjs stopT/peak pick up quantization. Also give the trace's vel-field variants.
    vs = [math.hypot(f["vel"][0], f["vel"][2]) for f in frames]
    n = len(fr)
    release = n
    for i in range(n - 1, -1, -1):
        if fr[i]["held"]:
            break
        release = i
    lm = max((i for i in range(n) if vs[i] > MOVING), default=-1)
    m["stopT_vel"] = (fr[lm]["t"] - fr[release]["t"]) if release < n and lm >= release else 0.0
    m["peak_vel"] = max(vs)
    m["fps"] = (n - 1) / fr[-1]["t"]
    m["share"] = sum(1 for f in fr if f["tick"]) / n if fr[0]["tick"] is not None else None
    return m, fr


def traces(d, sid, fps):
    out = []
    for r in (1, 2):
        p = os.path.join(d, f"{sid}__fps{fps}__r{r}.jsonl")
        if os.path.exists(p):
            out.append(load_trace(p))
    return out


# ------------------------------------------------------------------ sims
def sim_frames(frames, inp, fps):
    dt = 1.0 / fps
    return [dict(t=t, dt=dt, x=p[0], z=p[1], held=bool(inp(t)[0] or inp(t)[1])) for t, p, _ in frames]


def unity_sim(sid, fps):
    sc = load_scenario(sid)
    inp = scenario_input(sc)
    ms = []
    for ph in S.PHASES:
        fr = S.unity_run(inp, fps, sc["duration"], ph)
        ms.append(metrics(sim_frames(fr, inp, fps)))
    return mean_m(ms), ms


def bevy_native(sid, fps, period, latency):
    sc = load_scenario(sid)
    inp = scenario_input(sc)
    fr = S.ms_run(inp, fps, sc["duration"], period, latency)
    return metrics(sim_frames(fr, inp, fps))


def bevy_replay(tr_frames):
    """ms_tick driven by one trace's dt, input and scene_tick flags.

    Dispatch: the reply landing on a scene_tick frame was dispatched on the frame after the previous
    landing (in-flight scenes are skipped), with that frame's input. tickTime = start time of the
    dispatch frame minus start time of the previous dispatch frame (frame start = t - dt); checked
    against vel_requested in the 30 and 144 fps walk-tap traces. Frame 0: if its reply carries a
    velocity (vel_requested != 0) it was dispatched on frame 0 with frame 0's input, otherwise before
    t = 0 without input; the first tickTime is unknown and taken as frame 0's dt.
    """
    def mode_of(i):
        return "walk" if i["walk"] else "run" if i["sprint"] else "jog"

    start = [f["t"] - f["dt"] for f in tr_frames]
    v = (0.0, 0.0)
    applied = (0.0, 0.0)
    yaw = 0.0
    x = z = 0.0
    out = []
    dispatch_i = 0
    last_dispatch_t = None
    for i, f in enumerate(tr_frames):
        if f["tick"]:
            if i == 0 and not any(f["vel_req"]):
                # reply to a dispatch made before t = 0, without movement input
                last_dispatch_t = start[0] - f["dt"]
                dispatch_i = 1
            else:
                t_disp = start[dispatch_i]
                tick_dt = (t_disp - last_dispatch_t) if last_dispatch_t is not None else tr_frames[dispatch_i]["dt"]
                if tick_dt <= 0:
                    tick_dt = tr_frames[dispatch_i]["dt"]
                inp = tr_frames[dispatch_i]["inp"]
                v, yaw = S.ms_tick(v, yaw, (inp["fwd"], inp["right"], mode_of(inp)), tick_dt)
                applied = v
                last_dispatch_t = t_disp
                dispatch_i = i + 1
        x += applied[0] * f["dt"]
        z += applied[1] * f["dt"]
        out.append(dict(t=f["t"], dt=f["dt"], x=x, z=z, held=f["held"]))
    return metrics(out)


# ------------------------------------------------------------------ comparison
METRICS = {
    "jog-W-hold2.0-release": [("held", "dist while held (m)"), ("stopD", "stop dist (m)"),
                              ("stopT", "stop time (s)"), ("peak", "peak speed (m/s)")],
    "run-W1.5-reverse-S1.5-release": [("held", "dist at release (m)"), ("final", "final offset, signed (m)"),
                                      ("stopD", "stop dist (m)"), ("stopT", "stop time (s)"),
                                      ("peak", "peak speed (m/s)")],
    "walk-D-tap0.1": [("total", "tap total dist (m)"), ("held", "dist while held (m)"),
                      ("stopD", "stop dist (m)"), ("peak", "peak speed (m/s)")],
}
SHORT = {"jog-W-hold2.0-release": "jog", "run-W1.5-reverse-S1.5-release": "rev", "walk-D-tap0.1": "tap"}


def rel(sim, meas):
    if abs(meas) < 1e-9:
        return None
    return (sim - meas) / abs(meas)


def pct(e):
    return "  n/a " if e is None else f"{e * 100:+6.0f}%"


def summary(errs, label):
    xs = [abs(e) for _, e in errs if e is not None]
    if not xs:
        return f"{label}: none"
    within = sum(1 for x in xs if x <= 0.10)
    worst = max(errs, key=lambda k: abs(k[1]) if k[1] is not None else -1)
    return (f"{label}: n={len(xs)}  median |err| {statistics.median(xs) * 100:.0f}%  "
            f"max |err| {max(xs) * 100:.0f}% ({worst[0]})  within 10%: {within}/{len(xs)}")


def main():
    errs = {"unity": [], "bevy_native": [], "bevy_native_alt": [], "bevy_replay": []}
    print("Sim vs real-dt traces. err = (sim - measured) / |measured|; measured = mean of r1, r2.\n")

    # ---------------- Unity
    print("=" * 100)
    print("UNITY  sim: unity_run(fps = measured mean fps, phases 0 / 6.7 / 13.3 ms, mean)  vs  "
          "traces/unity-standalone-realdt-empty")
    print("=" * 100)
    for sid in SCEN:
        print(f"\n{sid}")
        print(f"  {'metric':28s} {'fps':>4s} {'meas fps':>8s} {'measured':>9s} {'r1..r2':>15s} {'sim':>9s} {'err':>7s}")
        for key, label in METRICS[sid]:
            for fps in FPS:
                tr = traces(UNITY_DIR, sid, fps)
                mfps = statistics.fmean(m["fps"] for m, _ in tr)
                sim, _ = unity_sim(sid, mfps)
                mk = key
                if key == "stopT":
                    mk = "stopT_vel"
                if key == "peak":
                    mk = "peak_vel"
                vals = [m[mk] for m, _ in tr]
                meas = statistics.fmean(vals)
                e = rel(sim[key], meas)
                errs["unity"].append((f"{SHORT[sid]} {key} {fps}", e))
                note = ""
                if key == "stopT":
                    note = f"  (analyze.mjs pos-based stopT {statistics.fmean(m['stopT'] for m, _ in tr):.3f})"
                if key == "peak":
                    note = f"  (pos-based {statistics.fmean(m['peak'] for m, _ in tr):.3f})"
                print(f"  {label:28s} {fps:>4d} {mfps:8.1f} {meas:9.3f} {min(vals):7.3f}..{max(vals):<7.3f}"
                      f"{sim[key]:9.3f} {pct(e)}{note}")

    # ---------------- Bevy
    print("\n" + "=" * 100)
    print("BEVY  traces/bevy-realdt-vsync-empty-2")
    print("  native  = ms_run(fps = measured mean fps, closest P/L): 30 -> P1L0, 60 -> P1L0, 144 -> P2L1")
    print("  alt     = the other P/L bracket at 60 (P2L1) and 144 (P1L0); 30 has no alt (share 98-100 %)")
    print("  replay  = ms_tick driven by each trace's dt, input and scene_tick (mean of r1, r2)")
    print("=" * 100)
    native_pl = {30: (1, 0), 60: (1, 0), 144: (2, 1)}
    alt_pl = {60: (2, 1), 144: (1, 0)}
    for sid in SCEN:
        print(f"\n{sid}")
        print(f"  {'metric':28s} {'fps':>4s} {'meas fps':>8s} {'share':>5s} {'measured':>9s} {'r1..r2':>15s}"
              f" {'native':>8s} {'err':>7s} {'alt':>8s} {'err':>7s} {'replay':>8s} {'err':>7s}")
        for key, label in METRICS[sid]:
            for fps in FPS:
                tr = traces(BEVY_DIR, sid, fps)
                mfps = statistics.fmean(m["fps"] for m, _ in tr)
                share = statistics.fmean(m["share"] for m, _ in tr)
                vals = [m[key] for m, _ in tr]
                meas = statistics.fmean(vals)
                nat = bevy_native(sid, mfps, *native_pl[fps])[key]
                e_n = rel(nat, meas)
                errs["bevy_native"].append((f"{SHORT[sid]} {key} {fps}", e_n))
                if fps in alt_pl:
                    alt = bevy_native(sid, mfps, *alt_pl[fps])[key]
                    e_a = rel(alt, meas)
                    errs["bevy_native_alt"].append((f"{SHORT[sid]} {key} {fps}", e_a))
                    alt_s = f"{alt:8.3f} {pct(e_a)}"
                else:
                    alt_s = f"{'-':>8s} {'':>7s}"
                rep = statistics.fmean(bevy_replay(fr)[key] for _, fr in tr)
                e_r = rel(rep, meas)
                errs["bevy_replay"].append((f"{SHORT[sid]} {key} {fps}", e_r))
                print(f"  {label:28s} {fps:>4d} {mfps:8.1f} {share * 100:4.0f}% {meas:9.3f} "
                      f"{min(vals):7.3f}..{max(vals):<7.3f}{nat:8.3f} {pct(e_n)} {alt_s} {rep:8.3f} {pct(e_r)}")

    print("\n" + "=" * 100)
    print("SUMMARY of |err| (all metrics above)")
    print("=" * 100)
    print(summary(errs["unity"], "Unity  (sim at measured fps)        "))
    print(summary(errs["bevy_native"], "Bevy   native closest P/L          "))
    print(summary(errs["bevy_replay"], "Bevy   replay (trace dt/tick/input)"))
    # ill-conditioned for a relative error: Unity stopT (0 or 1 frame, 0-17 ms) and the reversal's
    # signed final offset in Bevy (|measured| 0.05-0.43 m, repeat spread up to 0.66 m)
    ex_u = lambda es: [x for x in es if " stopT " not in x[0]]
    ex_b = lambda es: [x for x in es if " final " not in x[0]]
    print(summary(ex_u(errs["unity"]), "Unity  excl. stopT                 "))
    print(summary(ex_b(errs["bevy_native"]), "Bevy   native excl. rev final      "))
    print(summary(ex_b(errs["bevy_native_alt"]), "Bevy   alt P/L excl. rev final     "))
    print(summary(ex_b(errs["bevy_replay"]), "Bevy   replay excl. rev final      "))
    nt = lambda es: [x for x in es if not x[0].startswith("tap ")]
    print(summary(nt(ex_u(errs["unity"])), "Unity  jog+rev only, excl. stopT   "))
    print(summary(nt(ex_b(errs["bevy_native"])), "Bevy   native jog+rev, excl. final "))
    print("\nPer metric family, max |err| over fps:")
    for lab, es in (("Unity", errs["unity"]), ("Bevy native", errs["bevy_native"]), ("Bevy replay", errs["bevy_replay"])):
        fam = {}
        for k, e in es:
            if e is None:
                continue
            f = " ".join(k.split()[:2])
            fam[f] = max(fam.get(f, 0.0), abs(e))
        print(f"  {lab:12s} " + "  ".join(f"{f} {v * 100:.0f}%" for f, v in fam.items()))


if __name__ == "__main__":
    main()
