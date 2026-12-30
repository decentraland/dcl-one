import json
from pathlib import Path
import random
import runpy
import subprocess
import sys
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "index-rpc-duplicates.py"
tool = runpy.run_path(str(SCRIPT))


def attempt(seq, replica, at_ms, **fields):
    return dict(kind="attempt", scope="test", network="matic", replica=replica, boot=1,
                seq=seq, at_ms=at_ms, elapsed_ms=100, ordinal=1, first=10, last=20,
                logs=0, filter="a" * 64) | fields


def replay(*events, wait=250, skew=0):
    rows = tool["records"](json.dumps(row) for row in events)
    return tool["in_flight"](rows, wait, skew)


class InFlightTests(unittest.TestCase):
    def test_follower_never_extends_the_leaders_lifetime(self):
        # B could wait for A. C starts exactly at A's finish, still inside B.
        a = attempt(1, "a", 0)
        b = attempt(1, "b", 80, elapsed_ms=500)
        c = attempt(1, "c", 100)
        row, = replay(c, b, a, b)
        self.assertEqual((row["attempts"], row["leaders"], row["peer_candidates"]), (3, 2, 1))
        self.assertEqual(tool["summarize"]([a, b, c], 5000)[0]["cross_replica_exact"], 2)

    def test_ties_clock_uncertainty_and_wait_boundaries(self):
        leader = attempt(1, "a", 0)
        for start, expected in [(0, "uncertain_timing"), (6, "uncertain_timing"),
                                (7, "over_wait_limit"), (49, "over_wait_limit"),
                                (50, "peer_candidates"), (93, "peer_candidates"),
                                (94, "uncertain_timing"), (99, "uncertain_timing")]:
            with self.subTest(start=start):
                report, = replay(leader, attempt(1, "b", start), wait=57, skew=5)
                self.assertEqual(report[expected], 1)
                self.assertEqual(report["peer_candidates"], int(expected == "peer_candidates"))

    def test_a_follower_counts_in_the_first_category_that_applies(self):
        # Each follower also meets the conditions of every later category.
        leader = attempt(1, "a", 0)
        for follower, expected in [(attempt(2, "a", 1, logs=1), "same_replica"),
                                   (attempt(1, "b", 1, logs=1), "uncertain_timing"),
                                   (attempt(1, "b", 10, logs=1), "differing_log_counts"),
                                   (attempt(1, "b", 10), "over_wait_limit")]:
            with self.subTest(expected=expected):
                report, = replay(leader, follower, wait=50, skew=5)
                self.assertEqual({k for k in ("same_replica", "uncertain_timing", "differing_log_counts",
                                              "over_wait_limit", "peer_candidates") if report[k]}, {expected})

    def test_restarts_different_counts_and_missing_sequences(self):
        row, = replay(attempt(1, "a", 0), attempt(1, "a", 10, boot=2),
                      attempt(2, "b", 20, logs=1), attempt(4, "b", 30))
        self.assertEqual((row["same_replica"], row["differing_log_counts"],
                          row["process_sequence_gaps"], row["replica_labels"],
                          row["peer_candidates"]), (1, 1, 1, 2, 1))

    def test_retries_failures_and_accepted_windows_cannot_supply_a_result(self):
        row, = replay(attempt(1, "a", 0, ordinal=2), attempt(2, "a", 10, logs=None),
                      attempt(3, "a", 20, kind="accepted", chain_id=137, branch="c" * 64),
                      attempt(1, "b", 30), attempt(4, "a", 40, ordinal=2, logs=None))
        self.assertEqual((row["attempts"], row["retries"], row["failed_attempts"],
                          row["successful_first_attempts"], row["peer_candidates"]), (4, 2, 2, 1, 0))

    def test_different_keys_are_independent(self):
        reports = replay(attempt(1, "a", 0), attempt(1, "b", 10, scope="another"),
                         attempt(2, "b", 20, network="ethereum"), attempt(3, "b", 30, last=21),
                         attempt(4, "b", 40, first=9), attempt(5, "b", 50, filter="b" * 64))
        self.assertEqual(len(reports), 3)
        self.assertEqual(sum(r["leaders"] for r in reports), 6)
        self.assertEqual(sum(r["peer_candidates"] for r in reports), 0)

    def test_conflicting_replays_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "Conflicting sequence"):
            replay(attempt(1, "a", 0), attempt(1, "a", 0, elapsed_ms=200))

    def test_randomized_replay_against_independent_per_range_simulation(self):
        rng = random.Random(561)
        for _ in range(100):
            events = [attempt(n, rng.choice("abc"), n * 3, elapsed_ms=rng.randrange(200),
                              last=rng.randrange(20, 25), logs=rng.randrange(2)) for n in range(100)]
            candidates = 0
            for last in range(20, 25):
                remaining = [e for e in events if e["last"] == last]
                while remaining:
                    first = remaining.pop(0)
                    end = first["at_ms"] + first["elapsed_ms"]
                    while remaining and remaining[0]["at_ms"] < end:
                        peer = remaining.pop(0)
                        candidates += (peer["replica"] != first["replica"]
                                       and peer["logs"] == first["logs"]
                                       and peer["at_ms"] > first["at_ms"] + 4
                                       and 4 < end - peer["at_ms"] <= 95)
            rng.shuffle(events)
            row, = replay(*events, wait=100, skew=3)
            self.assertEqual(row["peer_candidates"], candidates)
            self.assertEqual(sum(row[k] for k in ("leaders", "same_replica", "uncertain_timing",
                                                  "differing_log_counts", "over_wait_limit",
                                                  "peer_candidates")), 100)

    def test_cli_requires_both_bounds_and_preserves_the_default_report(self):
        payload = json.dumps(attempt(1, "a", 0)) + "\n" + json.dumps(attempt(1, "b", 30))

        def run(*args):
            return subprocess.run([sys.executable, str(SCRIPT), *args], input=payload,
                                  text=True, capture_output=True, check=False)

        self.assertEqual(json.loads(run().stdout)[0]["ttl_ms"], 5000)
        flags = ("--wait-ms", "100", "--clock-skew-ms", "1")
        self.assertEqual(json.loads(run(*flags).stdout)[0]["peer_candidates"], 1)
        for args in (flags[:2], flags[2:], (*flags, "--ttl-ms", "5"),
                     ("--wait-ms", "-1", *flags[2:]), (*flags[:2], "--clock-skew-ms", "-1")):
            self.assertEqual(run(*args).returncode, 2)


if __name__ == "__main__":
    unittest.main()
