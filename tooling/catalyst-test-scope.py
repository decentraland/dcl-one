"""Isolated draft experiment. Ordinary PRs and all main pushes keep the full suite."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def independent(metadata, root):
    """Include every local edge, even optional, renamed, build, target and dev dependencies."""
    packages = {Path(p["manifest_path"]).parent: p for p in metadata["packages"]}
    base = root / "services/catalyst"
    if packages[base / "comms"]["name"] != "catalyst-comms" or packages[base / "shop"]["name"] != "catalyst-shop":
        return False
    seen = set()
    todo = [base / "shop"]
    while todo:
        path = todo.pop()
        if path not in seen:
            seen.add(path)
            todo.extend(Path(d["path"]) for d in packages[path]["dependencies"] if "path" in d)
    return base / "comms" not in seen


def trial(root, env, metadata):
    if not (env.get("GITHUB_ACTIONS") == "true" and env.get("GITHUB_EVENT_NAME") == "pull_request"
            and env.get("GITHUB_BASE_REF") == "ci/audit-shop-query-scope"
            and env.get("GITHUB_HEAD_REF") == "ci/probe-comms-shop-scope"
            and env.get("RUNNER_OS") == "Linux" and env.get("CATALYST_TEST_BATCHES") == "1"
            and env.get("CATALYST_TEST_SHARD") in ("2/3", "3/3")):
        return False

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=root, timeout=10)

    try:
        pr = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())["pull_request"]
        parents = git("rev-list", "--parents", "-1", "HEAD").decode().split()
        if pr["draft"] is not True or parents != [env["GITHUB_SHA"], pr["base"]["sha"], pr["head"]["sha"]]:
            return False
        # Limit the measurement to the audited Comms source file. A rename, mode
        # change, added file, schema, build script or any second path keeps all tests.
        diff = git("diff", "--no-ext-diff", "--raw", "-z", "--no-renames", "HEAD^1", "HEAD")
        if not re.fullmatch(rb":100644 100644 [0-9a-f]+ [0-9a-f]+ M\x00services/catalyst/comms/src/pulse/hardening\.rs\x00", diff):
            return False
        return independent(metadata(), root)
    except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError) as exc:
        print(f"Shop scope unavailable ({type(exc).__name__}), running all cases", file=sys.stderr)
        return False


def cargo():
    return json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--offline", "--no-deps", "--format-version", "1"],
        cwd=ROOT / "services/catalyst", timeout=15))


if __name__ == "__main__":
    print("query-audit" if trial(ROOT, os.environ, cargo) else "full")
