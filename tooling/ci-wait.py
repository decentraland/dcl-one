"""Estimate how much two Rust jobs delayed a pair of completed PR gates.

Read four GitHub Actions REST responses as [[dev_run, dev_jobs], [explorer_run,
explorer_jobs]] from stdin. Use the two first attempts triggered by the same
PR event and fetch the full jobs page for each. Times are seconds from the
start of Development, with observed starts and gate overhead held fixed.
A failure report identifies which jobs failed. It cannot establish that a
change was safe, that a gate would have passed, or that a PR would have merged.
"""
from datetime import datetime
import json
import sys

CLIPPY = "Rust clippy"
REPLAY = "index-verification / replay"
SCENARIOS = {"clippy": {CLIPPY}, "replay": {REPLAY}, "both": {CLIPPY, REPLAY}}


def timestamp(value):
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("missing time zone")
    return int(instant.timestamp())


def read_jobs(pair, workflow, gate):
    run, page = pair
    if (run["name"] != workflow or run["event"] != "pull_request" or run["run_attempt"] != 1
            or run["conclusion"] not in ("success", "failure")):
        raise ValueError("expected a completed PR first attempt for " + workflow)
    if len(page["jobs"]) != page["total_count"]:
        raise ValueError("incomplete job list")
    ends = {}
    failed = set()
    seen = set()
    for job in page["jobs"]:
        name = job["name"]
        if (job["run_id"] != run["id"] or job["head_sha"] != run["head_sha"]
                or job["run_attempt"] != 1 or name in seen):
            raise ValueError("mixed or repeated jobs")
        seen.add(name)
        result = job["conclusion"]
        if job["status"] != "completed" or result not in ("success", "failure", "skipped"):
            raise ValueError("unresolved job")
        if result == "skipped":
            continue
        start, end = timestamp(job["started_at"]), timestamp(job["completed_at"])
        if not timestamp(run["created_at"]) <= start <= end:
            raise ValueError("invalid job times")
        ends[name] = end
        if result == "failure":
            failed.add(name)
    if gate not in ends or (gate in failed) != (run["conclusion"] == "failure"):
        raise ValueError("missing or inconsistent gate")
    return ends, failed


def measure(dev, explorer):
    run, other = dev[0], explorer[0]
    start = timestamp(run["created_at"])
    if (not run["head_sha"] or run["head_sha"] != other["head_sha"] or run["id"] == other["id"]
            or abs(start - timestamp(other["created_at"])) > 60):
        raise ValueError("use the corresponding runs of one PR event")
    ends, failed = read_jobs(dev, "Development environment", "CI gate")
    exp, exp_failed = read_jobs(explorer, "Bevy Explorer / CI", "Explorer CI gate")
    gate = ends.pop("CI gate")
    if "Changes" not in ends or any(end > gate for end in ends.values()):
        raise ValueError("incomplete or inconsistent Development timeline")
    if failed and "CI gate" not in failed:
        raise ValueError("unexpected failure behind a successful gate")
    if failed or exp_failed:
        # Keep a failing Explorer gate and every unrelated failure blocking.
        causes = failed - {"CI gate"}
        return {"sole_failures_in": [key for key, jobs in SCENARIOS.items()
                                     if not exp_failed and causes and causes <= jobs],
                "failed_jobs": sorted(failed | exp_failed)}

    # The gate's queue and execution follow the last job. The Explorer gate
    # is independent, so its observed finish is a floor for every scenario.
    overhead = gate - max(ends.values())
    explorer_end = exp["Explorer CI gate"]
    observed = max(gate, explorer_end)
    savings = {}
    for key, jobs in SCENARIOS.items():
        last = max(end for name, end in ends.items() if name not in jobs)
        savings[key] = observed - max(last + overhead, explorer_end)
    return {"observed_seconds": observed - start, "saved_seconds": savings}


if __name__ == "__main__":
    try:
        development, explorer = json.load(sys.stdin)
        print(json.dumps(measure(development, explorer), sort_keys=True))
    except (ValueError, KeyError, TypeError, IndexError, AttributeError) as error:
        sys.exit(f"ci-wait: cannot compare these runs ({error})")
