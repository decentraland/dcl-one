#!/usr/bin/env python3
"""Estimate repeated Catalyst reads from a bounded export of process logs."""
import argparse
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
import json
import re
import sys


MARKER = "index_rpc_observation "


def records(lines):
    """Read text logs or one observation object per line. Reject corrupt observations."""
    for number, line in enumerate(lines, 1):
        marked = MARKER in line
        if marked:
            line = line.split(MARKER, 1)[1]
        elif not line.lstrip().startswith("{"):
            continue
        try:
            payload = line.strip()
            event, end = json.JSONDecoder().raw_decode(payload)
        except ValueError as err:
            if marked:
                raise ValueError(f"Invalid observation at line {number}") from err
            continue
        if not marked and not (
                isinstance(event, dict)
                and {"kind", "scope", "replica", "filter", "seq"} <= event.keys()):
            continue
        try:
            if end != len(payload):
                raise ValueError
            if not isinstance(event, dict) or event["kind"] not in ("attempt", "accepted"):
                raise ValueError
            keys = ["seq", "first", "last", "at_ms"]
            if "boot" in event:
                keys.append("boot")
            digests = ["filter"]
            if event["kind"] == "attempt":
                keys += ["ordinal", "elapsed_ms"]
                if event["ordinal"] == 0:
                    raise ValueError
            else:
                digests.append("branch")
                keys += ["chain_id", "logs"]
            if event["logs"] is not None:
                keys.append("logs")
            if any(type(event[k]) is not int or event[k] < 0 for k in keys):
                raise ValueError
            if event["first"] > event["last"]:
                raise ValueError
            if not all(re.fullmatch("[0-9a-f]{64}", event[k]) for k in digests):
                raise ValueError
            if not all(re.fullmatch("[a-zA-Z0-9_-]{1,64}", event[k])
                       for k in ("replica", "network", "scope")):
                raise ValueError
        except (ValueError, KeyError, TypeError) as err:
            raise ValueError(f"Invalid observation at line {number}") from err
        yield event


def process(event):
    # Old exports have no start time and require unique labels per start.
    return event["replica"], event.get("boot", -1)


class Endpoints:
    """Fenwick tree of active endpoint counts over the capture's sorted coordinates."""

    def __init__(self, values):
        self.keys = sorted(set(values))
        self.tree = [0] * (len(self.keys) + 1)

    def add(self, value, delta):
        i = bisect_left(self.keys, value) + 1
        while i < len(self.tree):
            self.tree[i] += delta
            i += i & -i

    def through(self, value):
        i = bisect_right(self.keys, value)
        count = 0
        while i:
            count += self.tree[i]
            i -= i & -i
        return count


def previous_matches(rows, ttl_ms):
    """Count earlier exact and intersecting intervals in chronological order."""
    # When every row has the same range, only the active count matters. Every
    # intersection is exact, so no separate overlap classification applies.
    first, last = rows[0]["first"], rows[0]["last"]
    if all(row["first"] == first and row["last"] == last for row in rows):
        left = 0
        for i, row in enumerate(rows):
            while left < i and row["at_ms"] - rows[left]["at_ms"] > ttl_ms:
                left += 1
            yield i - left, i - left
        return
    # For sparse captures, skip coordinate compression and tree updates.
    # Sorted times make the bound inclusive even when timestamps tie.
    gap = 25
    if all(rows[i]["at_ms"] - rows[i - gap]["at_ms"] > ttl_ms for i in range(gap, len(rows))):
        for i, row in enumerate(rows):
            same = overlap = 0
            for j in range(i - 1, -1, -1):
                other = rows[j]
                if row["at_ms"] - other["at_ms"] > ttl_ms:
                    break
                same += row["first"] == other["first"] and row["last"] == other["last"]
                overlap += row["first"] <= other["last"] and other["first"] <= row["last"]
            yield same, overlap
        return
    exact = Counter()
    starts = ends = None
    track_overlap = rows[0]["kind"] == "attempt"
    if track_overlap:
        starts = Endpoints(row["first"] for row in rows)
        ends = Endpoints(row["last"] for row in rows)

    def update(row, delta):
        exact[row["first"], row["last"]] += delta
        if track_overlap:
            starts.add(row["first"], delta)
            ends.add(row["last"], delta)

    left = 0
    for i, row in enumerate(rows):
        while left < i and row["at_ms"] - rows[left]["at_ms"] > ttl_ms:
            update(rows[left], -1)
            left += 1
        # Closed intervals intersect if they start by last and have not
        # already ended before first. This includes exact matches.
        first, last = row["first"], row["last"]
        overlap = starts.through(last) - ends.through(first - 1) if track_overlap else 0
        yield exact[first, last], overlap
        update(row, 1)


def count_duplicates(rows, ttl_ms, stats):
    if len(rows) < 2:
        return
    by_process = defaultdict(list)
    for row in rows:
        by_process[process(row)].append(row)
    local = {owner: previous_matches(items, ttl_ms) for owner, items in by_process.items()
             if len(items) > 1}
    for row, (exact, overlap) in zip(rows, previous_matches(rows, ttl_ms)):
        owner = process(row)
        # Advance even on retries to keep each process aligned with the global sweep.
        same, local_overlap = next(local[owner]) if owner in local else (0, 0)
        attempt = row["kind"] == "attempt"
        # A successful retry can supply a result without entering the denominator.
        if attempt and row["ordinal"] > 1:
            continue
        if exact > same:
            stats["cross_replica_exact" if attempt else "cross_replica_same_branch_windows"] += 1
        elif attempt and overlap > local_overlap:
            stats["cross_replica_overlap_only"] += 1
        elif attempt and same:
            stats["same_replica_exact"] += 1


def summarize(events, ttl_ms):
    groups, missing = capture_groups(events)
    reports = []
    for (scope, network), batch in sorted(groups.items()):
        stats = Counter(attempts=0, retries=0, failed_attempts=0, successful_first_attempts=0,
                        cross_replica_exact=0, cross_replica_overlap_only=0, same_replica_exact=0,
                        accepted_windows=0, cross_replica_same_branch_windows=0)
        history = defaultdict(list)
        for item in sorted(batch, key=lambda row: (row["at_ms"], process(row), row["seq"])):
            attempt = item["kind"] == "attempt"
            if attempt:
                stats["attempts"] += 1
                retry, failed = item["ordinal"] > 1, item["logs"] is None
                stats["retries"] += retry
                stats["failed_attempts"] += failed
                if failed:
                    continue
                stats["successful_first_attempts"] += not retry
            else:
                stats["accepted_windows"] += 1
            key = (item["kind"], item["filter"], item.get("chain_id"), item.get("branch"))
            history[key].append(item)
        for rows in history.values():
            count_duplicates(rows, ttl_ms, stats)
        processes = {process(r) for r in batch}
        gaps = sum(missing[scope, lifetime] for lifetime in processes)
        reports.append(dict(scope=scope, network=network, ttl_ms=ttl_ms,
                            replicas=len(processes), process_sequence_gaps=gaps, **stats))
    return reports


def capture_groups(events):
    groups = defaultdict(list)
    seen = {}
    for event in events:
        identity = (event["scope"], process(event), event["seq"])
        if identity in seen:
            if event != seen[identity]:
                raise ValueError("Conflicting sequence IDs. Check process labels and capture integrity.")
            continue
        if len(seen) >= 250_000:
            raise ValueError("Split the capture into smaller intervals (max 250000 unique events)")
        seen[identity] = event
        groups[(event["scope"], event["network"])].append(event)
    if not groups:
        raise ValueError("No observations found")
    # Sequence numbers span networks within a single observer lifetime.
    # Ignore missing tails and prefixes since exports may be time slices.
    sequences = defaultdict(list)
    for scope, lifetime, seq in seen:
        sequences[scope, lifetime].append(seq)
    missing = {key: max(ids) - min(ids) + 1 - len(ids) for key, ids in sequences.items()}
    return groups, missing


def in_flight(events, wait_ms, skew_ms):
    """Replay one active first attempt per exact key, with no retained results."""
    if wait_ms < 0 or skew_ms < 0:
        raise ValueError("Wait and relative clock skew must be nonnegative")
    groups, missing = capture_groups(events)
    reports = []
    for (scope, network), batch in sorted(groups.items()):
        stats = Counter(attempts=0, retries=0, failed_attempts=0, successful_first_attempts=0,
                        leaders=0, same_replica=0, uncertain_timing=0, differing_log_counts=0,
                        over_wait_limit=0, peer_candidates=0)
        leaders = {}
        labels = set()
        for item in sorted(batch, key=lambda row: (row["at_ms"], process(row), row["seq"])):
            if item["kind"] != "attempt":
                continue
            labels.add(item["replica"])
            stats["attempts"] += 1
            stats["retries"] += item["ordinal"] > 1
            stats["failed_attempts"] += item["logs"] is None
            if item["ordinal"] > 1 or item["logs"] is None:
                continue
            stats["successful_first_attempts"] += 1
            key = (item["filter"], item["first"], item["last"])
            start = item["at_ms"]
            leader = leaders.get(key)
            if leader is None or start >= leader["at_ms"] + leader["elapsed_ms"]:
                leaders[key] = item
                stats["leaders"] += 1
                continue

            # A follower never extends the original request's lifetime. Bound
            # the difference of two truncated starts by one extra millisecond
            # and the leader's truncated duration by one more on the high side.
            age = start - leader["at_ms"]
            remaining = leader["elapsed_ms"] - age
            if item["replica"] == leader["replica"]:
                stats["same_replica"] += 1
            elif min(age, remaining) <= skew_ms + 1:
                stats["uncertain_timing"] += 1
            elif item["logs"] != leader["logs"]:
                stats["differing_log_counts"] += 1
            elif remaining + skew_ms + 2 > wait_ms:
                stats["over_wait_limit"] += 1
            else:
                stats["peer_candidates"] += 1
        gaps = sum(missing[scope, p] for p in {process(row) for row in batch})
        reports.append(dict(scope=scope, network=network, wait_ms=wait_ms, clock_skew_ms=skew_ms,
                            replica_labels=len(labels), process_sequence_gaps=gaps, **stats))
    return reports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", nargs="?", type=argparse.FileType("r"), default=sys.stdin)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--ttl-ms", type=int, default=5000)
    mode.add_argument("--wait-ms", type=int, help="Model in-flight sharing up to this wait in ms")
    parser.add_argument("--clock-skew-ms", type=int, help="Maximum relative clock error between peers")
    args = parser.parse_args()
    if (args.wait_ms is None) != (args.clock_skew_ms is None):
        parser.error("Supply --wait-ms and --clock-skew-ms together")
    if args.ttl_ms < 0:
        parser.error("TTL must be nonnegative")
    try:
        events = records(args.capture)
        if args.wait_ms is None:
            reports = summarize(events, args.ttl_ms)
        else:
            reports = in_flight(events, args.wait_ms, args.clock_skew_ms)
        print(json.dumps(reports, indent=2))
    except ValueError as err:
        parser.error(str(err))


if __name__ == "__main__":
    main()
