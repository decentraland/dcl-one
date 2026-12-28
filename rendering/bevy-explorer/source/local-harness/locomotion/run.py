"""Reproduce the locomotion regressions, or compare two Web exports."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

# `python -I` leaves this folder off the path. Use it whenever the Web exports are downloads.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from sources import CASES, HERE, PINS, SOURCE, cache, checkout, prepare_web
from jump_pair import compare_jump
from web_pair import compare, compare_held, pair, pair_tape

READY = "avatar_movement::ready_replay_test::captured_stop_is_selected_before_the_first_kcc_step"
KEYS = {"KeyW", "KeyA", "KeyS", "KeyD", "KeyG", "cross-action"}

# Tapes that repeat each case at several frame caps: the usual attempts at the main case, and the comparison.
REPEATED = {"held": (12, compare_held), "tap-jump": (26, compare_jump)}


def executable(name):
    path = shutil.which(name)
    if not path:
        raise FileNotFoundError(f"{name} must be on PATH")
    return path


def invoke(command, cwd, log, *, check=True):
    env = {**os.environ, "NO_COLOR": "1", "CARGO_TERM_COLOR": "never"}
    env.pop("DCL_ONE_ROOT", None)
    env.pop("CARGO_TARGET_DIR", None)
    with log.open("wb") as stream:
        return subprocess.run(command, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT,
                              check=check).returncode


def classify(case, arm, code, log):
    try:
        result = observations(case, arm, code, log)
        json.dumps(result, allow_nan=False)
        return result
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        return {"status": "invalid", "exit": code, "log": log.name,
                "error": f"Malformed observation: {error}"}


def observations(case, arm, code, log):
    text = log.read_text(encoding="utf-8", errors="replace")
    marker = "READY_MOVEMENT_JSON " if case == "ready" else "LOCOMOTION_RESULT "
    rows = [json.loads(line.split(marker, 1)[1]) for line in text.splitlines() if marker in line]
    result = {"exit": code, "log": log.name, "observations": rows, "status": "invalid"}
    if not rows or (case != "ready" and any(row["case"] != case for row in rows)):
        return result
    row = rows[0]
    if case == "keyboard":
        names = {r["scenario"] for r in rows}
        mismatch = [r for r in rows if r["observed"] != r["expected"]]
        failures = re.search(r"test result: FAILED\. \d+ passed; (\d+) failed;", text)
        red = (bool(mismatch) and all(r["ok"] is False for r in mismatch)
               and names <= KEYS and "ordered root CRDT keyboard edges for" in text
               and failures and int(failures[1]) == len(mismatch))
        green = (len(rows) == len(KEYS) and names == KEYS and not mismatch
                 and all(r["ok"] is True for r in rows) and "test result: ok. 2 passed" in text)
    elif case == "jump":
        valid = (len(rows) == 1 and row["scenario"] == "closed-root-tap"
                 and row["sawDown"] and row["sawUp"] and not row["held"] and not row["heldAfter"])
        red = (valid and not row["ok"] and row["firstLiftM"] == 0
               and "the released tap should have launched" in text
               and re.search(r"\bfail 1\b", text))
        green = (valid and row["ok"] and row["firstLiftM"] > 0 and 0.9 <= row["apexM"] <= 1.15
                 and row["landingY"] < 0.001)
    else:
        valid = (len(rows) == 1 and row["schema"] == 1 and row["arm"] == arm
                 and row["scenario"] == "captured-p10-stop" and 0 <= row["second_horizontal_mm"] <= 0.1)
        red = (valid and row["result"] == "red" and row["received_frame"] == row["first_frame"] + 1
               and row["first_horizontal_mm"] > 0.1 and row["first_stamp"] == row["previous_stamp"]
               and "READY_MOVEMENT_ASSERTION: captured stop must reach the first KCC step" in text)
        green = (valid and row["result"] == "green" and row["received_frame"] == row["first_frame"]
                 and row["first_stamp"] == row["reply_stamp"] and 0 <= row["first_horizontal_mm"] <= 0.1
                 and "test result: ok. 1 passed" in text)
    if code != 0 and red:
        result["status"] = "red"
    elif code == 0 and green:
        result["status"] = "green"
    return result


def reproduce(case, store, out):
    folder = out / case
    folder.mkdir()
    arms = {"base": folder / "base", "fixed": folder / "fixed"}
    trees = {arm: checkout(store, root, [case] if arm == "fixed" else ())
             for arm, root in arms.items()}
    result = {"trees": trees}
    for arm, root in arms.items():
        name = f"{case}-{arm}"
        print(f"Preparing {name}", flush=True)
        helper = HERE / ("ready" if case == "ready" else "inputs") / "prepare.py"
        command = [sys.executable, helper, "--checkout", root, "--arm", arm]
        if case != "ready":
            command.extend(["--case", case, "--fixed-source", arms["fixed"]])
        invoke(command, root, out / f"{name}-prepare.log")
        cwd = root / SOURCE
        if case == "jump":
            cwd /= "movement-scene"
            pnpm = executable("pnpm")
            invoke([pnpm, "install", "--frozen-lockfile"], cwd, out / f"{name}-install.log")
            test = [pnpm, "test"]
        else:
            test = [executable("cargo"), "+1.99.1", "test", "--locked", "--profile", "ci-test", "-p"]
            if case == "keyboard":
                test.extend(["scene_runner", "--lib", "locomotion_keyboard_repro", "--",
                             "--nocapture", "--test-threads=1"])
            else:
                test.extend(["user_input", "--lib", READY, "--", "--exact", "--nocapture"])
        log = out / f"{name}.log"
        code = invoke(test, cwd, log, check=False)
        result[arm] = classify(case, arm, code, log)
        print(f"{name}: {result[arm]['status']} ({log})", flush=True)
    result["reproduced"] = result["base"]["status"] == "red" and result["fixed"]["status"] == "green"
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd(), help="Existing dcl-one repository root")
    parser.add_argument("--out", type=Path, help="New directory, preferably a short path outside the repository")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--case", choices=["all", *CASES])
    modes.add_argument("--prepare-web", action="store_true", help="Create uninstrumented Web sources only")
    modes.add_argument("--web-sources", type=Path, help="Compare verified builds from --prepare-web")
    modes.add_argument("--web-base", type=Path, help="Path to base dist/web")
    parser.add_argument("--web-fixed", type=Path, help="Path to fixed dist/web")
    parser.add_argument("--layers", type=int, default=0, help="Transparent planes (0 to 4096)")
    parser.add_argument("--fps", help="Requested in-game cap: 30 or 60. The held and tap-jump tapes take a list (default 60,30,10)")
    parser.add_argument("--tape", choices=("smoke", *REPEATED), default="smoke",
                        help="held: does the avatar stop while a movement key is physically held? "
                             "tap-jump: is a jump pressed and released between two controller reads lost?")
    parser.add_argument("--attempts", type=int,
                        help="Attempts at the main case per cap: 12 release-press pairs per key for held, 26 taps for tap-jump")
    parser.add_argument("--rounds", type=int, default=1, help="Held and tap-jump tapes: passes over both builds, order reversed each time")
    parser.add_argument("--chrome", type=Path)
    parser.add_argument("--headed", action="store_true")
    args = parser.parse_args()
    repeated = args.tape in REPEATED
    if args.attempts is None:
        args.attempts = REPEATED[args.tape][0] if repeated else 1
    if args.web_fixed and not args.web_base or args.web_base and not args.web_fixed and not repeated:
        parser.error("--web-base and --web-fixed must be used together. Only the held and tap-jump tapes can check one build")
    if repeated and not args.web_base:
        parser.error(f"--tape {args.tape} needs --web-base, and --web-fixed to compare two builds")
    if args.web_sources:
        args.web_base = args.web_sources / "base/apps/bevy-explorer/dist/web"
        args.web_fixed = args.web_sources / "fixed/apps/bevy-explorer/dist/web"
    if not 0 <= args.layers <= 4096:
        parser.error("Use 0–4096 layers")
    args.fps = args.fps or ("60,30,10" if repeated else "60")
    if not re.fullmatch(r"[1-9]\d{0,2}(,[1-9]\d{0,2})*" if repeated else "30|60", args.fps):
        parser.error("--fps is 30 or 60, or a comma-separated list with --tape held or tap-jump")
    if not (1 <= args.attempts <= 99 and 1 <= args.rounds <= 9):
        parser.error("Use 1–99 attempts and 1–9 rounds")
    if not args.web_base and (args.layers or args.headed or args.chrome or args.fps != "60"):
        parser.error("Browser options require both Web exports")
    repo = args.repo.resolve(strict=True)
    if not (repo / ".git").exists() or not (repo / SOURCE).is_dir():
        parser.error("--repo must name a dcl-one repository root")
    if args.out:
        out = args.out.resolve()
        out.mkdir(parents=True, exist_ok=False)
    else:
        out = Path(tempfile.mkdtemp(prefix="loco-")).resolve()
    print("Output:", out, flush=True)
    report = {"schemaVersion": 1, "pins": PINS}
    summary = out / "summary.json"

    def save():
        summary.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")

    try:
        cases = list(CASES) if args.case in (None, "all") else [args.case]
        store = cache(repo, out, [] if args.web_base else cases)
        if args.prepare_web:
            report["webSources"] = prepare_web(store, out)
            return 0
        if args.web_base and repeated:
            web = report["web"] = {}
            pair_tape(args, store, out, executable("pnpm"), executable("node"), web, save)
            return REPEATED[args.tape][1](web)
        if args.web_base:
            args.fps = int(args.fps)
            web = report["web"] = pair(args, store, out, executable("pnpm"), executable("node"))
            return compare(web)
        report["cases"] = {}
        for case in cases:
            try:
                report["cases"][case] = reproduce(case, store, out)
            except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
                print(f"{case}: {error}", file=sys.stderr)
                report["cases"][case] = {"reproduced": False, "error": str(error)}
            save()
        return 0 if all(case["reproduced"] for case in report["cases"].values()) else 1
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        report["error"] = str(error)
        print(error, file=sys.stderr)
        return 1
    finally:
        save()
        print("Summary:", summary, flush=True)


if __name__ == "__main__":
    raise SystemExit(main())
