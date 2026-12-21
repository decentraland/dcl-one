#!/usr/bin/env python3
"""Compare a finalized Polygon MANA sample with the published Shop event history."""

import argparse
import http.client
import json
import os
import re
import signal
import subprocess
import sys
from urllib.parse import urlsplit


MANA = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
MAX_BLOCKS = 64
MAX_ROWS = 1024
MAX_BYTES = 2 * 1024 * 1024
LOCAL = {"localhost", "127.0.0.1", "::1"}
EXIT = {"equal": 0, "different": 1, "incomplete": 3, "refused": 4}

# Match the MANA history reader's publication rule. Read the entire slice and
# release the snapshot before contacting the reference. A sentinel row catches
# overflow even when the first MAX_ROWS entries agree with the provider.
SQL = f"""
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
WITH publication AS (
    SELECT chain_id, last_block, last_block_hash, last_block_time,
           coalesce(nullif(:'end_block', '')::bigint, last_block) AS hi,
           full_history AND start_block = 0 AND folded_block = last_block
           AND folded_at BETWEEN timezone('UTC', now()) - interval '30 minutes'
                             AND timezone('UTC', now()) + interval '10 minutes'
           AND quarantined_at IS NULL AND diverged_at IS NULL
           AND rebuild_requested_at IS NULL AS ready
    FROM shop.chain_cursor WHERE indexer = 'mana_transfers' AND network = 'matic'
)
SELECT json_build_object('cursor', row_to_json(p), 'rows', (
    SELECT coalesce(json_agg(t), '[]') FROM (
        SELECT block_number, log_index, transaction_hash, sender, recipient, amount::text, timestamp
        FROM shop.mana_transfer
        WHERE network = 'matic' AND block_number BETWEEN p.hi - (:'blocks'::int - 1) AND p.hi
        ORDER BY block_number, log_index LIMIT {MAX_ROWS + 1}
    ) t
)) FROM publication p;
ROLLBACK;
"""


class Stop(Exception):
    """Only stable local reason codes may reach a report."""

    def __init__(self, reason, outcome="incomplete"):
        self.reason = reason
        self.outcome = outcome


def require(condition, reason, outcome="incomplete"):
    if not condition:
        raise Stop(reason, outcome)


def snapshot(blocks, end):
    keys = ("PATH", "HOME", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSFILE",
            "PGPASSWORD", "PGSSLCERT", "PGSSLKEY", "PGSSLROOTCERT", "PGSSLMODE")
    env = {k: os.environ[k] for k in keys if k in os.environ}
    host = env.get("PGHOST", "")
    require(host and "," not in host and re.fullmatch(r"[\w.-]+", env.get("PGDATABASE", "")),
            "database_configuration", "refused")
    if not host.startswith("/") and host not in LOCAL:
        env["PGSSLMODE"] = "verify-full"
        env.setdefault("PGSSLROOTCERT", "system")
    env.update(PGCONNECT_TIMEOUT="5", PGOPTIONS="-c default_transaction_read_only=on "
               "-c statement_timeout=5000 -c lock_timeout=1000")
    cmd = ["psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-v", f"blocks={blocks}",
           "-v", f"end_block={'' if end is None else end}"]
    result = subprocess.run(cmd, env=env, input=SQL.encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=12, check=True)
    require(result.stdout.strip(), "missing_cursor")
    data = json.loads(result.stdout)
    c = data["cursor"]
    require(c["chain_id"] == 137, "database_chain", "refused")
    require(c["ready"] and c["last_block_hash"] and c["last_block_time"] is not None,
            "unpublished_history")
    require(blocks - 1 <= c["hi"] <= c["last_block"], "outside_history")
    require(len(data["rows"]) <= MAX_ROWS, "database_row_limit")
    rows = {(r["block_number"], r["log_index"]):
            (r["transaction_hash"], r["sender"], r["recipient"], r["amount"], r["timestamp"])
            for r in data["rows"]}
    require(len(rows) == len(data["rows"]), "duplicate_database_position")
    return c, rows


def reference():
    url = urlsplit(os.environ.get("INDEX_RECONCILE_RPC_URL", ""))
    require(url.hostname and url.username is None and not url.fragment and url.port != 0
            and (url.scheme == "https" or url.scheme == "http" and url.hostname in LOCAL),
            "reference_configuration", "refused")
    # Different hosts can still share a backend. The operator chooses a
    # separate provider. Reject visible reuse of a Polygon endpoint.
    primary = [os.environ.get("RPC_ENDPOINT_POLYGON", "")]
    for entry in os.environ.get("TRADE_RPC_URLS", "").split(","):
        chain, _, endpoint = entry.partition("=")
        if chain.strip() == "137":
            primary.append(endpoint.strip())
    for endpoint in primary:
        host = urlsplit(endpoint).hostname
        require(not host or host.rstrip(".") != url.hostname.rstrip("."),
                "shared_provider_host", "refused")
    return url


def unique_fields(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs), "duplicate_rpc_field")
    return fields


def post(url, payload):
    transport = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    conn = transport(url.hostname, url.port, timeout=5)
    try:
        path = url.path or "/"
        conn.request("POST", path + ("?" + url.query if url.query else ""),
                     json.dumps(payload), {"Content-Type": "application/json"})
        with conn.getresponse() as response:
            require(response.status == 200, "rpc_http")
            length = response.length
            body = response.read(MAX_BYTES + 1)
            require(len(body) <= MAX_BYTES, "rpc_body_limit")
            require(length is None or len(body) == length, "truncated_body")
            return json.loads(body, object_pairs_hook=unique_fields)
    finally:
        conn.close()


def quantity(s, maximum=2**63 - 1):
    require(isinstance(s, str) and re.fullmatch("0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})", s)
            and int(s, 16) <= maximum, "invalid_quantity")
    return int(s, 16)


def word(s):
    require(isinstance(s, str) and re.fullmatch("0x[0-9a-fA-F]{64}", s), "invalid_word")
    return s.lower()


def wallet(topic):
    data = word(topic)
    require(data[2:26] == "0" * 24, "invalid_address")
    return "0x" + data[26:]


def fetch(url, cursor, report):
    def rpc(method, *params):
        report["rpc_requests"] += 1
        i = report["rpc_requests"]
        reply = post(url, dict(jsonrpc="2.0", id=i, method=method, params=list(params)))
        require(isinstance(reply, dict) and reply.get("jsonrpc") == "2.0"
                and type(reply.get("id")) is int and reply["id"] == i
                and "error" not in reply and reply.get("result") is not None, "rpc_response")
        return reply["result"]

    def header(tag):
        block = rpc("eth_getBlockByNumber", tag, False)
        height = quantity(block["number"])
        require(tag == "finalized" or height == int(tag, 16), "wrong_header")
        return height, word(block["hash"]), quantity(block["timestamp"])

    require(quantity(rpc("eth_chainId")) == 137, "reference_chain", "refused")
    tip = cursor["last_block"]
    anchor = tip, cursor["last_block_hash"], cursor["last_block_time"]
    final = header("finalized")
    report["finalized"] = final[0]
    require(tip <= final[0], "reference_behind")
    require((tip < final[0] or final == anchor) and header(hex(tip)) == anchor, "branch_mismatch")

    lo, hi = report["from_block"], report["to_block"]
    logs = rpc("eth_getLogs", dict(fromBlock=hex(lo), toBlock=hex(hi),
                                  address=MANA, topics=[TRANSFER]))
    require(isinstance(logs, list), "invalid_logs")
    require(len(logs) <= MAX_ROWS, "rpc_row_limit")
    headers = {tip: anchor}
    rows = {}
    for log in logs:
        block = quantity(log["blockNumber"])
        key = block, quantity(log["logIndex"], 2**31 - 1)
        require(lo <= block <= hi and log.get("removed") is False, "unexpected_log")
        require(key not in rows, "duplicate_rpc_position")
        topics = log["topics"]
        require(log["address"].lower() == MANA and isinstance(topics, list)
                and len(topics) == 3 and word(topics[0]) == TRANSFER, "unexpected_filter")
        if block not in headers:
            headers[block] = header(hex(block))
        _, block_hash, timestamp = headers[block]
        require(word(log["blockHash"]) == block_hash, "log_hash")
        if "blockTimestamp" in log:
            require(quantity(log["blockTimestamp"]) == timestamp, "log_time")
        rows[key] = (word(log["transactionHash"]), wallet(topics[1]), wallet(topics[2]),
                     str(int(word(log["data"]), 16)), timestamp)
    require(header(hex(tip)) == anchor, "branch_mismatch")
    return rows


def compare(stored, expected, report):
    counts = {"missing": 0, "extra": 0, "mismatch": 0}
    examples = []
    for key in sorted(stored.keys() | expected.keys()):
        if stored.get(key) == expected.get(key):
            continue
        kind = "missing" if key not in stored else "extra" if key not in expected else "mismatch"
        counts[kind] += 1
        if len(examples) < 10:
            examples.append(dict(block=key[0], log_index=key[1], kind=kind))
    report.update(counts, examples=examples, provider_transfers=len(expected),
                  checked_blocks=report["requested_blocks"],
                  outcome="different" if examples else "equal")


def run(blocks, end):
    report = dict(indexer="mana_transfers", network="matic", chain_id=137,
                  requested_blocks=blocks, checked_blocks=0, rpc_requests=0)
    stage = "configuration"
    try:
        url = reference()
        stage = "database"
        cursor, stored = snapshot(blocks, end)
        report.update(indexed_through=cursor["last_block"], indexed_transfers=len(stored),
                      from_block=cursor["hi"] - blocks + 1, to_block=cursor["hi"])
        stage = "reference"
        compare(stored, fetch(url, cursor, report), report)
    except Stop as exc:
        report.update(outcome=exc.outcome, reason=exc.reason)
    except (OSError, subprocess.SubprocessError, http.client.HTTPException,
            ValueError, TypeError, KeyError, AttributeError, RecursionError):
        # Driver exceptions and provider errors can include credentials or payloads.
        report.update(outcome="refused" if stage == "configuration" else "incomplete",
                      reason=stage + "_error")
    return report


def deadline(*_):
    raise Stop("deadline")


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        # A mistaken URL on the command line must stay out of scheduler logs.
        self.print_usage(sys.stderr)
        self.exit(2, "Expected --blocks 1..64 and an optional nonnegative --to height.\n")


def main():
    parser = Arguments(description=__doc__, allow_abbrev=False)
    parser.add_argument("--blocks", type=int, default=32, help=f"sample size (1 to {MAX_BLOCKS})")
    parser.add_argument("--to", type=int, help="inclusive end (default: published height)")
    args = parser.parse_args()
    if not 1 <= args.blocks <= MAX_BLOCKS or args.to is not None and not 0 <= args.to < 2**63:
        parser.error("invalid sample bounds")
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(45)
    report = run(args.blocks, args.to)
    signal.alarm(0)
    print(json.dumps(report, sort_keys=True))
    return EXIT[report["outcome"]]


if __name__ == "__main__":
    sys.exit(main())
