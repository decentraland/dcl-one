import json
from pathlib import Path
import random
import runpy
import unittest

tool = runpy.run_path(str(Path(__file__).resolve().parents[1] / "index-rpc-duplicates.py"))


def event(seq, replica="a", **kwargs):
    values = dict(scope="main", replica=replica, seq=seq, at_ms=10 * seq, first=100, last=150,
                  network="matic", kind="attempt", filter="a" * 64, logs=0, elapsed_ms=4, ordinal=1)
    return values | kwargs


def analyze(*items, ttl=100):
    lines = ("INFO index_rpc_observation " + json.dumps(row) for row in items)
    return tool["summarize"](tool["records"](lines), ttl)


class TestDuplicateReads(unittest.TestCase):
    def test_identical_ranges_distinguish_legacy_process_from_boot_zero(self):
        rows = [event(seq, first=7, last=7, **({"boot": 0} if seq % 2 else {}))
                for seq in range(100)]
        report = analyze(*rows, ttl=10)[0]
        self.assertEqual(report["cross_replica_exact"], 99)
        self.assertEqual(report["same_replica_exact"], 0)
        self.assertEqual(report["replicas"], 2)

    def test_sparse_and_dense_boundaries_preserve_inclusive_matching(self):
        for ttl in (0, 1, 23, 24, 25, 26):
            rows = [event(i, at_ms=i, first=i % 2) for i in range(40)]
            expected = [(min(i, ttl) // 2, min(i, ttl)) for i in range(len(rows))]
            self.assertEqual(list(tool["previous_matches"](rows, ttl)), expected)

    def test_marked_records_require_one_complete_payload_per_line(self):
        line = "INFO index_rpc_observation " + json.dumps(event(1))
        self.assertEqual(list(tool["records"]([line + "  \n"])), [event(1)])
        for suffix in (" trailing data", " " + line, json.dumps(event(2))):
            with self.assertRaisesRegex(ValueError, "line 2"):
                list(tool["records"]([line, line + suffix]))

    def test_sweep_matches_pairwise_classification(self):
        rng = random.Random(42)
        # 50 keeps the sweep and expires intervals inside it.
        for ttl in (0, 1, 10, 50, 1000):
            rows = []
            for seq in range(400):
                first = rng.randrange(25)
                rows.append(event(seq, rng.choice("abc"), boot=rng.randrange(2),
                                  at_ms=rng.randrange(100), first=first, last=first + rng.randrange(4),
                                  ordinal=rng.choice([1, 1, 2]), logs=rng.choice([None, 0, 1])))
                row = rows[-1]
                row["filter"] = rng.choice("ab") * 64
                if rng.randrange(2):
                    del row["boot"]
                if rng.randrange(2):
                    row.update(kind="accepted", branch=rng.choice("cd") * 64,
                               chain_id=rng.choice([1, 137]), logs=1)
            previous = []
            expected = [0, 0, 0, 0]
            def process(row):
                return row["replica"], row.get("boot", -1)

            for row in sorted(rows, key=lambda r: (r["at_ms"], process(r), r["seq"])):
                if row["logs"] is None:
                    continue
                matches = set()
                for other in previous:
                    if row["at_ms"] - other["at_ms"] > ttl:
                        continue
                    if any(row.get(k) != other.get(k) for k in ("kind", "filter", "chain_id", "branch")):
                        continue
                    same = process(row) == process(other)
                    if (row["first"], row["last"]) == (other["first"], other["last"]):
                        matches.add(2 if same else 0)
                    elif not same and row["first"] <= other["last"] and row["last"] >= other["first"]:
                        matches.add(1)
                if row["kind"] == "accepted":
                    expected[3] += int(0 in matches)
                elif matches and row["ordinal"] == 1:
                    expected[min(matches)] += 1
                previous.append(row)
            report = analyze(*rows, ttl=ttl)[0]
            self.assertEqual([report["cross_replica_exact"], report["cross_replica_overlap_only"],
                              report["same_replica_exact"], report["cross_replica_same_branch_windows"]], expected)

    def test_gaps_count_missing_ids_across_networks_within_one_boot(self):
        reports = analyze(event(8, boot=1), event(5, boot=1), event(6, boot=1, network="ethereum"),
                          event(8, boot=1), event(50, boot=2))
        self.assertEqual([r["process_sequence_gaps"] for r in reports], [1, 1])

    def test_order_retries_failed_attempts_and_duplicate_log_delivery(self):
        row = analyze(event(3, "b"), event(2, "b", ordinal=2), event(1, "b", logs=None),
                      event(0), event(3, "b"))[0]
        self.assertEqual((row["attempts"], row["successful_first_attempts"]), (4, 2))
        self.assertEqual((row["retries"], row["failed_attempts"]), (1, 1))
        self.assertEqual(row["cross_replica_exact"], 1)

    def test_scope_network_filter_and_ttl_isolation(self):
        for changes in [dict(scope="test"), dict(network="ethereum"), dict(filter="b" * 64),
                        dict(at_ms=101), dict(first=151, last=152)]:
            for report in analyze(event(0), event(1, "b", **changes)):
                self.assertEqual(report["cross_replica_exact"], 0)
                self.assertEqual(report["cross_replica_overlap_only"], 0)

    def test_local_repeat_with_a_disjoint_peer_stays_local(self):
        row = analyze(event(0), event(1, "b", first=200, last=201), event(2))[0]
        self.assertEqual(row["cross_replica_overlap_only"], 0)
        self.assertEqual(row["same_replica_exact"], 1)

    def test_overlap_and_exact_precedence(self):
        row = analyze(event(0), event(1), event(2, "b", first=150), event(3, "b"))[0]
        self.assertEqual(row["cross_replica_overlap_only"], 1)
        self.assertEqual(row["same_replica_exact"], 1)
        self.assertEqual(row["cross_replica_exact"], 1)

    def test_accepted_branches_never_inflate_attempts(self):
        def window(i, replica, branch="b", chain_id=137):
            return event(i, replica, kind="accepted", branch=branch * 64, chain_id=chain_id)
        row = analyze(window(0,"a"), window(1,"b","c"), window(2,"b",chain_id=80002), window(3,"b"))[0]
        self.assertEqual(row["attempts"], 0)
        self.assertEqual(row["accepted_windows"], 4)
        self.assertEqual(row["cross_replica_same_branch_windows"], 1)

    def test_restart_can_reuse_sequence_and_label(self):
        row = analyze(event(0, boot=100), event(0, boot=101, at_ms=1),
                      event(0, boot=101, at_ms=1))[0]
        self.assertEqual((row["replicas"], row["attempts"]), (2, 2))
        self.assertEqual(row["cross_replica_exact"], 1)
        with self.assertRaises(ValueError):
            analyze(event(0, boot=100), event(0, boot=100, logs=4))
        with self.assertRaises(ValueError):
            analyze(event(0, boot=True))

    def test_unrelated_json_is_skipped_but_marked_corruption_fails(self):
        lines = ['{"level":"INFO"}', 'plain text', json.dumps(event(1))]
        self.assertEqual(list(tool["records"](lines)), [event(1)])
        with self.assertRaises(ValueError):
            list(tool["records"](['index_rpc_observation {}']))

    def test_timestamped_markers_with_unrelated_fragments(self):
        lines = ["{ not json }", "{", '{"kind":"attempt"}',
                 "2026-12-14T00:00:00Z INFO catalyst_chain_index::observe: "
                 "index_rpc_observation " + json.dumps(event(0))]
        self.assertEqual(list(tool["records"](lines)), [event(0)])
        with self.assertRaisesRegex(ValueError, "line 5"):
            list(tool["records"](lines + ["index_rpc_observation {"]))

    def test_unmarked_observations_with_bad_fields_fail_instead_of_undercounting(self):
        for fields in [dict(ordinal=0), dict(filter="x"), dict(at_ms=1.5),
                       dict(kind="unknown"), dict(logs=False)]:
            with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, "line 2"):
                list(tool["records"]([json.dumps(event(1)), json.dumps(event(2, **fields))]))
        with self.assertRaisesRegex(ValueError, "line 1"):
            list(tool["records"]([json.dumps(event(1)) + " trailing data"]))

    def test_successful_retry_can_match_at_ttl_boundary_only_once_per_request(self):
        row = analyze(event(0, ordinal=2), event(1, "b", at_ms=100),
                      event(2, "c", at_ms=100))[0]
        self.assertEqual(row["successful_first_attempts"], 2)
        self.assertEqual(row["cross_replica_exact"], 2)
        self.assertEqual(analyze(event(0, ordinal=2, logs=None),
                                 event(1, "b"))[0]["cross_replica_exact"], 0)

    def test_reused_replica_or_missing_capture_fails(self):
        with self.assertRaises(ValueError):
            analyze(event(1), event(1, logs=4))
        with self.assertRaises(ValueError):
            analyze()
        with self.assertRaises(ValueError):
            analyze(event(1, ordinal=0))


if __name__ == "__main__":
    unittest.main()
