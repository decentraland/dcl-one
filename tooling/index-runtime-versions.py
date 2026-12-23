#!/usr/bin/env python3
"""Build a trusted pair of Shop test binaries and exercise their durable handoff."""
import argparse
import json
import os
from pathlib import Path
import signal
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SHOP = Path("services/catalyst/shop/src/market/index_tests")
FIXTURE = SHOP / "version_checks.rs"
SELLER_FIXTURE = SHOP / "seller_rollback.rs"
DRIVER = "market::index_tests::replay::versions::compare_index_versions"
SELLER_DRIVER = "market::index_tests::replay::versions::seller_rollback::compare_seller_rollback"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def build(tree, dest, debug):
    cmd = ["cargo", "test", "--locked", "-p", "catalyst-shop", "--lib",
           "--no-run", "--message-format=json-render-diagnostics"]
    if not debug:
        cmd.append("--release")
    result = subprocess.run(cmd, cwd=tree / "services/catalyst", check=True,
                            stdout=subprocess.PIPE, text=True, env=dict(os.environ, DCL_ONE_ROOT=str(tree)))
    executables = [row["executable"] for row in map(json.loads, result.stdout.splitlines())
                   if row.get("executable") and row["target"]["name"] == "catalyst_shop"]
    if len(executables) != 1:
        raise ValueError("expected one Shop test executable")
    shutil.copy2(executables[0], dest)


def build_pair(ref, output, debug):
    if git("status", "--porcelain", "--untracked-files=normal"):
        raise ValueError("use a clean checkout for the candidate build")
    candidate = git("rev-parse", "HEAD")
    base = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
    if base == candidate:
        raise ValueError("baseline and candidate must be different commits")
    if git("diff", "--name-only", base, "HEAD", "--", "schemas", "services/catalyst/db/build.rs"):
        raise ValueError("schema changes require a separate migration rehearsal")
    if output.exists() and any(output.iterdir()):
        raise ValueError("choose an empty build directory")
    output.mkdir(parents=True, exist_ok=True)
    print("baseline", base, "candidate", candidate, flush=True)
    # Keep both binaries even when Cargo uses the same target directory.
    with tempfile.TemporaryDirectory(prefix="index-baseline-") as tmp:
        tree = Path(tmp) / "checkout"
        try:
            git("worktree", "add", "--detach", "--quiet", str(tree), base)
            replay = tree / SHOP / "replay.rs"
            if not replay.is_file():
                raise ValueError("baseline predates the replay fixture; choose a newer --baseline-ref")
            original = replay.read_bytes()
            if b'mod versions;' not in original:
                replay.write_bytes(original + b'\n#[path = "version_checks.rs"]\nmod versions;\n')
            for fixture in (FIXTURE, SELLER_FIXTURE):
                (tree / fixture).write_bytes((ROOT / fixture).read_bytes())
            build(tree, output / "baseline", debug)
        finally:
            building_failed = sys.exc_info()[0] is not None
            try:
                git("worktree", "remove", "--force", str(tree))
            except subprocess.CalledProcessError as cleanup:
                if not building_failed:
                    raise
                print(f"baseline cleanup also failed: {cleanup}", file=sys.stderr)
    build(ROOT, output / "candidate", debug)


def compare(baseline, candidate, *, seller_rollback=False):
    if not os.environ.get("CATALYST_TEST_DATABASE_URL", "").strip():
        raise ValueError("set CATALYST_TEST_DATABASE_URL to a disposable cluster")
    if baseline.samefile(candidate):
        raise ValueError("supply two different Shop executables")
    env = dict(os.environ, INDEX_BASELINE_TEST_BINARY=str(baseline.resolve()))
    driver = SELLER_DRIVER if seller_rollback else DRIVER
    command = [candidate.resolve(), "--ignored", "--exact", driver, "--nocapture"]
    with subprocess.Popen(command, env=env, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, start_new_session=True) as child:
        try:
            # Committee uses 18 phases and the seller scenario uses 13.
            # Allow 60 seconds per phase and time for scratch setup and cleanup.
            output, _ = child.communicate(timeout=1200)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            # Each phase inherits the driver's process group and output pipe.
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            output, _ = child.communicate()
            print(output, file=sys.stderr)
            raise
    print(output, end="")
    if child.returncode or "test result: ok. 1 passed; 0 failed; 0 ignored;" not in output:
        raise ValueError("version comparison failed or did not run")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-ref", help="trusted revision to build with the current fixture")
    parser.add_argument("--bin-dir", type=Path, required=True,
                        help="directory for the baseline and candidate executables")
    parser.add_argument("--debug", action="store_true", help="use the test profile for a local smoke run")
    parser.add_argument("--seller-rollback", action="store_true",
                        help="run the Polygon NFT and Sales handoff instead of Committee")
    args = parser.parse_args()
    output = args.bin_dir.resolve()
    if args.baseline_ref:
        build_pair(args.baseline_ref, output, args.debug)
    compare(output / "baseline", output / "candidate", seller_rollback=args.seller_rollback)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
