"""Regenerate the Lean answers from historical logs already held in the repository."""
import json
import os
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WORK = ROOT / ".agent-work/index-proof"
FIXTURES = ROOT / "services/catalyst/tests/fixtures/shop"
CASES = ROOT / "services/catalyst/chain-index/src/runtime/historical_cases.txt"


def generate():
    WORK.mkdir(parents=True, exist_ok=True)
    files = []
    for chain in ("ethereum-v1", "polygon"):
        data = json.loads((FIXTURES / f"collections-{chain}-logs.json").read_text())
        logs = data["logs"] if isinstance(data, dict) else data
        if not logs:
            raise ValueError("empty capture")
        path = WORK / (chain + ".logs")
        path.write_text("".join(" ".join((log["address"], log["topics"][0], log["blockNumber"],
                                         log["logIndex"])) + "\n" for log in logs))
        files.append(path)
    return subprocess.check_output(
        ["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true", "--run", "Historical.lean", *files],
        env=dict(os.environ, LEAN_PATH=str(WORK)), cwd=HERE, text=True)


if __name__ == "__main__":
    answers = generate()
    if answers != CASES.read_text():
        raise SystemExit("Historical routing oracle differs from the Rust fixture")
    print("Historical routing cases:", len(answers.splitlines()))
