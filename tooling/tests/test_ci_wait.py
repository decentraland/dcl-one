"""Measure wait without treating a failed or incomplete gate as a timing sample."""
import json
from pathlib import Path
import subprocess
import sys
import unittest

COMMAND = Path(__file__).resolve().parents[1] / "ci-wait.py"


def at(second):
    return f"2026-01-01T00:00:{second:02d}Z"


def job(run, name, end, result="success"):
    return dict(name=name, run_id=run, head_sha="abc", run_attempt=1,
                status="completed", conclusion=result, started_at=at(1), completed_at=at(end))


def report(run, name, jobs):
    return [dict(id=run, name=name, head_sha="abc", event="pull_request",
                 run_attempt=1, created_at=at(0), conclusion="success"),
            dict(total_count=len(jobs), jobs=jobs)]


class WaitTest(unittest.TestCase):
    def setUp(self):
        self.dev = report(1, "Development environment", [
            job(1, "Changes", 2), job(1, "Rust tests (ubuntu-26.04, 1)", 15),
            job(1, "index-verification / replay", 22), job(1, "Rust clippy", 31),
            job(1, "CI gate", 35)])
        self.exp = report(2, "Bevy Explorer / CI", [job(2, "Explorer CI gate", 21)])

    def measure(self, valid=True):
        p = subprocess.run([sys.executable, COMMAND], input=json.dumps([self.dev, self.exp]),
                           text=True, capture_output=True)
        if valid:
            self.assertEqual(p.returncode, 0, p.stderr)
            return json.loads(p.stdout)
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(p.stdout, "")
        self.assertNotIn("Traceback", p.stderr)

    def test_parallel_jobs_share_the_same_wait(self):
        # CI gate took 4s after its last dependency. Moving both still leaves Explorer at 21.
        result = self.measure()
        self.assertEqual(result["observed_seconds"], 35)
        self.assertEqual(result["saved_seconds"], {"clippy": 9, "replay": 0, "both": 14})
        self.assertEqual(result, self.measure())

    def test_explorer_can_hide_the_entire_gain(self):
        self.exp[1]["jobs"][0]["completed_at"] = at(40)
        self.assertEqual(self.measure()["saved_seconds"]["both"], 0)

    def test_skipped_and_unrelated_jobs(self):
        jobs = self.dev[1]["jobs"]
        jobs[3].update(conclusion="skipped", started_at=None, completed_at=None)
        jobs[1].update(name="New required job", completed_at=at(31))
        self.assertEqual(self.measure()["saved_seconds"]["both"], 0)

    def test_failure_is_a_warning_never_a_speedup(self):
        self.dev[0]["conclusion"] = "failure"
        jobs = self.dev[1]["jobs"]
        jobs[-1]["conclusion"] = jobs[3]["conclusion"] = "failure"
        report = self.measure()
        self.assertEqual(report["sole_failures_in"], ["clippy", "both"])
        self.assertNotIn("saved_seconds", report)
        jobs[2]["conclusion"] = "failure"
        self.assertEqual(self.measure()["sole_failures_in"], ["both"])
        jobs[1]["conclusion"] = "failure"
        self.assertEqual(self.measure()["sole_failures_in"], [])

    def test_incomplete_or_mixed_records_are_rejected(self):
        for obj, key, value in [
            (self.dev[1], "total_count", 12), (self.dev[0], "run_attempt", 2),
            (self.dev[0], "event", "push"), (self.exp[0], "head_sha", "def"),
            (self.exp[1]["jobs"][0], "run_id", 1), (self.dev[1]["jobs"][1], "conclusion", "cancelled"),
            (self.dev[1]["jobs"][1], "completed_at", at(42)),
            (self.dev[1]["jobs"][1], "name", "Rust clippy"),
            (self.dev[1]["jobs"][-1], "name", "Unknown gate"),
            (self.dev[1]["jobs"][-1], "conclusion", "failure"),
        ]:
            with self.subTest(key=key, value=value):
                original = obj[key]
                obj[key] = value
                self.measure(valid=False)
                obj[key] = original

    def test_independent_failure_and_gate_only_failure_are_not_candidates(self):
        self.dev[0]["conclusion"] = "failure"
        self.dev[1]["jobs"][-1]["conclusion"] = "failure"
        self.assertEqual(self.measure()["sole_failures_in"], [])
        self.dev[1]["jobs"][2]["conclusion"] = "failure"
        self.exp[0]["conclusion"] = "failure"
        self.exp[1]["jobs"][0]["conclusion"] = "failure"
        self.assertEqual(self.measure()["sole_failures_in"], [])

    def test_same_commit_on_a_later_event_is_not_a_pair(self):
        self.dev[0]["created_at"] = "2025-12-31T23:58:00Z"
        self.measure(valid=False)

    def test_successful_gate_must_follow_successful_changes(self):
        self.dev[1]["jobs"][0]["conclusion"] = "failure"
        self.measure(valid=False)
