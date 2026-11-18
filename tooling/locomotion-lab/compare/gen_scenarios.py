# /// script
# requires-python = ">=3.11"
# ///
"""Seeded locomotion scenario generator (Kata dmax, trace format v1: ../trace-format.md).

  uv run gen_scenarios.py [--tier smoke|core|full|all] [--seed 20261112] [--out suites] [--fps 30,60,144]

Writes, per tier:
  suites/<tier>/base/<id>.json          fps-agnostic set (fps field = 60) for Bevy:
                                        node ../bevy-drive/suite.mjs --scenarios suites/<tier>/base --fps 30,60,144 --dt fixed
  suites/<tier>/unity/<id>__fps<N>.json one file per fps for Unity (it takes fps from the file):
                                        MCP run_locomotion_suite {"suite": ".../suites/<tier>/unity", ...}
  suites/<tier>/manifest.json           tier, seed, counts, ids by family, content hash

Tiers nest: smoke is a subset of core, core of full. Same seed -> byte-identical files. Ids are stable:
grid/turn/gait/seq ids are built from parameters; fuzz ids carry their index. The three legacy
scenarios of the first comparison (../scenarios) are copied verbatim so old traces keep matching.

Conventions: camera_yaw 0 (Bevy cannot set it), settle 1 s, duration = last event + tail (TAIL s, enough
for the slowest Bevy stop ~0.3 s and model yaw ~0.35 s), rounded up to 0.1 s.
"""
import argparse
import hashlib
import importlib.util
import json
import math
import random
import shutil
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
LEGACY_DIR = HERE.parent / "scenarios"

GAITS = ["walk", "jog", "run"]
# direction name -> (fwd, right); camera-relative digital axes
DIRS = {"W": (1, 0), "WD": (1, 1), "D": (0, 1), "SD": (-1, 1), "S": (-1, 0), "SA": (-1, -1), "A": (0, -1), "WA": (1, -1)}
DIR_ORDER = ["W", "WD", "D", "SD", "S", "SA", "A", "WA"]  # clockwise, 45 deg apart
HOLDS = [0.05, 0.1, 0.2, 0.35, 0.5, 1.0, 2.0, 5.0]
STOPS = ["release", "opp", "perp"]
OPP_HOLD = 0.3   # s of opposite key before release
PERP_HOLD = 1.0  # s of perpendicular before release
TAIL = 1.5
SETTLE = 1.0
# Runs spawn at the centre of the 64x64 m test scene (scene-relative 32,0,32 facing north). A run must not leave
# the scene: the next run's spawn is relative to the scene the player stands in, and neighbours have geometry.
# Every scenario's footprint is simulated with both models (research/sim_models.py, 60 fps); the larger one
# x 1.15 must stay within BOX m of the spawn on both axes. Deterministic scenarios that do not fit are excluded
# (listed in the manifest); fuzz streams are redrawn.
SPAWN = "32,0,32,0"
BOX = 28.0
MARGIN = 1.15
_SIM = None


def sim():
    global _SIM
    if _SIM is None:
        spec = importlib.util.spec_from_file_location("sim_models", HERE.parent / "research" / "sim_models.py")
        _SIM = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_SIM)
    return _SIM


def footprint(sc):
    evs = sc["events"]

    def inp(t):
        e = None
        for x in evs:
            if x["t"] <= t + 1e-4:
                e = x
        g = "walk" if e and e["walk"] else ("run" if e and e["sprint"] else "jog")
        return (e["fwd"], e["right"], g) if e else (0, 0, "jog")

    m = 0.0
    for frames in (sim().unity_run(inp, 60, sc["duration"]), sim().ms_run(inp, 60, sc["duration"], 1, 0)):
        for _, (x, z), _ in frames:
            m = max(m, abs(x), abs(z))
    return m


def fits(sc):
    return footprint(sc) * MARGIN <= BOX


def fmt_t(x):
    s = f"{x:.2f}".rstrip("0")
    return s + "0" if s.endswith(".") else s


def rot(d, steps):
    """Rotate a direction name by steps*45 deg clockwise."""
    return DIR_ORDER[(DIR_ORDER.index(d) + steps) % 8]


def ev(t, d, gait):
    f, r = DIRS[d] if d else (0, 0)
    held = bool(f or r)
    return {"t": round(t, 4), "fwd": f, "right": r,
            "walk": held and gait == "walk", "sprint": held and gait == "run"}


def stop_ev(t):
    return {"t": round(t, 4), "fwd": 0, "right": 0, "walk": False, "sprint": False}


def scenario(sid, family, events, seed=None, tags=None):
    last = max(e["t"] for e in events)
    dur = math.ceil((last + TAIL) * 10 - 1e-9) / 10
    return {
        "format": 1, "id": sid,
        "seed": seed if seed is not None else zlib.crc32(sid.encode()) & 0x7FFFFFFF,
        "fps": 60, "camera_yaw": 0, "settle": SETTLE, "duration": round(dur, 1),
        "family": family, "tags": tags or {}, "events": events,
    }


# ------------------------------------------------------------------ families
def grid(gait, d, hold, stop):
    sid = f"{gait}-{d}-hold{fmt_t(hold)}-{stop}"
    for s in legacy():  # a legacy scenario with this id wins, so its old traces keep matching
        if s["id"] == sid:
            return s
    evs = [ev(0.0, d, gait)]
    t = hold
    if stop == "opp":
        evs.append(ev(t, rot(d, 4), gait)); t += OPP_HOLD
    elif stop == "perp":
        evs.append(ev(t, rot(d, 2), gait)); t += PERP_HOLD
    evs.append(stop_ev(t))
    return scenario(sid, "grid", evs, tags={"gait": gait, "dir": d, "hold": hold, "stop": stop})


TURN_PHASES = {"accel": 0.15, "full": 1.5, "brake": 1.5}
BRAKE_GAP = 0.1  # s released before the new key, while the old motion decays


def turn(gait, angle, phase, ccw=False, base="W"):
    steps = angle // 45 * (-1 if ccw else 1)
    new = rot(base, steps)
    sid = f"turn{angle}{'ccw' if ccw else ''}-{phase}-{gait}-{base}"
    t = TURN_PHASES[phase]
    evs = [ev(0.0, base, gait)]
    if phase == "brake":
        evs.append(stop_ev(t)); t += BRAKE_GAP
    evs.append(ev(t, new, gait))
    evs.append(stop_ev(t + 1.5))
    return scenario(sid, "turn", evs, tags={"gait": gait, "angle": angle, "phase": phase, "ccw": ccw,
                                            "from": base, "to": new, "t_switch": t})


def gait_switch(a, b, d="W"):
    sid = f"gait-{a}-to-{b}-{d}"
    evs = [ev(0.0, d, a), ev(1.2, d, b), stop_ev(2.4)]
    return scenario(sid, "gait", evs, tags={"from": a, "to": b, "dir": d, "t_switch": 1.2})


def seq_zigzag(gait, period, n=6):
    sid = f"seq-zigzag-{gait}-p{fmt_t(period)}"
    evs = [ev(i * period, "WD" if i % 2 == 0 else "WA", gait) for i in range(n)] + [stop_ev(n * period)]
    return scenario(sid, "seq", evs, tags={"kind": "zigzag", "gait": gait, "period": period})


def seq_strafe(gait, period, n=6):
    sid = f"seq-strafe-{gait}-p{fmt_t(period)}"
    evs = [ev(i * period, "D" if i % 2 == 0 else "A", gait) for i in range(n)] + [stop_ev(n * period)]
    return scenario(sid, "seq", evs, tags={"kind": "strafe", "gait": gait, "period": period})


def seq_taps(gait, tap, gap, d="W", n=6):
    sid = f"seq-taps-{gait}-{d}-tap{fmt_t(tap)}-gap{fmt_t(gap)}"
    evs = []
    for i in range(n):
        evs += [ev(i * (tap + gap), d, gait), stop_ev(i * (tap + gap) + tap)]
    return scenario(sid, "seq", evs, tags={"kind": "taps", "gait": gait, "tap": tap, "gap": gap, "dir": d})


def seq_startstop(gait, on, off, d="W", n=4):
    sid = f"seq-startstop-{gait}-{d}-on{fmt_t(on)}-off{fmt_t(off)}"
    evs = []
    for i in range(n):
        evs += [ev(i * (on + off), d, gait), stop_ev(i * (on + off) + on)]
    return scenario(sid, "seq", evs, tags={"kind": "startstop", "gait": gait, "on": on, "off": off, "dir": d})


def fuzz(master_seed, idx):
    for attempt in range(100):
        sc = _fuzz(master_seed, idx, attempt)
        if fits(sc):
            return sc
    raise SystemExit(f"fuzz {idx}: no stream fits the scene")


def _fuzz(master_seed, idx, attempt):
    seed = (master_seed * 1_000_003 + idx * 101 + attempt) & 0x7FFFFFFF
    rng = random.Random(seed)
    t, evs = 0.0, []
    total = rng.uniform(2.0, 5.0)
    while t < total:
        if rng.random() < 0.2 and evs:
            evs.append(stop_ev(t))
        else:
            evs.append(ev(t, rng.choice(DIR_ORDER), rng.choices(GAITS, weights=[1, 2, 2])[0]))
        # mix of taps (50-150 ms) and holds (0.2-1.2 s), quantised to 10 ms
        dt = rng.uniform(0.05, 0.15) if rng.random() < 0.35 else rng.uniform(0.2, 1.2)
        t = round(t + round(dt, 2), 2)
    evs.append(stop_ev(t))
    # merge consecutive identical inputs
    out = []
    for e in evs:
        if out and {k: v for k, v in e.items() if k != "t"} == {k: v for k, v in out[-1].items() if k != "t"}:
            continue
        out.append(e)
    return scenario(f"fuzz-{idx:04d}", "fuzz", out, seed=seed, tags={"index": idx, "attempt": attempt})


def legacy():
    out = []
    for f in sorted(LEGACY_DIR.glob("*.json")):
        s = json.loads(f.read_text(encoding="utf-8"))
        s["family"] = "legacy"
        out.append(s)
    return out


# ------------------------------------------------------------------ tiers
def tier_smoke(seed):
    return legacy() + [
        grid("jog", "W", 1.0, "release"),
        grid("run", "WD", 0.5, "release"),
        grid("walk", "S", 2.0, "release"),
        grid("run", "W", 2.0, "opp"),
        turn("jog", 90, "full"),
        turn("run", 180, "full"),
        turn("jog", 45, "accel"),
        gait_switch("jog", "run"),
        seq_zigzag("jog", 0.5),
        seq_taps("walk", 0.05, 0.25),
        fuzz(seed, 0),
    ]


def tier_core(seed):
    out = tier_smoke(seed)
    for gait in GAITS:
        for d in ["W", "D", "WD", "S"]:
            for hold in [0.05, 0.2, 1.0, 2.0]:
                out.append(grid(gait, d, hold, "release"))
        out.append(grid(gait, "W", 1.5, "opp"))
        out.append(grid(gait, "W", 1.5, "perp"))
    for angle in [45, 90, 135, 180]:
        for phase in TURN_PHASES:
            out.append(turn("jog", angle, phase))
    for gait in ["walk", "run"]:
        out.append(turn(gait, 90, "full"))
        out.append(turn(gait, 180, "full"))
    for a in GAITS:
        for b in GAITS:
            if a != b:
                out.append(gait_switch(a, b))
    out += [seq_zigzag("run", 0.3), seq_strafe("jog", 0.4), seq_taps("jog", 0.1, 0.2, "D"),
            seq_startstop("jog", 0.5, 0.5), seq_startstop("run", 0.3, 0.2)]
    out += [fuzz(seed, i) for i in range(1, 12)]
    return out


def tier_full(seed):
    out = tier_core(seed)
    for gait in GAITS:
        for d in DIR_ORDER:
            for hold in HOLDS:
                for stop in STOPS:
                    out.append(grid(gait, d, hold, stop))
    for gait in GAITS:
        for angle in [45, 90, 135, 180]:
            for phase in TURN_PHASES:
                for ccw in ([False, True] if angle != 180 else [False]):
                    for base in ["W", "D"]:
                        out.append(turn(gait, angle, phase, ccw, base))
    for d in ["D", "WD", "S"]:
        for a in GAITS:
            for b in GAITS:
                if a != b:
                    out.append(gait_switch(a, b, d))
    for gait in GAITS:
        for p in [0.2, 0.3, 0.5, 0.8]:
            out += [seq_zigzag(gait, p), seq_strafe(gait, p)]
        for tap in [0.05, 0.1]:
            for gap in [0.1, 0.25]:
                for d in ["W", "D"]:
                    out.append(seq_taps(gait, tap, gap, d))
        for on, off in [(0.3, 0.2), (0.5, 0.5), (1.0, 0.3)]:
            out.append(seq_startstop(gait, on, off))
    out += [fuzz(seed, i) for i in range(12, 300)]
    return out


TIERS = {"smoke": tier_smoke, "core": tier_core, "full": tier_full}


def dedup(items):
    seen, out = {}, []
    for s in items:
        if s["id"] in seen:
            if seen[s["id"]] != s:
                raise SystemExit(f"id collision with different content: {s['id']}")
            continue
        seen[s["id"]] = s
        out.append(s)
    return out


def dump(obj):
    return json.dumps(obj, indent=1, ensure_ascii=False) + "\n"


def write_tier(name, seed, out_root, fps_list):
    items, excluded = [], []
    for s in dedup(TIERS[name](seed)):
        (items if s["family"] in ("legacy", "fuzz") or fits(s) else excluded).append(s)
    root = out_root / name
    if root.exists():
        shutil.rmtree(root)
    (root / "base").mkdir(parents=True)
    (root / "unity").mkdir()
    h = hashlib.sha256()
    for s in sorted(items, key=lambda s: s["id"]):
        text = dump(s)
        h.update(text.encode())
        (root / "base" / f"{s['id']}.json").write_text(text, encoding="utf-8", newline="\n")
        for fps in fps_list:
            (root / "unity" / f"{s['id']}__fps{fps}.json").write_text(dump({**s, "fps": fps}), encoding="utf-8", newline="\n")
    fam = {}
    for s in items:
        fam.setdefault(s["family"], []).append(s["id"])
    run_s = sum(s["settle"] + s["duration"] for s in items)
    manifest = {"tier": name, "seed": seed, "scenarios": len(items), "fps": fps_list, "spawn": SPAWN,
                "excluded_leave_scene": sorted(x["id"] for x in excluded),
                "unity_files": len(items) * len(fps_list), "sha256": h.hexdigest(),
                "recorded_seconds_per_fps_per_repeat": round(run_s, 1),
                "families": {k: len(v) for k, v in fam.items()}, "ids": fam}
    (root / "manifest.json").write_text(dump(manifest), encoding="utf-8", newline="\n")
    print(f"{name}: {len(items)} scenarios ({manifest['families']}), {manifest['unity_files']} unity files, "
          f"{run_s / 60:.1f} min recorded per fps per repeat, {len(excluded)} excluded (leave the scene), "
          f"sha256 {manifest['sha256'][:12]}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tier", default="all", choices=["all", *TIERS])
    ap.add_argument("--seed", type=int, default=20261112)
    ap.add_argument("--out", default=str(HERE / "suites"))
    ap.add_argument("--fps", default="30,60,144")
    a = ap.parse_args()
    fps = [int(x) for x in a.fps.split(",")]
    for name in (TIERS if a.tier == "all" else [a.tier]):
        write_tier(name, a.seed, Path(a.out), fps)


if __name__ == "__main__":
    main()
