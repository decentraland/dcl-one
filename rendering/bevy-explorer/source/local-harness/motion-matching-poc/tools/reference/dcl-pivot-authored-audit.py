"""Compare turn geometry with the real Jog cycle on the common capsule replay."""

import argparse
import json
import math
from pathlib import Path
import statistics
import sys

from mathutils import Quaternion, Vector


LAB = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(LAB / "tools"))
from prepare_arcade import Clip, RATE, STOCK, UP

SIDES = ("Left", "Right")


def points(clip, times, path, side):
    rows = []
    previous_toes = None
    for frame, time in enumerate(times):
        pos, _ = clip.fk(time)
        p = lambda part: pos["Avatar_" + part]
        pose = {}
        knee_bend = {}
        for leg in SIDES:
            hip, knee, foot = (p(leg + name) for name in ("UpLeg", "Leg", "Foot"))
            knee_bend[leg] = 180 - math.degrees((hip - knee).angle(foot - knee))
        pivot = path[frame]
        yaw = Quaternion(UP, side * pivot["yaw"])
        root = Vector((pivot["x"], 0, pivot["z"]))
        toes = [root + yaw @ p(leg + "ToeBase") for leg in SIDES]
        pose["timeMs"] = round(frame * 1000 / RATE, 2)
        pose["hipY"] = round(p("Hips").y, 4)
        pose["kneeWidth"] = round(p("LeftLeg").x - p("RightLeg").x, 4)
        pose["toeWidth"] = round(p("LeftToeBase").x - p("RightToeBase").x, 4)
        pose["toeY"] = [round(toe.y, 4) for toe in toes]
        pose["kneeBend"] = [round(knee_bend[leg], 1) for leg in SIDES]
        pose["toeDelta"] = ([round((toe - previous).length, 4) for toe, previous in zip(toes, previous_toes)]
                            if previous_toes else None)
        previous_toes = toes
        rows.append(pose)
    return rows


def summary(rows):
    near_ground = [row for row in rows if min(row["toeY"]) <= .035]
    return {
        "hipYMin": min((row["hipY"], row["timeMs"]) for row in rows),
        "hipYMedian": statistics.median(row["hipY"] for row in rows),
        "kneeWidthMin": min((row["kneeWidth"], row["timeMs"]) for row in rows),
        "toeWidthMin": min((row["toeWidth"], row["timeMs"]) for row in rows),
        "crossedKneeFrames": [row["timeMs"] for row in rows if row["kneeWidth"] < 0],
        "crossedToeFrames": [row["timeMs"] for row in rows if row["toeWidth"] < 0],
        "groundKneeBendMax": max((row["kneeBend"][row["toeY"].index(min(row["toeY"]))], row["timeMs"])
                                for row in near_ground) if near_ground else None,
        "lowestToe": min((min(row["toeY"]), row["timeMs"]) for row in rows),
    }


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    run = LAB / ".local" / "dcl-pivot-ab"
    motion = json.loads((run / "brake" / "jog-w-to-s-60hz.json").read_text(encoding="utf-8-sig"))
    assert motion["fps"] == RATE
    path = motion["samples"]
    stock = Clip(STOCK / "Jog.glb")
    stock_times = [i / RATE for i in range(round(stock.duration * RATE) + 1)]
    sources = {"stock": points(stock, stock_times, [{"x": 0, "z": 0, "yaw": 0}] * len(stock_times), 1)}
    for folder in ("authored", "authored-refined", "generated", "donor"):
        manifest_path = run / folder / "manifest.json"
        if not manifest_path.exists():
            continue
        for clip_data in json.loads(manifest_path.read_text(encoding="utf-8-sig"))["clips"]:
            clip = Clip(manifest_path.parent / clip_data["file"])
            times = [i / RATE for i in range(round(clip.duration * RATE) + 1)]
            sources[Path(clip_data["file"]).stem] = points(clip, times, path, clip_data["side"])
    result = {key: {"summary": summary(rows), "frames": rows} for key, rows in sources.items()}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({key: value["summary"] for key, value in result.items()}, indent=2))


if __name__ == "__main__":
    main(sys.argv[sys.argv.index("--") + 1:])
