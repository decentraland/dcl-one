#!/usr/bin/env python3
"""Compare two trusted Shop test binaries on the same disposable database cluster."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
from statistics import median
import subprocess
import sys
import tempfile
import time

TESTS = {
    "replay": "market::index_tests::replay::benchmark_committee_replay",
    "supervisor": "market::index_tests::supervisor::benchmark_committee_supervisor",
    "heads": "market::index_tests::supervisor::benchmark_shared_idle_heads",
}
# Work done per pass. Both revisions must run the same fixture.
WORK = {"advance": (4096, 1024), "empty_advance": (4096, 0),
        "idle": (0, 0), "empty_idle": (0, 0)}
LIMITS = {"http_requests": 0, "sql_calls": 0}
METRICS = {*LIMITS, "wal_bytes", "p50_us", "p95_us", "blocks_per_s",
           "post_fold_requests_per_pair", "peak_rss_bytes", "startup_us"}
# Edits that left the measured work as it was, as (before, after). An older
# writer's text is read as the newer one. Any other difference is refused.
KNOWN_EDITS = [
    # The fixture takes the wait from production, and no longer sums the walks.
    ("""            post_fold_wait: Duration::from_millis(1),
            stats: Arc::default(),
""", """            post_fold_wait: chain_jobs::POST_FOLD_WAIT,
"""),
    ("""            // The benchmark keeps the production one-millisecond window.
""", """            // The benchmark keeps the production window.
"""),
    ("""        let stats = sup.stats.clone();
        let jobs = Jobs::new().with_first_pass_now(true);
""", """        let jobs = Jobs::new().with_first_pass_now(true);
"""),
    # A pass was shared when one walk opened, now read from its requests alone.
    ("""            let before = stats.walks.load(Ordering::SeqCst);
            admit.add_permits(2);
""", """            admit.add_permits(2);
"""),
    ("""            let grouped = stats.walks.load(Ordering::SeqCst) > before;
            assert_eq!(openings, if grouped { 1 } else { 2 }, "{calls:?}");
""", """            assert!((1..=2).contains(&openings), "{calls:?}");
            let grouped = openings == 1;
"""),
    # A hook that only another benchmark sets.
    ("""        fold_trace: Option<Arc<FakeChain>>,
        // Synchronize""", """        fold_trace: Option<Arc<FakeChain>>,
        /// When each fold ended.
        fold_ends: Option<Arc<Mutex<Vec<std::time::Instant>>>>,
        // Synchronize"""),
    ("""                    .push(format!("folded {}", self.indexer()));
            }
            Ok(result)
""", """                    .push(format!("folded {}", self.indexer()));
            }
            if let Some(ends) = &self.fold_ends {
                ends.lock().push(std::time::Instant::now());
            }
            Ok(result)
"""),
]


def harness(ref):
    """Compare measurement code before compiling either trusted revision."""
    root = "services/catalyst/shop/src/market/index_tests"

    def source(path):
        return subprocess.check_output(["git", "show", f"{ref}:{path}"], text=True)

    index = source(root + ".rs")
    replay = source(root + "/replay.rs")
    for kind, test in TESTS.items():
        name = test.split("::")[-1]
        if f"async fn {name}()" not in (replay if kind == "replay" else index):
            raise ValueError(f"{ref} lacks {test}. Select a benchmark-compatible writer.")

    # Include helpers alongside the benchmarks, without unrelated recovery
    # tests and version modules. Rustfmt aligns each closing brace with its fn.
    def section(text, first, last, indent=""):
        start = text.find(first)
        end = text.find(last, start)
        close = text.find("\n" + indent + "}\n", end)
        if min(start, end, close) < 0:
            raise ValueError(f"{ref} lacks the expected harness from {first} through {last}")
        return text[start:close]

    # The shared-head benchmark's Tokio attributes affect scheduling. Start
    # at its own attribute and fail closed if the test annotation is absent.
    heads = "async fn benchmark_shared_idle_heads("
    start = index.rfind("    #[tokio::test", 0, index.index(heads))
    if start < 0 or "fn " in index[start:index.index(heads)]:
        raise ValueError(f"{ref} lacks the expected harness attributes for {heads}")

    heads_section = section(index[start:], "#[tokio::test", heads, "    ")

    for before, after in KNOWN_EDITS:
        index = index.replace(before, after)

    # Normalize the known helper rename and the post-measurement assertion:
    # older writers required a new timestamp even on a valid idle pass.
    index = index.replace("""fn network_config(
        st: &SharedState,
        net: ChainNet,
        projections: Vec<Projection>,
    )""", "fn supervisor(st: &SharedState, net: ChainNet, projections: Vec<Projection>)")
    index = index.replace("network_config(&st,", "supervisor(&st,")
    index = index.replace("""c.full_history
                        && c.folded_at.is_some()
                        && (if advancing {
                            c.folded_at > publication
                        } else {
                            c.folded_at >= publication
                        }),""", "c.full_history && c.folded_at > publication,")

    alice = re.search(r"^const ALICE:.*?;", index, re.M | re.S)
    if not alice:
        raise ValueError(f"{ref} lacks the expected harness constant ALICE")
    return {
        "loopback RPC": (
            section(index, "fn test_portal(", "fn test_portal("),
            # Sales fixtures share log_at. Ignore only its visibility, still
            # comparing the entire constructor and the fake header clock.
            section(index, "struct ScratchDb", "fn log_at(")
            .replace("\npub(super) fn log_at(", "\nfn log_at("),
            alice.group(),
        ),
        # Shop renamed its configuration type during supervisor extraction.
        "supervisor": (
            section(index, "mod supervisor {", "async fn published(pool:", "    ")
            .replace("NetworkConfig, Projection}", "Projection, Supervisor}")
            .replace("NetworkConfig", "Supervisor"),
            heads_section,
            section(index, "async fn run_idle_heads(", "async fn measure_committee_supervisor(", "    "),
        ),
        # Conformance tests widened visibility without changing behavior.
        "replay setup": section(replay, "struct Replay", "async fn events(").replace("pub(super) ", ""),
        "SQL and replay": section(replay, "async fn sql_cost(", "async fn measure_committee("),
    }


def check_harness(ref):
    baseline, candidate = harness(ref), harness("HEAD")
    for name in candidate:
        if baseline[name] != candidate[name]:
            raise ValueError(f"{name} harness differs between {ref} and HEAD. "
                             "Run both writers with identical benchmark code.")


def parse_heads(output):
    rows = re.findall(r"idle_passes=(\d+) shared_passes=(\d+) post_fold_requests=(\d+) "
                      r"independent_requests=(\d+) saved=(\d+)\s*$", output, re.M)
    if len(rows) != 1:
        raise ValueError("missing or duplicate idle head result")
    passes, shared, requests, independent, saved = map(int, rows[0])
    if not (passes == 50 and 0 < shared <= passes and independent == passes * 4
            and requests + saved == independent and saved % 2 == 0 and saved <= shared * 2):
        raise ValueError("inconsistent idle head counts")
    return {"heads": {"post_fold_requests_per_pair": requests / passes}}


def number(row, field, minimum=0):
    value = row.get(field)
    if type(value) is not int or value < minimum or value > 2**63 - 1:
        raise ValueError(f"invalid {field}")
    return value


def parse(kind, output):
    if "test result: ok. 1 passed; 0 failed; 0 ignored;" not in output or "skipping:" in output:
        raise ValueError(f"{kind} did not run exactly once")
    if kind == "heads":
        return parse_heads(output)
    # Single-threaded libtest sometimes prints its prefix on the first JSON line.
    prefix = f"test {TESTS[kind]} ... "
    measured = 40 if kind == "supervisor" else 10
    samples = {name: {} for name in WORK}
    for line in output.splitlines():
        line = line.removeprefix(prefix)
        if not line.startswith("{"):
            continue
        row = json.loads(line)
        if not isinstance(row, dict) or row.get("indexer") != "committee" or row.get("chain") != 137:
            raise ValueError("unexpected benchmark record")
        name = row.get("workload")
        sample = number(row, "sample")
        if not isinstance(name, str) or name not in WORK or sample in samples[name]:
            raise ValueError("unknown workload or duplicate sample")
        if (number(row, "blocks"), number(row, "logs")) != WORK[name]:
            raise ValueError(f"workload changed in {name}")
        if kind == "supervisor":
            if type(row.get("warmup")) is not bool:
                raise ValueError("unexpected warmup")
            number(row, "startup_us", 1)
        elif number(row, "events_written") != row["logs"]:
            raise ValueError("incorrect event count")
        for field in ("http_requests", "sql_wal_bytes"):
            number(row, field)
        for field in ("elapsed_us", "sql_calls"):
            number(row, field, 1)
        samples[name][sample] = row

    summary = {}
    for name, rows in samples.items():
        warmup = len(rows) - measured if kind == "supervisor" else 1
        if warmup < 1 or rows.keys() != set(range(warmup + measured)):
            raise ValueError(f"incomplete samples for {kind}/{name}")
        if kind == "supervisor":
            if any(row["warmup"] != (i < warmup) for i, row in rows.items()):
                raise ValueError("unexpected warmup")
            if summary.setdefault(kind, {"warmup_samples": warmup})["warmup_samples"] != warmup:
                raise ValueError("inconsistent warmup across workloads")
        warm = [row for i, row in rows.items() if i >= warmup]
        elapsed = sorted(row["elapsed_us"] for row in warm)
        metrics = {
            "p50_us": median(elapsed),
            "p95_us": elapsed[math.ceil(0.95 * measured) - 1],
            "http_requests": median(row["http_requests"] for row in warm),
            "sql_calls": median(row["sql_calls"] for row in warm),
            "wal_bytes": median(row["sql_wal_bytes"] for row in warm),
        }
        blocks, _ = WORK[name]
        if blocks:
            metrics["blocks_per_s"] = blocks * 1_000_000 / metrics["p50_us"]
            if kind == "supervisor":
                metrics["startup_us"] = rows[0]["startup_us"]
        summary[f"{kind}/{name}"] = metrics
    return summary


def run(binary, kind):
    # wait4 gives each benchmark's own high-water mark. RUSAGE_CHILDREN
    # would carry the largest earlier run into the remaining comparisons.
    command = [binary, TESTS[kind], "--exact", "--ignored", "--nocapture", "--test-threads=1"]
    with tempfile.TemporaryFile() as log, subprocess.Popen(
            command, stdout=log, stderr=subprocess.STDOUT) as child:
        deadline = time.monotonic() + 300
        while True:
            pid, status, usage = os.wait4(child.pid, os.WNOHANG)
            if pid:
                child.returncode = os.waitstatus_to_exitcode(status)
                break
            if time.monotonic() >= deadline:
                child.kill()
                raise ValueError(f"timeout running {TESTS[kind]}")
            time.sleep(0.05)
        if child.returncode:
            raise ValueError(f"{TESTS[kind]} exited {child.returncode}, rerun directly for details")
        log.seek(0)
        result = parse(kind, log.read().decode())
    if usage.ru_maxrss <= 0:
        raise ValueError("missing child peak RSS")
    result.setdefault(kind, {})["peak_rss_bytes"] = usage.ru_maxrss * (
        1 if sys.platform == "darwin" else 1024)
    return result


def compare(baseline, candidate, limits):
    if not baseline or len(baseline) != len(candidate):
        raise ValueError("missing paired runs")
    if len({run.get("supervisor", {}).get("warmup_samples")
            for run in baseline + candidate}) != 1:
        raise ValueError("inconsistent warmup across paired runs")
    regressions = []
    rows = []
    for workload, metrics in baseline[0].items():
        for metric in metrics:
            before, after = (median(run[workload][metric] for run in series)
                             for series in (baseline, candidate))
            if before == 0:
                change = None if after else 0
                regressed = after > 0 and metric != "blocks_per_s"
            else:
                change = (after - before) * 100 / before
                worse = -change if metric == "blocks_per_s" else change
                regressed = worse > limits.get(metric, math.inf)
            if metric in limits and regressed:
                regressions.append(f"{workload}/{metric}")
            rows.append({"workload": workload, "metric": metric,
                         "baseline": before, "candidate": after, "change_pct": change})
    return {"limits_pct": limits, "regressions": regressions, "comparisons": rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-baseline-ref", metavar="SHA",
                      help="check benchmark compatibility with HEAD and exit before building")
    mode.add_argument("--baseline", type=Path)
    parser.add_argument("--candidate", type=Path)
    parser.add_argument("--rounds", type=int)
    parser.add_argument("--limit", action="append", default=[], metavar="METRIC=PERCENT",
                        help="maximum regression, metric from " + ", ".join(sorted(METRICS)))
    args = parser.parse_args()
    if args.check_baseline_ref is not None:
        if (args.candidate or args.rounds is not None or args.limit
                or not re.fullmatch("[0-9a-f]{40}", args.check_baseline_ref)):
            parser.error("provide only a full baseline commit SHA for the harness check")
        try:
            check_harness(args.check_baseline_ref)
        except (OSError, subprocess.CalledProcessError, ValueError) as error:
            parser.error(str(error))
        return 0
    if args.rounds is None:
        args.rounds = 3
    if not args.candidate:
        parser.error("--candidate is required with --baseline")
    if not os.getenv("CATALYST_TEST_DATABASE_URL", "").strip():
        parser.error("set CATALYST_TEST_DATABASE_URL to a disposable cluster")
    if sys.platform not in ("darwin", "linux") or args.rounds < 1:
        parser.error("requires Linux or macOS and positive rounds")
    limits = LIMITS.copy()
    for spec in args.limit:
        metric, _, value = spec.partition("=")
        try:
            threshold = float(value)
        except ValueError:
            parser.error(f"invalid limit {spec}")
        if metric not in METRICS or not math.isfinite(threshold) or threshold < 0:
            parser.error(f"invalid limit {spec}")
        limits[metric] = threshold
    binaries = {"baseline": args.baseline.resolve(), "candidate": args.candidate.resolve()}
    results = {name: [] for name in binaries}
    try:
        hashes = {}
        for name, path in binaries.items():
            with path.open("rb") as source:
                hashes[name] = hashlib.file_digest(source, "sha256").hexdigest()
        for i in range(args.rounds):
            for name in (reversed(binaries) if i % 2 else binaries):
                sample = {}
                for kind in TESTS:
                    print(f"round {i + 1} {name} {kind}", file=sys.stderr)
                    sample.update(run(binaries[name], kind))
                results[name].append(sample)
        report = compare(results["baseline"], results["candidate"], limits)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    report.update(sha256=hashes, rounds=args.rounds, samples=results)
    print(json.dumps(report, indent=2, allow_nan=False))
    return int(bool(report["regressions"]))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        # Preserve the traceback while reserving exit 1 for a complete report.
        import traceback
        traceback.print_exc()
        sys.exit(2)
