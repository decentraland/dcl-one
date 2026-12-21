"""Exercise the real folds on histories evaluated by the compiled Lean model."""
import argparse
import os
import random
import re
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WORK = ROOT / ".agent-work/index-proof"
LEAN = ["lean", "+leanprover/lean4:v4.36.0"]


def generate(seed, rounds):
    rng = random.Random(seed)
    for _ in range(rounds):
        yield "rewind 0"
        # Keep deterministic witnesses in every run, including replacement,
        # invalidation, a competing bidder reopening and both absent states.
        yield from ("transfer 1", "create 1", "create 2", "create 1", "accept 2",
                    "rewind 4", "cancel 2", "retry 0", "abort 2", "empty 0",
                    "sale 0", "sale 1", "sale 2", "sale 3", "sale 0", "rewind 8")
        height = 8
        for _ in range(24):
            op = rng.choice(["transfer", "retry", "create", "create", "cancel",
                             "accept", "empty", "abort", "rewind", "sale", "sale"])
            if op == "rewind":
                height = rng.randrange(height + 1)
                arg = height
            else:
                arg = rng.randint(1 if op in ("create", "accept", "cancel") else 0, 3 if op == "sale" else 2)
                if op != "abort":
                    height += 1
            yield f"{op} {arg}"


def minimize(history, fails):
    # Delta debugging. Recompute heights and all expected values on each try.
    width = len(history) // 2
    while width:
        i = 0
        while i < len(history):
            candidate = history[:i] + history[i + width:]
            if candidate and fails(candidate):
                history = candidate
            else:
                i += width
        width //= 2
    return history


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=4517)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--input", type=Path)
    parser.add_argument("--binary", type=Path, help="existing catalyst-shop test executable")
    args = parser.parse_args()
    if not os.environ.get("CATALYST_TEST_DATABASE_URL"):
        raise SystemExit("CATALYST_TEST_DATABASE_URL must name a disposable cluster")
    WORK.mkdir(parents=True, exist_ok=True)
    trace = WORK / "trace"
    raw = WORK / "history"
    case = "generated_market_history"
    cmd = ([str(args.binary.resolve())] if args.binary else
           ["cargo", "test", "--locked", "-p", "catalyst-shop", "--lib", "--"])
    cmd += [case]

    def run(history):
        raw.write_text("".join(line + "\n" for line in history))
        with trace.open("w") as out:
            subprocess.run(LEAN + ["--run", "Oracle.lean", str(raw)], cwd=HERE, check=True,
                           env=dict(os.environ, LEAN_PATH=str(WORK)), stdout=out)
        if not history or len(trace.read_text().splitlines()) != len(history):
            raise SystemExit("empty or incomplete oracle output")
        proc = subprocess.run(cmd, cwd=ROOT / "services/catalyst", text=True,
                              env=dict(os.environ, INDEX_PROOF_TRACE=str(trace)),
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if proc.returncode == 0 and re.search(r"test result: ok[.] 2 passed;", proc.stdout):
            return None
        match = re.search(r"oracle mismatch at step (\d+)", proc.stdout)
        if not match:
            raise SystemExit(proc.stdout)
        return int(match[1]), proc.stdout

    history = args.input.read_text().splitlines() if args.input else list(generate(args.seed, args.rounds))
    mismatch = run(history)
    if mismatch:
        short = minimize(history[:mismatch[0] + 1], lambda h: run(h) is not None)
        failure = run(short)
        if not failure:
            raise SystemExit("non-reproducible mismatch: " + mismatch[1])
        artifact = WORK / "counterexample.txt"
        artifact.write_text(raw.read_text())
        raise SystemExit(f"{failure[1]}\nReplay with --input {artifact}")
    print(f"{len(history)} transitions matched the Lean oracle")


if __name__ == "__main__":
    main()
